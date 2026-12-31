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

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { sweptTempDir } from "../tempFiles.js";
import path from "node:path";
import { parseCiConfig, type CiConfig } from "@codecast/shared/contracts/ciConfig";
import type { JobOs } from "@codecast/shared/contracts/ciWorkflow";
import type { RunnerVerdict } from "@codecast/shared/contracts/ciVerdict";
import { LocalExecutor, setSetupTimeout, sh, SlotExecutor } from "./executor.js";
import { admissionRefusal, clearResults, ciSlotCount, ciSlotDir, describeReadings, holdCiSlot, hostNote, hostReadings, markAvoid, requeueInfra, sampleResources, setAside, thresholdsOf, withHostNote, type RunResources } from "./host.js";
import { Masker } from "./mask.js";
import { runCommit, type RunInput } from "./run.js";
import { entryArgv } from "../bunIsolation.js";
import { mayDelete } from "../workspace/recordHold.js";

export type RunOptions = {
  repo?: string;
  event?: "push" | "pull_request" | "workflow_dispatch";
  /** A workflow_dispatch run: the workflow file and its inputs (never recorded as the commit's CI). */
  workflow?: string;
  inputs?: Record<string, string>;
  before?: string;
  base?: string;
  landing?: string;
  /** The pull request a fork's head came from, as the server's lease says (convex ciForkGate.ts). */
  forkPr?: number;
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
  /** Which claim of the lease this run is (the lease's attempts after the claim): an infra first attempt is requeued. */
  attempt?: number;
};

/** The exit codes: 0 green (or nothing to run), 1 red, 2 infra (the runner's failure, not the commit's), 3 refused (the host's admission, or a landing sha off its branch). */
export const RUN_EXIT = { success: 0, failure: 1, infra: 2, refused: 3 } as const;

/** How to start this same cast: the compiled binary, or bun with the entry script when run from source. */
export function selfArgv(): string[] {
  const script = process.argv[1];
  return script && /\.(ts|js|mjs)$/.test(script) && existsSync(script) ? entryArgv(process.execPath, path.resolve(script)) : [process.execPath];
}

const git = (dir: string, args: string[], timeoutMs?: number) => sh("git", ["-C", dir, ...args], { timeoutMs });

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

/**
 * A landing run's sha must be on that branch of the repository itself. The mirror fetches any sha GitHub serves, a
 * fork's included, and a member may request a landing run by sha (ciLeases.request), so this is what keeps a fork's
 * code off a host that holds the repository's secrets. Returns why the run is refused, or null. The branch is fetched
 * into FETCH_HEAD and checked in one step under the mirror's lock, so no ref is left behind to collide with a later
 * branch nested under its name (`foo` then `foo/bar`). A fetch that fails for any other reason (the network) throws:
 * that run is infra, and another attempt may pass. `gone` marks a branch the repository no longer has: its landing
 * landed and was deleted, or was dropped, so nothing waits on the run and it ends superseded, not as a red (9 of
 * Union's 11 "infra" landing reds on Dec 18 were runs queued for branches deleted by the time a host took them).
 *
 * `forkPr` is a fork's head the server cleared by its people's write access (convex ciForkGate.ts, which alone writes it
 * on a lease): the sha must then be on that pull request's head instead, and one a force push replaced is gone.
 */
export function landingRefusal(mirror: string, landing: string, sha: string, forkPr?: number): { why: string; gone?: true } | null {
  if (!/^[\w./-]+$/.test(landing) || landing.startsWith("-")) return { why: `"${landing}" is not a branch name` };
  const ref = forkPr ? `refs/pull/${forkPr}/head` : `refs/heads/${landing}`;
  const script = `git -C "$1" ls-remote --exit-code origin "$2" >/dev/null; rc=$?; [ $rc = 2 ] && exit 12; [ $rc = 0 ] || exit 1
git -C "$1" fetch -q origin "$2" || exit 1
git -C "$1" merge-base --is-ancestor "$3" FETCH_HEAD || exit 11`;
  const r = sh("flock", [`${mirror}.lock`, "sh", "-c", script, "_", mirror, ref, sha], { timeoutMs: 10 * 60_000 });
  if (r.code === 0) return null;
  if (forkPr && (r.code === 11 || r.code === 12)) return { why: `${sha.slice(0, 12)} is no longer on pull request #${forkPr}`, gone: true };
  if (r.code === 12) return { why: `the repository has no branch ${landing}`, gone: true };
  if (r.code === 11) return { why: `${sha.slice(0, 12)} is not on the repository's branch ${landing}: a landing run tests only the repository's own branches` };
  throw new Error(`fetching branch ${landing} into ${mirror}: ${r.err}`);
}

