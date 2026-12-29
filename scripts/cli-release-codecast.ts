#!/usr/bin/env bun
// A CLI release on codecast's own machines, no GitHub Actions in it: scripts/cut-cli-release.sh --runner codecast
// (the cli deploy target's send) runs this. The release is the same two workflows GitHub ran, run by codecast's
// runner (`cast ci run --workflow`), each where it has to run:
//
//   1. Cut, on the signing Mac, at once: the deploy's commit (--deploy-sha, which the server sends when it lands on main,
//      before its CI has a verdict), else --source, else main's tip. The version is allocated first (scripts/
//      cli-release-version.ts), under this Mac's release lock, which a second release waits on and which is held only
//      through the cut. cut-cli-release.yml with .codecast/release/cut.toml builds the two darwin
//      binaries, signs and verifies them and the helper, writes the manifest and uploads the staging objects.
//      The workflow is main's tip's, the source checked out by its own step, as GitHub ran it.
//   2. Wait for the source commit's codecast CI verdict, or a green one on a later main commit holding it, as the pool
//      runs only a queued chain's newest commit (release-ci-verdict.ts chainVerdict; the runnerOrFallback rule). Red
//      stops the release with nothing published. The cut reads the same verdict while it runs, and red ends it there
//      (ci/release-ci-watch.ts), so a doomed cut never holds the next send.
//   3. Finalize on a Linux host: finalize-cli-release.yml with .codecast/release/finalize.toml and the verdict as
//      ci_verdict, its gate. It builds the linux and windows binaries, checks identity, the darwin staging bytes and immutable objects, tags the
//      source commit, publishes the GitHub release, and publishes latest.json only over an older release (a lower
//      version, from a commit the source holds): a newer release that finished first supersedes it, and the server
//      closes its deploy as carried by that one.
//
// --dry-run builds, signs and verifies the darwin binaries (the cut's dry run) and has finalize build the non-macOS
// three and check the verdict, uploading, tagging and publishing nothing. Each phase's time is
// printed and written to <out>/timings.json, with each step's time in the cut (when it runs here) and in finalize; the
// last lines name the disk finalize took on its host and each half's slowest steps.
//
// Where each half runs: --mac and --linux take `local` (this machine), `host:<id>` (a codecast cloud host, reached with
// `cast run --host <id>`, which runs the half unsandboxed in a fresh clone with the host's own cast and login), or an
// ssh host that has cast and a login (CLI_RELEASE_MAC, CLI_RELEASE_LINUX). Over ssh a Linux CI pool host runs finalize
// sandboxed; `local`, `host:` and a Mac run unsandboxed. A half's secrets come from the vault, read by the login of
// the machine it runs on.
//
// --linux-room <MB> --linux-else <host> --linux-else-room <MB> hand finalize to the other host while the --linux one has
// less disk free than its room and the other has its own (cli-release-host.ts). Read right before finalize starts.
//
//   bun scripts/cli-release-codecast.ts [--dry-run] [--mac <local|host>] [--linux <local|host>] [--repo <dir>]
//                                       [--linux-room <MB> --linux-else <host> --linux-else-room <MB>]
//                                       [--source <sha>] [--workflow-ref <sha>] [--out <dir>]
//                                       [--deploy-sha <sha>]  (the deploy's commit; default CAST_DEPLOY_SHA)
//
// The source must be on main (the cut refuses any other). CI_WAIT_SECONDS bounds the verdict wait (default 3600).

import { execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { readChainVerdict, decidingRow, type VerdictRow } from "./ci/release-ci-verdict";
import { type Chain, untilRed } from "./ci/release-ci-watch";
import { finalizeHost, freeMbOf } from "./cli-release-host";
import { hostStepTimes, slowestSteps, type StepTime, stepDurations } from "./cli-release-steps";
import { diskLine, diskSaid, hostWork } from "./cli-release-disk";
import { allocateVersion, publishedThis, seenVersions, takeReleaseLock } from "./cli-release-version";
import { SEND_CI_RED, SEND_NOTHING_SENT } from "../packages/shared/contracts/lineDeploy";
import { endStation, endStationsOnExit } from "../packages/cli/src/workflow/stationProcs";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dryRun = args.includes("--dry-run");
const repo = path.resolve(flag("--repo") ?? process.cwd());
const mac = flag("--mac") ?? process.env.CLI_RELEASE_MAC ?? (process.platform === "darwin" ? "local" : "");
const linux = flag("--linux") ?? process.env.CLI_RELEASE_LINUX ?? (process.platform === "linux" ? "local" : "");
const linuxRoomMb = Number(flag("--linux-room") ?? 0);
const linuxElse = flag("--linux-else");
const linuxElseRoomMb = Number(flag("--linux-else-room") ?? 0);
// The cast to run (`bun <path>/packages/cli/src/index.ts` runs a checkout's own).
const [cast, ...castPre] = (process.env.CAST_BIN ?? "cast").split(" ").filter(Boolean) as [string, ...string[]];
const out = path.resolve(flag("--out") ?? path.join(os.tmpdir(), `cli-release-${Date.now().toString(36)}`));
const deploySha = flag("--deploy-sha") ?? process.env.CAST_DEPLOY_SHA;
const ciWaitSeconds = Number(process.env.CI_WAIT_SECONDS ?? 3600);
const pollSeconds = Number(process.env.CI_POLL_SECONDS ?? 15);
const GITHUB_REPO = "https://github.com/codecast-sh/codecast.git";
const LATEST_JSON = "https://dl.codecast.sh/latest.json";
/** How many main commits after the source the verdict wait reads, newest first (a `cast ci show` each). */
const LATER_COMMITS = 15;

if (mac.startsWith("host:")) {
  console.error("The cut runs on the signing Mac, whose kept manifest the driver reads: --mac takes local or an ssh host.");
  process.exit(2);
}
if (![linuxRoomMb, linuxElseRoomMb].every((mb) => Number.isFinite(mb) && mb >= 0) || new Set([!!linuxRoomMb, !!linuxElse, !!linuxElseRoomMb]).size > 1 || (linuxElse && ![linux, linuxElse].every((w) => w.startsWith("host:")))) {
  console.error("--linux-room <MB>, --linux-else host:<id> and --linux-else-room <MB> go together, and with --linux host:<id>.");
  process.exit(2);
}
if (!mac || !linux) {
  console.error("Name where each half runs: --mac <local|ssh host> and --linux <local|ssh host> (or CLI_RELEASE_MAC, CLI_RELEASE_LINUX).");
  process.exit(2);
}
mkdirSync(out, { recursive: true });

const timings: Record<string, number> = {};
const steps: Record<string, StepTime[]> = {};
const t0 = Date.now();
const saveTimings = () =>
  writeFileSync(path.join(out, "timings.json"), `${JSON.stringify({ ...timings, total: Math.round((Date.now() - t0) / 100) / 10, steps }, null, 2)}\n`);
async function phase<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
  const t = Date.now();
  console.log(`── ${name}`);
  try {
    return await fn();
  } finally {
    timings[name] = Math.round((Date.now() - t) / 100) / 10;
    console.log(`   ${name}: ${timings[name]}s`);
    saveTimings();
  }
}

/**
 * Each step's time in one half, from its job logs (the cut's when it ran here; finalize's as the host run printed them),
 * saved at once: a half that fails stops the release before another phase would save them.
 */
function recordSteps(half: string, logs: string[]): void {
  const times = logs.filter((f) => existsSync(f)).flatMap((f) => stepDurations(readFileSync(f, "utf-8")));
  if (!times.length) return;
  steps[half] = times;
  saveTimings();
}

const git = (a: string[]) => {
  const r = spawnSync("git", ["-C", repo, ...a], { encoding: "utf-8" });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};

/**
 * What runs a half on a codecast cloud host (`host:<id>`): `cast run` sends a working directory holding only the
 * release config (hostRunSeed) and forwards no stdin, so the arguments ride in an env var, and the run checks out from
 * a clone of the public repository. The host's own cast runs it, never anything a machine sent. The clone borrows the
 * objects of a mirror the host keeps and refreshes under a lock, so it fetches only what is new, not the whole history
 * (29s on dp-7687).
 */
