// `cast ci run <sha>`: codecast's own CI for one commit of any repository, on this machine.
//
// On a CI pool host (Linux) it runs in two halves. This process, as the host's own user (the daemon's), fetches the
// sha into the host's bare mirror under its lock, reads the repository's .codecast/ci.toml from a trusted tree (the
// commit itself for a push to main, main's tip for a pull request: a branch cannot grant its own jobs secrets), reads
// the vault secrets ci.toml names, and starts `cast ci run-inner` as root in the transient unit `ownci-<id>.service`
// inside the per-run slice `ownci-<id>.slice` (a child of ownci.slice, whose MemoryMax caps all CI on the host;
// cancel: `systemctl stop ownci-<id>.slice`). The inner half takes one of the host's run slots (ci.toml
// runs_per_host, default 1), checks the slot's walls, wipes the slot user's home and runs the commit (run.ts). This
// half records the verdict with `cast ci record` as it goes: the in-progress verdict at least every 4 minutes (the
// pool controller counts a host busy by it), and the finished one with its job logs.
//
// `--unsandboxed` runs it all in this process, as this user, in a temp HOME: for trying a ci.toml on a laptop and
// for the macOS lane until the pool's macOS slot exists.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCiConfig, type CiConfig } from "@codecast/shared/contracts/ciConfig";
import type { JobOs } from "@codecast/shared/contracts/ciWorkflow";
import type { RunnerVerdict } from "@codecast/shared/contracts/ciVerdict";
import { LocalExecutor, sh, SlotExecutor } from "./executor.js";
import { Masker } from "./mask.js";
import { runCommit, type RunInput } from "./run.js";

export type RunOptions = {
  repo?: string;
  event?: "push" | "pull_request" | "workflow_dispatch";
  /** A workflow_dispatch run: the workflow file and its inputs (never recorded as the commit's CI). */
  workflow?: string;
  inputs?: Record<string, string>;
  before?: string;
  base?: string;
  landing?: string;
  only?: string;
  os?: JobOs;
  unsandboxed?: boolean;
  out?: string;
  record?: boolean;
  /** The repository (owner/name) when ci.toml does not name it and --repo is not a checkout of it. */
  repository?: string;
  /** A ci.toml file to use instead of the repository's (a repo that has not committed one yet). */
  config?: string;
  /** A lease this run holds (ciLeases.ts, its run id): heartbeat it, and finish it with the conclusion. */
  lease?: string;
};

/** The exit codes: 0 green (or nothing to run), 1 red, 2 infra (the runner's failure, not the commit's). */
export const RUN_EXIT = { success: 0, failure: 1, infra: 2 } as const;

/** How to start this same cast: the compiled binary, or bun with the entry script when run from source. */
export function selfArgv(): string[] {
  const script = process.argv[1];
  return script && /\.(ts|js|mjs)$/.test(script) && existsSync(script) ? [process.execPath, path.resolve(script)] : [process.execPath];
}

const git = (dir: string, args: string[], timeoutMs = 120_000) => sh("git", ["-C", dir, ...args], { timeoutMs });

/** ci.toml at a ref of the source, parsed; absent is the default config. */
export function configAt(source: string, ref: string): CiConfig {
  const r = git(source, ["show", `${ref}:.codecast/ci.toml`]);
  const raw = r.code === 0 ? Bun.TOML.parse(r.out) : {};
  const parsed = parseCiConfig(raw);
  if ("problems" in parsed) throw new Error(`.codecast/ci.toml at ${ref.slice(0, 12)} is wrong:\n  ${parsed.problems.join("\n  ")}`);
  return parsed.config;
}

/** A ci.toml given on the command line, parsed. */
export function configFile(file: string): CiConfig {
  const parsed = parseCiConfig(Bun.TOML.parse(readFileSync(file, "utf-8")));
  if ("problems" in parsed) throw new Error(`${file} is wrong:\n  ${parsed.problems.join("\n  ")}`);
  return parsed.config;
}

/** The name this host goes by in verdicts: the pool's role marker (the EC2 Name tag), else its hostname. */
export function hostName(config: CiConfig): string {
  try {
    const pool = JSON.parse(readFileSync(config.host.pool_file, "utf-8")) as { host?: string };
    if (pool.host) return pool.host;
  } catch {}
  return os.hostname().split(".")[0]!;
}