type Deps = {
  /** A codecast CLI route (the lease's heartbeat and finish). */
  post?: (route: string, body: Record<string, unknown>) => Promise<any>;
  readVault: (names: string[]) => Promise<Record<string, string>>;
  record: (file: string, o: { logs: boolean }) => Promise<{ written: boolean }>;
  repositoryOf: (dir: string) => string | null;
  log: (line: string) => void;
};

/**
 * The transient root unit of a run's inner half. It never updates cast: an update as root leaves the host's binary
 * root's, which the host's own daemon takes for an MDM install and never updates again (isManagedInstall). On
 * 2026-12-29 codecast-ci-od-1 was so stuck on 1.1.444, which claims five jobs to run one, and held up every landing.
 */
export const innerUnit = (id: string, out: string): string[] => ["systemd-run", "--quiet", "--collect", `--unit=ownci-${id}`, `--slice=ownci-${id.replace("-", "_")}.slice`,
  "-p", "RuntimeMaxSec=21600", "-p", "WorkingDirectory=/", "-p", `StandardOutput=append:${out}/runner.log`, "-p", `StandardError=append:${out}/runner.log`,
  "--setenv=HOME=/root", "--setenv=PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", "--setenv=CODECAST_NO_AUTO_UPDATE=1"];

export async function runCi(shaArg: string, opts: RunOptions, deps: Deps): Promise<number> {
  if (!opts.lease) return runCiOnce(shaArg, opts, deps);
  const lease: Lease = { lost: false, released: false, key: null };
  let code: number = RUN_EXIT.infra;
  let conclusion = "infra";
  try {
    code = await runCiOnce(shaArg, opts, deps, lease, (c) => { conclusion = c; });
  } finally {
    // A run that lost its lease leaves the sha to the host that took it over; one that gave it back left it queued.
    if (lease.key && !lease.lost && !lease.released) await deps.post?.("/cli/ci/lease/finish", { ...leaseBody(lease), conclusion }).catch((err) => deps.log(`lease finish failed: ${err instanceof Error ? err.message : String(err)}`));
  }
  return code;
}

/** `unstarted`: the run ended before its first verdict (noteStarted), so this host could not start it, which the server benches it for (ciLeases.ts takeBack). */
type Lease = { lost: boolean; released: boolean; unstarted?: true; key: null | Record<string, unknown> };
const leaseBody = (lease: Lease) => ({ ...lease.key, ...(lease.unstarted ? { unstarted: true } : {}) });

/** Give the lease back unrun or unrecorded: queued again, for the next host's tick. */
async function releaseLease(lease: Lease | undefined, deps: Deps): Promise<void> {
  if (!lease?.key || lease.lost || lease.released) return;
  lease.released = true;
  await deps.post?.("/cli/ci/lease/release", leaseBody(lease)).catch((err) => deps.log(`lease release failed: ${err instanceof Error ? err.message : String(err)}`));
}

/** An infra first attempt, recorded nowhere: its directory set aside, this host leaving the sha alone a while, the lease queued again. */
async function requeue(out: string, sha: string, lane: string, host: string, lease: Lease, deps: Deps): Promise<void> {
  const aside = existsSync(out) ? setAside(out) : null;
  markAvoid(sha, lane);
  await releaseLease(lease, deps);
  deps.log(`${sha.slice(0, 12)}: infra on ${host}; queued again for another host, not recorded${aside ? ` (kept in ${aside})` : ""}`);
}

/** In a run's directory: the inner half broke before the run began (brokeBefore), whatever verdict is beside it. */
const UNSTARTED = "unstarted.txt";

/** Whether a run got as far as its first verdict (runCommit writes one as it begins). */
export const runStarted = (out: string): boolean => existsSync(path.join(out, "verdict.json")) && !existsSync(path.join(out, UNSTARTED));

/** The inner half broke: an infra verdict, marked as a run that never began when it wrote none itself. */
export function brokeBefore(out: string, verdict: RunnerVerdict, mask: (t: string) => string = (t) => t): void {
  if (!existsSync(path.join(out, "verdict.json"))) writeFileSync(path.join(out, UNSTARTED), "the runner broke before the run\n");
  writeFileSync(path.join(out, "verdict.json"), `${mask(JSON.stringify(verdict, null, 2))}\n`);
}