const HOST_RUN_SCRIPT = [
  "set -euo pipefail",
  hostWork(),
  'config="$PWD/$CLI_RELEASE_CONFIG"',
  'url="https://github.com/$CLI_RELEASE_REPOSITORY.git"',
  'mirror="$HOME/.cache/cli-release/${CLI_RELEASE_REPOSITORY//\\//_}.git"',
  'mkdir -p "${mirror%/*}"',
  // A mirror that cannot be refreshed is left alone (another run may be borrowing its objects); this run clones in full.
  // Only the lock holder builds the mirror, so it clears what a killed build left (the host runner SIGKILLs on timeout
  // and cancel); without that, every later run would clone in full. Branches and tags only: GitHub's refs/pull/* are
  // thousands of refs no release reads.
  'if ( flock 9; if [[ -d "$mirror" ]]; then git -C "$mirror" fetch -q --prune --tags origin; else rm -rf "$mirror.new" && git clone -q --bare "$url" "$mirror.new" && git -C "$mirror.new" config remote.origin.fetch "+refs/heads/*:refs/heads/*" && mv "$mirror.new" "$mirror"; fi ) 9>"$mirror.lock"; then',
  '  git clone -q --no-checkout --reference "$mirror" "$url" "$work/repo"',
  'else',
  '  git clone -q --no-checkout "$url" "$work/repo"',
  'fi',
  'mapfile -t args < <(printf \'%s\' "$CLI_RELEASE_ARGS" | base64 -d | jq -r \'.[]\')',
  // The trap deletes the run's directory, so a red run prints its job logs' ends first, or its failure is lost.
  'code=0; cast "${args[@]}" --repo "$work/repo" --config "$config" --unsandboxed --out "$work/out" || code=$?',
  'if (( code != 0 )); then for log in "$work"/out/jobs/*.log; do [[ -f "$log" ]] && { echo "── ${log##*/} (last 80 lines)"; tail -n 80 "$log"; }; done; fi',
  `for log in "$work"/out/jobs/*.log; do [[ -f "$log" ]] && { awk '${hostStepTimes}' "$log" || true; }; done`,
  diskSaid,
  'exit "$code"',
].join("\n");

/** `cast run`'s argv for one half on a cloud host. */
function hostRunArgs(host: string, runArgs: string[], config: string, repository = "codecast-sh/codecast"): string[] {
  return [
    "run", "--host", host, "-q", "--queue-wait", "1800",
    "--env", `CLI_RELEASE_ARGS=${Buffer.from(JSON.stringify(runArgs)).toString("base64")}`,
    "--env", `CLI_RELEASE_CONFIG=${config}`,
    "--env", `CLI_RELEASE_REPOSITORY=${repository}`,
    "--", "bash", "-c", HOST_RUN_SCRIPT,
  ];
}

/**
 * The working directory a host run sends: a one-commit repository holding only the release config. `cast run`
 * snapshots its working directory before it sends, and a snapshot of this checkout took 120s of the release Mac's
 * time while it was busy (dp-7687), though the run reads nothing from it but the config.
 */