/**
 * The cache store actions/cache uses here: pool.json's `cache` (a pool's shared store, `s3://bucket`), else a directory
 * on this host's own disk (root's, beside the runner's state), or on a laptop the person's cache directory.
 */
export function cacheSpec(config: CiConfig, unsandboxed: boolean): string {
  if (unsandboxed) return `dir:${path.join(os.homedir(), ".cache", "castci", "cache")}`;
  try {
    const pool = JSON.parse(readFileSync(config.host.pool_file, "utf-8")) as { cache?: string };
    if (typeof pool.cache === "string" && pool.cache) return pool.cache;
  } catch {}
  return "dir:/var/lib/ownci/cache";
}

/** Fetch what a run needs into the host's bare mirror, under its lock: main, and the sha when it is not there. */
function fetchMirror(mirror: string, branch: string, sha: string): void {
  const lock = `${mirror}.lock`;
  const r = sh("flock", [lock, "sh", "-c", `git -C "$1" fetch -q origin "+refs/heads/$2:refs/heads/$2" && { git -C "$1" cat-file -e "$3^{commit}" 2>/dev/null || git -C "$1" fetch -q origin "$3"; } && git -C "$1" update-ref "refs/ownci/keep/$3" "$3"`, "_", mirror, branch, sha], { timeoutMs: 10 * 60_000 });
  if (r.code !== 0) throw new Error(`fetching ${sha.slice(0, 12)} into ${mirror}: ${r.err}`);
}

type Deps = {
  /** A codecast CLI route (the lease's heartbeat and finish). */
  post?: (route: string, body: Record<string, unknown>) => Promise<any>;
  readVault: (names: string[]) => Promise<Record<string, string>>;
  record: (file: string, o: { logs: boolean }) => Promise<{ written: boolean }>;
  repositoryOf: (dir: string) => string | null;
  log: (line: string) => void;
};

export async function runCi(shaArg: string, opts: RunOptions, deps: Deps): Promise<number> {
  if (!opts.lease) return runCiOnce(shaArg, opts, deps);
  const lease = { lost: false, key: null as null | Record<string, unknown> };
  let code: number = RUN_EXIT.infra;
  let conclusion = "infra";
  try {
    code = await runCiOnce(shaArg, opts, deps, lease, (c) => { conclusion = c; });
  } finally {
    // A run that lost its lease leaves the sha to the host that took it over.
    if (lease.key && !lease.lost) await deps.post?.("/cli/ci/lease/finish", { ...lease.key, conclusion }).catch((err) => deps.log(`lease finish failed: ${err instanceof Error ? err.message : String(err)}`));
  }
  return code;
}