async function runCiOnce(shaArg: string, opts: RunOptions, deps: Deps, lease?: Lease, concluded: (c: string) => void = () => {}): Promise<number> {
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
  // A landing run ran under its base's ci.toml, not its sha's: main may take its verdict only when the two are one file
  // (ciLeases.ts adoptLanding). A ci.toml given by hand is neither.
  const ciToml = (ref: string) => git(source, ["rev-parse", "--verify", "-q", `${ref}:.codecast/ci.toml`]).out;
  const sameConfig = event === "pull_request" ? !opts.config && ciToml(base!) === ciToml(sha) : undefined;
  const repository = opts.repository ?? config.repository ?? deps.repositoryOf(repoDir);
  if (!repository) throw new Error("No repository: set repository in .codecast/ci.toml or run from a checkout with an origin remote.");
  setSetupTimeout(config);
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
  const out = path.resolve(opts.out ?? (opts.unsandboxed ? path.join(sweptTempDir("castci"), id) : path.join(os.homedir(), "ci", "runs", `${sha}-${lane}${opts.workflow ? `-${path.basename(opts.workflow).replace(/\.ya?ml$/, "")}` : ""}`)));
  try {
  // A sha run again here (a retry, a lease taken back) starts from an empty verdict directory: job logs append, and
  // the last run's lines would read as this run's failures.
  clearResults(out);
  mkdirSync(path.join(out, "jobs"), { recursive: true });
  // A pool host's landing run holds the secrets, so its sha must be the repository's own, or a fork's the server cleared. A
  // refusal is final: the lease finishes as refused, so the asker reads why instead of watching it retried into infra.
  const offBranch = opts.landing && !opts.unsandboxed ? landingRefusal(source, opts.landing, sha, opts.forkPr) : null;
  if (offBranch) {
    deps.log(`not run: ${offBranch.why}`);
    concluded(offBranch.gone ? `superseded: ${offBranch.why}` : "refused");
    return RUN_EXIT.refused;
  }
  // Admission (ci.toml [host]): a sandboxed run starts only on a host with the memory and headroom it needs. The pool
  // tick checks the same before it claims; this catches a host that filled up in between, and a run started by hand.
  if (!opts.unsandboxed) {
    const readings = hostReadings();
    const refused = admissionRefusal(readings, config.host);
    writeFileSync(path.join(out, "admission.json"), `${JSON.stringify({ at: new Date().toISOString(), host, readings, thresholds: thresholdsOf(config.host), ...(opts.attempt ? { attempt: opts.attempt } : {}), ...(refused ? { refused } : {}) }, null, 2)}\n`);
    if (refused) {
      deps.log(`${host} refuses the run: ${refused}${readings ? ` (${describeReadings(readings)})` : ""}${lease?.key ? "; the lease goes back for another host" : ""}`);
      await releaseLease(lease, deps);
      concluded("refused");
      return RUN_EXIT.refused;
    }
  }
  const only = opts.only?.split(",").map((s) => s.trim()).filter(Boolean);
  const given = opts.unsandboxed ? givenTokens(config) : new Map<string, string>();
  // An App key is read only for a token nobody gave.
  const apps = Object.values(config.secrets).flatMap((s) => s.github_app ?? []);
  const needed = new Set(apps.filter((a) => !(a.given && given.has(a.given))).map((a) => a.key_secret));
  const vaultNames = Object.entries(config.secrets).filter(([n, s]) => s.vault && (needed.has(n) || !apps.some((a) => a.key_secret === n))).map(([n]) => n);
  for (const a of apps) if (a.given && !needed.has(a.key_secret)) deps.log(`${a.given}: this run was given its GitHub token; ${a.key_secret} is not read`);
  const vault = vaultNames.length ? await deps.readVault(vaultNames.map((n) => config.secrets[n]!.vault!)) : {};
  // A vault secret is read by its vault name; the job sees it by its ci.toml name.
  const secrets = Object.fromEntries(vaultNames.filter((n) => vault[config.secrets[n]!.vault!] !== undefined).map((n) => [n, vault[config.secrets[n]!.vault!]!]));
  deps.log(`${repository} ${sha.slice(0, 12)} (${event}, ${lane} lane) on ${host} as castci-${id}; verdict in ${out}`);

  const base_: Omit<RunInput, "executor" | "masker" | "secrets"> = {
    repository, sha, event, ...(opts.workflow ? { workflow: opts.workflow } : {}), ...(opts.inputs ? { inputs: opts.inputs } : {}), ...(opts.before ? { before: opts.before } : {}), ...(base ? { base } : {}), ...(opts.landing ? { headRef: opts.landing } : {}),
    source, out, id, host, lane, config, cache: cacheSpec(config, !!opts.unsandboxed), ...(only ? { only } : {}),
    ...(sameConfig !== undefined ? { sameConfig } : {}),
  };

  let lastBeat = 0;
  const beat = async (force = false) => {
    if (opts.record === false || only) return;
    if (!force && Date.now() - lastBeat < 4 * 60_000) return;
    lastBeat = Date.now();
    // A failed one is tried again in 15 seconds: the server takes a job back from a host that shows no run for it (NO_RUN_MS).
    try { await deps.record(path.join(out, "verdict.json"), { logs: false }); } catch (err) { lastBeat -= 4 * 60_000 - 15_000; deps.log(`heartbeat record failed: ${err instanceof Error ? err.message : String(err)}`); }
  };

  let verdict: RunnerVerdict | null = null;
  if (opts.unsandboxed) {
    const masker = new Masker((n) => !!config.secrets[n]?.public);
    const merged = { ...envSecrets(config), ...secrets };
    masker.addAll(merged);
    for (const [name, token] of given) masker.add(`given:${name}`, token);
    const executor = new LocalExecutor(config);
    const r = await runCommit({ ...base_, secrets: merged, given, executor, masker, say: deps.log, onVerdict: () => void beat() }).finally(() => executor.dispose());
    if (!r.triggered) { deps.log(`not run: ${r.why} (GitHub runs no CI for it either)`); if (mayDelete(out)) rmSync(out, { recursive: true, force: true }); concluded("not_triggered"); return 0; }
    verdict = r.verdict;
  } else {
    // The inner half's job, root-only: its vault values never touch argv, a log or a file anyone else reads.
    const state = config.host.state;
    const jobFile = path.join(state, `${id}.job.json`);
    const payload = JSON.stringify({ input: base_, secrets, uid: process.getuid?.(), gid: process.getgid?.() });
    const put = sh("sudo", ["-n", "sh", "-c", 'mkdir -p -m 755 "$1" && install -m 600 -o root -g root /dev/stdin "$2"', "_", state, jobFile], { input: payload });
    if (put.code !== 0) throw new Error(`could not hand the run to root (sudo): ${put.err}`);
    const unit = `ownci-${id}`;
    const start = sh("sudo", ["-n", ...innerUnit(id, out), ...selfArgv(), "ci", "run-inner", jobFile]);
    if (start.code !== 0) throw new Error(`could not start ${unit}: ${start.err}`);
    stopRun = () => { sh("sudo", ["-n", "systemctl", "stop", `ownci-${id.replace("-", "_")}.slice`]); };
    const active = () => ["active", "activating", "deactivating"].includes(sh("systemctl", ["is-active", `${unit}.service`]).out);
    while (active()) {
      await Bun.sleep(1_000);
      if (existsSync(path.join(out, "verdict.json"))) await beat();
    }
    sh("sudo", ["-n", "systemctl", "stop", `ownci-${id.replace("-", "_")}.slice`]);
    if (existsSync(path.join(out, "not-triggered.txt"))) { deps.log(`not run: ${readFileSync(path.join(out, "not-triggered.txt"), "utf-8").trim()}`); concluded("not_triggered"); return 0; }
    if (lease && !runStarted(out)) lease.unstarted = true;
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
  // An infra first attempt goes again on another host before anything is recorded (Union's dispatcher does the same):
  // its directory is set aside, this host leaves the sha alone for a while, and the lease goes back on the queue.
  if (lease?.key && !lease.lost && requeueInfra({ conclusion: verdict.conclusion, attempt: opts.attempt, enabled: config.host.requeue_infra, partial: !!only })) {
    await requeue(out, sha, lane, host, lease, deps);
    concluded("infra");
    return RUN_EXIT.infra;
  }
  for (const j of verdict.jobs) deps.log(`  ${j.name.padEnd(28)} ${j.conclusion.padEnd(8)} ${String(j.seconds).padStart(5)}s${j.counts ? "" : " (does not count)"}${j.note ? `  ${j.note}` : ""}`);
  deps.log(`${sha.slice(0, 12)}: ${verdict.conclusion}`);
  if (opts.record !== false && !only) {
    try {
      const r = await deps.record(path.join(out, "verdict.json"), { logs: true });
      deps.log(r.written ? "recorded" : "not recorded: a newer run of this sha is stored");
    } catch (err) {
      // A run by hand on a machine that is not the repository's CI (lib/ciRunner.ts) still judged the commit for whoever
      // ran it: its verdict stays on this machine. A lease's run is the pool's, and its verdict must be stored.
      if (lease?.key) throw err;
      deps.log(`not recorded (${err instanceof Error ? err.message : String(err)}); the verdict is in ${out}`);
    }
  } else if (only) deps.log("partial run (--only): not recorded");
  concluded(verdict.conclusion ?? "infra");
  return RUN_EXIT[verdict.conclusion ?? "infra"];
  } catch (err) {
    if (lease && !runStarted(out)) lease.unstarted = true;
    // A runner that threw (its host, the verdict store) judged nothing: like an infra verdict, a lease's first attempt
    // goes again on another host rather than ending infra.
    if (!lease?.key || lease.lost || lease.released || !requeueInfra({ conclusion: "infra", attempt: opts.attempt, enabled: config.host.requeue_infra, partial: !!opts.only })) throw err;
    deps.log(`${sha.slice(0, 12)}: the runner failed on ${host}: ${err instanceof Error ? err.message : String(err)}`);
    stopRun();
    await requeue(out, sha, lane, host, lease, deps);
    concluded("infra");
    return RUN_EXIT.infra;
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

/** The GitHub App tokens this run was started with (ci.toml `github_app.given`), by variable. */
function givenTokens(config: CiConfig): Map<string, string> {
  const apps = Object.values(config.secrets).flatMap((s) => s.github_app ?? []);
  const reserved = new Set([...Object.keys(config.secrets), ...apps.map((a) => a.key_secret)]);
  const tokens = new Map<string, string>();
  for (const { given } of apps) {
    if (given && !reserved.has(given) && process.env[given]) tokens.set(given, process.env[given]!);
  }
  return tokens;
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
  setSetupTimeout(config);
  // The host's CI slot before anything else: with shared_ci_slot it is the one Union's own-ci holds, so the two never
  // run side by side. Its index is the sandbox slot the run gets.
  const { slot, release } = await holdCiSlot({ dir: ciSlotDir(config), slots: ciSlotCount(config), say });
  const chownOut = () => job.uid !== undefined && sh("chown", ["-R", `${job.uid}:${job.gid ?? job.uid}`, input.out]);
  const runSlice = `ownci-${input.id.replace("-", "_")}.slice`;
  const sampler = sampleResources(config.host.slice, runSlice);
  if (sampler.atStart) say(`host at start: ${describeReadings(sampler.atStart)}`);
  try {
    const ex = new SlotExecutor(config, slot, input.id, runSlice, (n, v) => masker.add(n, v));
    const walls = ex.wallsMissing();
    if (walls) throw new Error(`slot ${slot}'s isolation is not in place (${walls}): the CI pool's host setup provisions it`);
    ex.freshHome();
    const r = await runCommit({ ...input, secrets, executor: ex, masker, say });
    if (!r.triggered) writeFileSync(path.join(input.out, "not-triggered.txt"), `${r.why}\n`);
  } catch (err) {
    say(`the runner broke before the run: ${err instanceof Error ? err.message : String(err)}`);
    const v: RunnerVerdict = { version: 1, repository: input.repository, sha: input.sha, name: config.name, kind: input.event === "pull_request" ? "landing" : "main", host: input.host, run_id: `castci-${input.id}`, started_at: Date.now(), finished_at: Date.now(), status: "completed", conclusion: "infra", jobs: [] };
    brokeBefore(input.out, v, masker.apply.bind(masker));
  } finally {
    noteResources(input.out, sampler.stop(), masker.apply.bind(masker), say);
    release();
    chownOut();
  }
  return 0;
}

/** resources.json beside the verdict, and the host's readings on the verdict's notes of the jobs that did not pass. */
function noteResources(out: string, resources: RunResources, mask: (t: string) => string, say: (l: string) => void): void {
  try {
    writeFileSync(path.join(out, "resources.json"), `${JSON.stringify(resources, null, 2)}\n`);
    say(`resources: peak ${resources.peakAnonGiB} GiB anonymous, ${resources.peakChargedGiB} GiB charged${resources.atEnd ? `; host at end ${describeReadings(resources.atEnd)}` : ""}`);
    const file = path.join(out, "verdict.json");
    if (!existsSync(file)) return;
    const noted = withHostNote(JSON.parse(readFileSync(file, "utf-8")) as RunnerVerdict, hostNote(resources));
    const tmp = path.join(out, `.verdict.json.${process.pid}`);
    writeFileSync(tmp, `${mask(JSON.stringify(noted, null, 2))}\n`);
    renameSync(tmp, file);
  } catch (err) {
    say(`resources: ${err instanceof Error ? err.message : String(err)}`);
  }
}