function hostRunSeed(config: string): string {
  const seed = path.join(out, "host-run-seed");
  rmSync(seed, { recursive: true, force: true });
  mkdirSync(path.dirname(path.join(seed, config)), { recursive: true });
  writeFileSync(path.join(seed, config), readFileSync(path.join(repo, config)));
  const g = (a: string[]) => {
    const r = spawnSync("git", ["-C", seed, ...a], { encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`making the host run's seed: git ${a.join(" ")}: ${(r.stderr ?? "").trim()}`);
  };
  g(["init", "-q"]);
  g(["add", "-A"]);
  g(["-c", "user.name=cli-release", "-c", "user.email=cli-release@codecast.sh", "commit", "-q", "-m", "release config"]);
  return seed;
}

/** Free disk on a cloud host, where a run there works (/tmp), as `df` says over `cast run`; null when it does not say. */
async function hostFreeMb(where: string): Promise<number | null> {
  const { stdout } = await promisify(execFile)(cast, [...castPre, "run", "--host", where.slice("host:".length), "-q", "--queue-wait", "120", "--", "df", "-Pk", "/tmp"],
    { cwd: hostRunSeed(".codecast/release/finalize.toml"), encoding: "utf-8", timeout: 180_000, env: hostRunEnv() });
  return freeMbOf(stdout);
}

/** A release goes to the host it names even while that host is reserved: a reservation must not stop releases. */
const hostRunEnv = () => ({ ...process.env, CAST_RUN_RESERVED: "a codecast CLI release finalizes on this host" });

/** The runs this driver started in process groups of their own, ended with it when it is stopped. */
const running = new Set<number>();

/**
 * One `cast ci run --workflow` on a machine, its output streamed with a prefix: its process, and its exit code. A run
 * here or over ssh leads its own process group, so endStation can end it with every step it started.
 */
function runWorkflow(where: string, label: string, sha: string, workflow: string, config: string, extra: string[], dir: string): { pid: number; code: Promise<number> } {
  const local = where === "local";
  const host = where.startsWith("host:") ? where.slice("host:".length) : null;
  const runArgs = ["ci", "run", sha, "--workflow", workflow, ...extra, ...(local ? ["--repo", repo, "--config", path.join(repo, config)] : host ? [] : ["--config", "/dev/stdin"]), ...(host ? [] : ["--out", dir])];
  const quoted = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const child = local
    ? spawn(cast, [...castPre, ...runArgs], { detached: true, stdio: ["ignore", "pipe", "pipe"] })
    : host
      ? spawn(cast, [...castPre, ...hostRunArgs(host, runArgs, config)], { cwd: hostRunSeed(config), stdio: ["ignore", "pipe", "pipe"], env: hostRunEnv() })
      : spawn("ssh", ["-o", "BatchMode=yes", where, `bash -lc ${quoted(["cast", ...runArgs].map(quoted).join(" "))}`], { detached: true, stdio: ["pipe", "pipe", "pipe"] });
  if (!host && child.pid) running.add(child.pid);
  if (!local && !host) {
    child.stdin!.end(readFileSync(path.join(repo, config)));
  }
  const log = openSync(path.join(out, `${label}.log`), "a");
  const relay = (b: Buffer) => {
    for (const line of b.toString().split("\n").filter(Boolean)) console.log(`   [${label}] ${line}`);
    writeFileSync(log, b);
  };
  child.stdout!.on("data", relay);
  child.stderr!.on("data", relay);
  return { pid: child.pid!, code: new Promise((resolve) => child.on("close", (code) => { running.delete(child.pid!); closeSync(log); resolve(code ?? 2); })) };
}

/** A file the job kept, from the run's verdict directory on that machine. */
function kept(where: string, dir: string, job: string, file: string): string {
  const p = `${dir}/jobs/${job}-kept/${file}.gz`;
  const bytes = where === "local" ? (existsSync(p) ? readFileSync(p) : null) : (() => {
    const r = spawnSync("ssh", ["-o", "BatchMode=yes", where, `cat '${p}'`], { maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : null;
  })();
  if (!bytes) throw new Error(`${job} kept no ${file} (${where}:${p})`);
  return gunzipSync(bytes).toString("utf-8").trim();
}

/**
 * The verdict that decides one commit (runnerOrFallback), as finalize's gate reads it. Read without blocking: the cut's
 * output streams while it is read.
 */
async function verdictOn(sha: string): Promise<VerdictRow | null> {
  try {
    const { stdout } = await promisify(execFile)(cast, [...castPre, "ci", "show", sha, "--json", "--repo", "codecast-sh/codecast"], { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 });
    return decidingRow(JSON.parse(stdout));
  } catch {
    return null;
  }
}

/** Where CI leaves a release of `source` now: its own verdict, else a later main commit's that holds it (chainVerdict). */
async function ciNow(source: string): Promise<Chain> {
  const own = await verdictOn(source);
  return readChainVerdict(source, own, async () => {
    if (git(["fetch", "-q", "origin", "main"]).code !== 0) return [];
    const later = git(["rev-list", "--first-parent", `--max-count=${LATER_COMMITS}`, `${source}..origin/main`]);
    if (later.code !== 0) return [];
    const descendants = later.out.split("\n").filter((sha) => sha && git(["merge-base", "--is-ancestor", source, sha]).code === 0);
    return Promise.all(descendants.map(verdictOn));
  });
}
const redOn = (source: string, v: VerdictRow | null) => `CI ended ${v?.conclusion} on ${v?.sha?.slice(0, 10)}${v?.sha === source ? "" : `, which holds ${source.slice(0, 10)}`}`;

async function latestJson(): Promise<string | null> {
  try {
    const r = await fetch(LATEST_JSON, { headers: { "Cache-Control": "no-cache" } });
    return r.ok ? await r.text() : null;
  } catch {
    return null;
  }
}

/** CI never gave the source a verdict (infra, or the wait ran out): nothing was sent, and a CI rerun may still pass it. */
class NothingSent extends Error {}
class CiRed extends Error {}

const shipMark = (sha: string, version: string, deploy: string) => {
  const mark = spawnSync(cast, [...castPre, "ship", "mark", "--surface", "cli", "--sha", sha, "--version", version, "--deploy", deploy], { encoding: "utf-8" });
  if (mark.status !== 0) console.log(`   recording ${deploy} live failed (the live reader will catch it): ${(mark.stderr || mark.stdout).trim()}`);
};

// This Mac's release lock: held through version allocation and the cut, so two releases never hand out one version or
// sign at once here. A second release (sent by hand) waits for it.
const commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]).out;
const releaseCut = await takeReleaseLock(path.join(commonDir, "codecast-cli-release.lock"), (holder) => console.log(`   waiting for the cut in flight here (pid ${holder})`));
process.on("exit", () => { endStationsOnExit(running); releaseCut(); });
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => process.exit(130));