async function runCiOnce(shaArg: string, opts: RunOptions, deps: Deps, lease?: { lost: boolean; key: null | Record<string, unknown> }, concluded: (c: string) => void = () => {}): Promise<number> {
  const repoDir = path.resolve(opts.repo ?? process.env.CODECAST_CWD ?? process.cwd());
  const lane: JobOs = opts.os ?? (process.platform === "darwin" ? "darwin" : "linux");
  const event = opts.event ?? (opts.landing ? "pull_request" : "push");
  if (!opts.unsandboxed && process.platform !== "linux") throw new Error("A sandboxed run needs a Linux CI host; on this machine pass --unsandboxed (steps then run as you, in a temp HOME).");

  // The source checkouts clone from, and the trusted tree ci.toml is read from.
  const local = git(repoDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (local.code !== 0 && opts.unsandboxed) throw new Error(`${repoDir} is not a git checkout`);
  // The mirror and branch come from the given ci.toml, else this checkout's, else the default layout.
  const bootstrap = opts.config ? configFile(opts.config) : local.code === 0 ? configAt(local.out, "HEAD") : parseConfigOrDefault();
  const source = opts.unsandboxed ? local.out : bootstrap.host.mirror;
  const branch = bootstrap.branch;
  let sha = git(source, ["rev-parse", "--verify", "-q", `${shaArg}^{commit}`]).out;
  if (!opts.unsandboxed) {
    fetchMirror(source, branch, /^[0-9a-f]{40}$/.test(shaArg) ? shaArg : sha || shaArg);
    sha = git(source, ["rev-parse", "--verify", "-q", `${shaArg}^{commit}`]).out;
  }
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`${shaArg} is not a commit in ${source}`);
  const mainRef = opts.unsandboxed ? (git(source, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`]).out ? `refs/remotes/origin/${branch}` : `refs/heads/${branch}`) : `refs/heads/${branch}`;
  const base = event === "pull_request" ? (opts.base ?? git(source, ["rev-parse", mainRef]).out) : undefined;
  const config = opts.config ? configFile(opts.config) : configAt(source, event === "pull_request" ? base! : sha);
  const repository = opts.repository ?? config.repository ?? deps.repositoryOf(repoDir);
  if (!repository) throw new Error("No repository: set repository in .codecast/ci.toml or run from a checkout with an origin remote.");
  const host = hostName(config);
  if (opts.lease && !(new RegExp(`^${sha.slice(0, 12)}-[0-9a-z]+$`).test(opts.lease))) throw new Error(`--lease ${opts.lease} is not a run id of ${sha.slice(0, 12)}`);
  const id = opts.lease ?? `${sha.slice(0, 12)}-${Date.now().toString(36)}`;
  let leaseTimer: ReturnType<typeof setInterval> | null = null;
  let stopRun = () => {};
  if (lease && deps.post) {
    lease.key = { repository, sha, lane, event, host, run_id: id };
    // Every 30 seconds, against the lease's 2-minute expiry: a run whose lease another host took over stops.
    leaseTimer = setInterval(() => {
      void deps.post!("/cli/ci/lease/heartbeat", lease.key!).then((r) => {
        if (r?.held === false && !lease.lost) {
          lease.lost = true;
          deps.log(`lease lost: ${r.holder ?? "another host"} holds ${sha.slice(0, 12)} now; stopping this run`);
          stopRun();
        }
      }).catch((err) => deps.log(`lease heartbeat failed: ${err instanceof Error ? err.message : String(err)}`));
    }, 30_000);
  }
  try {
  const out = path.resolve(opts.out ?? (opts.unsandboxed ? path.join(os.tmpdir(), "castci", id) : path.join(os.homedir(), "ci", "runs", `${sha}-${lane}${opts.workflow ? `-${path.basename(opts.workflow).replace(/\.ya?ml$/, "")}` : ""}`)));
  // A sha run again here (a retry, a lease taken back) starts from an empty verdict directory: job logs append, and
  // the last run's lines would read as this run's failures.
  for (const stale of ["jobs", "runner.log", "verdict.json", "not-triggered.txt"]) rmSync(path.join(out, stale), { recursive: true, force: true });
  mkdirSync(path.join(out, "jobs"), { recursive: true });
  const only = opts.only?.split(",").map((s) => s.trim()).filter(Boolean);
  const vaultNames = Object.entries(config.secrets).filter(([, s]) => s.vault).map(([n]) => n);
  const vault = vaultNames.length ? await deps.readVault(vaultNames.map((n) => config.secrets[n]!.vault!)) : {};
  // A vault secret is read by its vault name; the job sees it by its ci.toml name.
  const secrets = Object.fromEntries(vaultNames.filter((n) => vault[config.secrets[n]!.vault!] !== undefined).map((n) => [n, vault[config.secrets[n]!.vault!]!]));
  deps.log(`${repository} ${sha.slice(0, 12)} (${event}, ${lane} lane) on ${host} as castci-${id}; verdict in ${out}`);

  const base_: Omit<RunInput, "executor" | "masker" | "secrets"> = {
    repository, sha, event, ...(opts.workflow ? { workflow: opts.workflow } : {}), ...(opts.inputs ? { inputs: opts.inputs } : {}), ...(opts.before ? { before: opts.before } : {}), ...(base ? { base } : {}), ...(opts.landing ? { headRef: opts.landing } : {}),
    source, out, id, host, lane, config, cache: cacheSpec(config, !!opts.unsandboxed), ...(only ? { only } : {}),
  };

  let lastBeat = 0;
  const beat = async (force = false) => {
    if (opts.record === false || only) return;
    if (!force && Date.now() - lastBeat < 4 * 60_000) return;
    lastBeat = Date.now();
    try { await deps.record(path.join(out, "verdict.json"), { logs: false }); } catch (err) { deps.log(`heartbeat record failed: ${err instanceof Error ? err.message : String(err)}`); }
  };

  let verdict: RunnerVerdict | null = null;
  if (opts.unsandboxed) {
    const masker = new Masker((n) => !!config.secrets[n]?.public);
    const merged = { ...envSecrets(config), ...secrets };
    masker.addAll(merged);
    const r = await runCommit({ ...base_, secrets: merged, executor: new LocalExecutor(config), masker, say: deps.log, onVerdict: () => void beat() });
    if (!r.triggered) { deps.log(`not run: ${r.why} (GitHub runs no CI for it either)`); rmSync(out, { recursive: true, force: true }); concluded("not_triggered"); return 0; }
    verdict = r.verdict;
  } else {
    // The inner half's job, root-only: its vault values never touch argv, a log or a file anyone else reads.
    const state = config.host.state;
    const jobFile = path.join(state, `${id}.job.json`);
    const payload = JSON.stringify({ input: base_, secrets, uid: process.getuid?.(), gid: process.getgid?.() });
    const put = sh("sudo", ["-n", "sh", "-c", 'mkdir -p -m 755 "$1" && install -m 600 -o root -g root /dev/stdin "$2"', "_", state, jobFile], { input: payload });
    if (put.code !== 0) throw new Error(`could not hand the run to root (sudo): ${put.err}`);
    const unit = `ownci-${id}`;
    const start = sh("sudo", ["-n", "systemd-run", "--quiet", "--collect", `--unit=${unit}`, `--slice=ownci-${id.replace("-", "_")}.slice`,
      "-p", "RuntimeMaxSec=21600", "-p", "WorkingDirectory=/", "-p", `StandardOutput=append:${out}/runner.log`, "-p", `StandardError=append:${out}/runner.log`,
      "--setenv=HOME=/root", "--setenv=PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      ...selfArgv(), "ci", "run-inner", jobFile]);
    if (start.code !== 0) throw new Error(`could not start ${unit}: ${start.err}`);
    stopRun = () => { sh("sudo", ["-n", "systemctl", "stop", `ownci-${id.replace("-", "_")}.slice`]); };
    const active = () => ["active", "activating", "deactivating"].includes(sh("systemctl", ["is-active", `${unit}.service`]).out);
    while (active()) {
      await Bun.sleep(1_000);
      if (existsSync(path.join(out, "verdict.json"))) await beat();
    }
    sh("sudo", ["-n", "systemctl", "stop", `ownci-${id.replace("-", "_")}.slice`]);
    if (existsSync(path.join(out, "not-triggered.txt"))) { deps.log(`not run: ${readFileSync(path.join(out, "not-triggered.txt"), "utf-8").trim()}`); concluded("not_triggered"); return 0; }
    if (lease?.lost) { deps.log("stopped: the lease went to another host, which records this sha"); return RUN_EXIT.infra; }
    try {
      verdict = JSON.parse(readFileSync(path.join(out, "verdict.json"), "utf-8")) as RunnerVerdict;
    } catch {
      verdict = null;
    }
    if (!verdict || verdict.status !== "completed") {
      // The unit ended without finishing its verdict (killed, OOM, the host restarted): the runner broke.
      verdict = { ...(verdict ?? { version: 1, repository, sha, name: config.name, kind: event === "pull_request" ? "landing" : "main", host, run_id: `castci-${id}`, started_at: Date.now(), jobs: [] }), status: "completed", conclusion: "infra", finished_at: Date.now() } as RunnerVerdict;
      writeFileSync(path.join(out, "verdict.json"), `${JSON.stringify(verdict, null, 2)}\n`);
    }
  }
  for (const j of verdict.jobs) deps.log(`  ${j.name.padEnd(28)} ${j.conclusion.padEnd(8)} ${String(j.seconds).padStart(5)}s${j.counts ? "" : " (does not count)"}${j.note ? `  ${j.note}` : ""}`);
  deps.log(`${sha.slice(0, 12)}: ${verdict.conclusion}`);
  if (opts.record !== false && !only) {
    const r = await deps.record(path.join(out, "verdict.json"), { logs: true });
    deps.log(r.written ? "recorded" : "not recorded: a newer run of this sha is stored");
  } else if (only) deps.log("partial run (--only): not recorded");
  concluded(verdict.conclusion ?? "infra");
  return RUN_EXIT[verdict.conclusion ?? "infra"];
  } finally {
    if (leaseTimer) clearInterval(leaseTimer);
  }
}

function parseConfigOrDefault(): CiConfig {
  const p = parseCiConfig({});
  if ("problems" in p) throw new Error(p.problems.join("; "));
  return p.config;
}

/** The host's secrets file (root 0600, `NAME=value` lines), when this process may read it. */
function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  let text = "";
  try { text = readFileSync(file, "utf-8"); } catch { return out; }
  for (const line of text.split("\n")) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

/** An unsandboxed run's non-vault secrets: from this process's environment, as `cast vault run` would set them. */
function envSecrets(config: CiConfig): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(config.secrets)) if (process.env[name]) out[name] = process.env[name]!;
  for (const s of Object.values(config.secrets)) if (s.github_app && process.env[s.github_app.key_secret]) out[s.github_app.key_secret] = process.env[s.github_app.key_secret]!;
  return out;
}

/** Hold one of `slots` run slots in `dir` (a file per slot naming its holder's pid), waiting as long as it takes. */
export async function holdSlot(dir: string, slots: number, say: (l: string) => void): Promise<{ slot: number; release: () => void }> {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  let told = false;
  for (;;) {
    for (let i = 0; i < slots; i++) {
      const f = path.join(dir, `slot-${i}`);
      try {
        writeFileSync(f, String(process.pid), { flag: "wx" });
        return { slot: i, release: () => { try { if (readFileSync(f, "utf-8").trim() === String(process.pid)) rmSync(f); } catch {} } };
      } catch {
        const holder = Number(readFileSync(f, "utf-8").trim());
        let alive = false;
        try { process.kill(holder, 0); alive = true; } catch {}
        if (!alive) { rmSync(f, { force: true }); i--; continue; }
      }
    }
    if (!told) { say(`every run slot on this host is taken (${slots}); waiting`); told = true; }
    await Bun.sleep(5_000);
  }
}

/** `cast ci run-inner <job.json>`: the root half on a CI host. */
export async function runInner(jobFile: string): Promise<number> {
  if (process.getuid?.() !== 0) { console.error("run-inner runs as root (cast ci run starts it)"); return 2; }
  const st = statSync(jobFile);
  if (st.uid !== 0 || (st.mode & 0o077) !== 0) { console.error(`${jobFile} must be root's and 0600`); return 2; }
  const job = JSON.parse(readFileSync(jobFile, "utf-8")) as { input: Omit<RunInput, "executor" | "masker" | "secrets">; secrets: Record<string, string>; uid?: number; gid?: number };
  rmSync(jobFile, { force: true });
  const { input } = job;
  const config = input.config;
  const masker = new Masker((n) => !!config.secrets[n]?.public);
  const secrets = { ...readEnvFile(config.host.env_file), ...job.secrets };
  masker.addAll(secrets);
  const say = (l: string) => console.log(masker.apply(`${new Date().toISOString()} castci: ${l}`));
  const { slot, release } = await holdSlot(path.join(config.host.state, "ci-slot"), config.runs_per_host, say);
  const chownOut = () => job.uid !== undefined && sh("chown", ["-R", `${job.uid}:${job.gid ?? job.uid}`, input.out]);
  try {
    const ex = new SlotExecutor(config, slot, input.id, `ownci-${input.id.replace("-", "_")}.slice`, (n, v) => masker.add(n, v));
    const walls = ex.wallsMissing();
    if (walls) throw new Error(`slot ${slot}'s isolation is not in place (${walls}): the CI pool's host setup provisions it`);
    ex.freshHome();
    const r = await runCommit({ ...input, secrets, executor: ex, masker, say });
    if (!r.triggered) writeFileSync(path.join(input.out, "not-triggered.txt"), `${r.why}\n`);
  } catch (err) {
    say(`the runner broke before the run: ${err instanceof Error ? err.message : String(err)}`);
    const v: RunnerVerdict = { version: 1, repository: input.repository, sha: input.sha, name: config.name, kind: input.event === "pull_request" ? "landing" : "main", host: input.host, run_id: `castci-${input.id}`, started_at: Date.now(), finished_at: Date.now(), status: "completed", conclusion: "infra", jobs: [] };
    writeFileSync(path.join(input.out, "verdict.json"), `${masker.apply(JSON.stringify(v, null, 2))}\n`);
  } finally {
    release();
    chownOut();
  }
  return 0;
}