try {
  if (git(["fetch", "-q", "origin", "main", "--tags"]).code !== 0) throw new Error("git fetch origin main failed");
  const workflowRef = flag("--workflow-ref") ?? git(["rev-parse", "origin/main"]).out;
  const named = flag("--source") ?? deploySha;
  const source = named ? git(["rev-parse", named]).out : workflowRef;
  if (!/^[0-9a-f]{40}$/.test(source)) throw new Error(`no commit ${named}`);

  const version = await phase("allocate the version", async () => {
    const tags = spawnSync("git", ["ls-remote", "--tags", "--refs", GITHUB_REPO, "refs/tags/v*"], { encoding: "utf-8" });
    if (tags.status !== 0) throw new Error(`reading the release tags: ${(tags.stderr ?? "").trim()}`);
    const latest = await latestJson();
    if (!latest) throw new Error(`reading ${LATEST_JSON} failed`);
    // A dry run uses the number without taking it.
    return allocateVersion(path.join(commonDir, "codecast-cli-release-version"), seenVersions(tags.stdout, latest), !dryRun);
  });
  console.log(`   ${version} from ${source.slice(0, 12)}, workflows from ${workflowRef.slice(0, 12)}${dryRun ? " (dry run)" : ""}`);

  const cutLocalDir = mac === "local" ? path.join(out, "cut") : `/tmp/cli-release-runs/${Date.now().toString(36)}-cut`;
  // Red CI on the source ends the cut where it is (a dry run reads the verdict once, after). Off this Mac, stopping it
  // ends only the ssh session.
  const cut = await phase("cut on the Mac (build, sign, verify, manifest, staging upload)", () => {
    const run = runWorkflow(mac, "cut", workflowRef, ".github/workflows/cut-cli-release.yml", ".codecast/release/cut.toml",
      ["--os", "darwin", "--unsandboxed", "--input", `version=${version}`, ...(dryRun ? ["--input", "dry_run=true"] : []), ...(source !== workflowRef || !dryRun ? ["--input", `source_commit=${source}`] : [])], cutLocalDir);
    return dryRun ? run.code.then((done) => ({ done })) : untilRed(run.code, () => ciNow(source), () => endStation(run.pid), pollSeconds * 1000);
  });
  if (mac === "local") recordSteps("cut", [path.join(cutLocalDir, "jobs", "build.log")]);
  if ("red" in cut) throw new CiRed(`${redOn(source, cut.red.row)}: the cut was stopped, nothing published`);
  const cutCode = cut.done;
  if (cutCode !== 0) throw new Error(`the cut ended ${cutCode === 1 ? "red" : "infra"} (log: ${path.join(out, "cut.log")})`);

  const manifest = JSON.parse(kept(mac, cutLocalDir, "build", "release-manifest.json")) as { version: string; source_commit: string };
  writeFileSync(path.join(out, "release-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const uploadedAfter = dryRun ? new Date().toISOString().replace(/\.\d+Z$/, "Z") : kept(mac, cutLocalDir, "build", "uploaded-after");
  releaseCut();

  // The cut ran while CI ran on the same commit: finalize waits for its verdict, or a later main commit's that holds it
  // (chainVerdict). A dry run reads it once.
  const verdict = await phase("wait for the CI verdict", async () => {
    const deadline = Date.now() + ciWaitSeconds * 1000;
    for (;;) {
      const { state, row: v } = await ciNow(source);
      if (state === "red") throw new CiRed(`${redOn(source, v)}: nothing published`);
      if (state === "green" || dryRun) return v;
      if (Date.now() > deadline) throw new NothingSent(`no green CI verdict on ${source.slice(0, 10)} in ${ciWaitSeconds}s: nothing published`);
      await Bun.sleep(pollSeconds * 1000);
    }
  });
  writeFileSync(path.join(out, "ci-verdict.json"), `${JSON.stringify(verdict, null, 2)}\n`);

  const finHost = await finalizeHost({ where: linux, roomMb: linuxRoomMb }, linuxElse ? { where: linuxElse, roomMb: linuxElseRoomMb } : undefined, hostFreeMb);
  if (finHost.why) console.log(`   ${finHost.why}: finalizing on ${finHost.where}`);
  const finDir = linux === "local" ? path.join(out, "finalize") : `/tmp/cli-release-runs/${Date.now().toString(36)}-finalize`;
  const finCode = await phase(dryRun ? "finalize dry run on Linux (identity, rebuilds, CI gate)" : "finalize on Linux (gate, immutable objects, tag, release, latest.json)", () =>
    runWorkflow(finHost.where, "finalize", workflowRef, ".github/workflows/finalize-cli-release.yml", ".codecast/release/finalize.toml", [
      ...(linux === "local" ? ["--unsandboxed"] : []),  // host: adds it in HOST_RUN_SCRIPT
      "--input", `version=${manifest.version}`,
      "--input", `source_commit=${manifest.source_commit}`,
      "--input", `artifact_manifest=${JSON.stringify(manifest)}`,
      "--input", `uploaded_after=${uploadedAfter}`,
      "--input", "wait_minutes=30",
      "--input", `ci_verdict=${verdict ? JSON.stringify(verdict) : ""}`,
      ...(dryRun ? ["--input", "dry_run=true"] : []),
    ], finDir).code);
  recordSteps("finalize", linux === "local" ? [path.join(finDir, "jobs", "finalize.log")] : [path.join(out, "finalize.log")]);
  if (finCode !== 0) throw new Error(`finalize ended ${finCode === 1 ? "red" : "infra"} (log: ${path.join(out, "finalize.log")})`);
  // latest.json now names this release: record the deploy live here rather than leave it to the server's 5-minute poll
  // of the target's live reader. When it names another (a newer release finished first and carries this one), the
  // deploy is left to the server: that release's deploy closed this one as superseded when it went live.
  const live = dryRun ? null : JSON.parse((await latestJson()) ?? "null") as { version?: string; sourceCommit?: string } | null;
  const ours = publishedThis(live, manifest);
  const deploy = process.env.CAST_DEPLOY_ID;
  if (!dryRun && !live) console.log(`   reading ${LATEST_JSON} failed; the live reader settles ${deploy ?? "the deploy"}`);
  else if (!dryRun && !ours) console.log(`   superseded: latest.json names ${live!.version} (${live!.sourceCommit?.slice(0, 10)}), not ${manifest.version}`);
  if (ours && deploy) shipMark(manifest.source_commit, manifest.version, deploy);
  // Last, where the deploy's preview of this log keeps them.
  const disk = linux.startsWith("host:") ? diskLine(readFileSync(path.join(out, "finalize.log"), "utf-8")) : null;
  if (disk) console.log(`   finalize ${disk}`);
  for (const [half, times] of Object.entries(steps)) console.log(`   slowest ${half} steps: ${slowestSteps(times)}`);
  console.log(`${dryRun ? "dry run passed" : ours ? `CLI ${manifest.version} released` : `CLI ${manifest.version} tagged`} from ${manifest.source_commit.slice(0, 12)} in ${Math.round((Date.now() - t0) / 1000)}s; timings in ${path.join(out, "timings.json")}`);
} catch (err) {
  console.error(`release stopped: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(err instanceof NothingSent ? SEND_NOTHING_SENT : err instanceof CiRed ? SEND_CI_RED : 1);
}
