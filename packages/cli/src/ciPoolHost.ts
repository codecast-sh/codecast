// The CI pool as a daemon duty (ct-103161): on a host whose role marker says it is in a repository's CI pool
// (/etc/codecast-ci/pool.json), the daemon watches the repository's main, queues each new first-parent commit in
// codecast (ciLeases.enqueue), and claims queued shas into its free run slots, each run a detached
// `cast ci run <sha> --lease <id>` that heartbeats its lease and finishes it. No laptop and no ssh: every host in the
// pool runs this same tick, and the lease decides who runs what. A host that dies mid-run stops heartbeating; two
// minutes on, its lease is expired and the next host's tick takes the sha over.
//
// A machine without the marker spends nothing: the tick reads one missing file and returns.

import { spawn, spawnSync } from "./proc.js";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_HOST_LAYOUT } from "@codecast/shared/contracts/ciConfig";
import { pushQueue } from "@codecast/shared/contracts/ciQueue";

export type PoolMarker = { role: "ci"; pool: string; repo: string; host: string; slots: number; mirror?: string; lanes?: Array<"linux" | "darwin">; branch?: string };

export const poolFile = () => process.env.CASTCI_POOL_FILE ?? DEFAULT_HOST_LAYOUT.pool_file;
const home = () => process.env.HOME || os.homedir();
const stateFile = () => path.join(home(), ".codecast", "ci-pool", "state.json");

export function readPoolMarker(file = poolFile()): PoolMarker | null {
  try {
    const m = JSON.parse(readFileSync(file, "utf-8")) as PoolMarker;
    if (m.role !== "ci" || typeof m.repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(m.repo) || typeof m.host !== "string") return null;
    return { ...m, slots: Number.isInteger(m.slots) && m.slots > 0 ? m.slots : 1 };
  } catch {
    return null;
  }
}

type Run = { sha: string; lane: "linux" | "darwin"; id: string; pid: number; started_at: number };
type State = { lastHead: string | null; runs: Run[]; registeredAt?: number };

function loadState(): State {
  try {
    return JSON.parse(readFileSync(stateFile(), "utf-8")) as State;
  } catch {
    return { lastHead: null, runs: [] };
  }
}

function saveState(s: State) {
  mkdirSync(path.dirname(stateFile()), { recursive: true });
  const tmp = `${stateFile()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
  renameSync(tmp, stateFile());
}

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

const git = (dir: string, args: string[], timeoutMs = 120_000) => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8", timeout: timeoutMs });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};

/** How to start this same cast from a daemon: the compiled binary, or bun with the CLI's entry when run from source. */
export function castArgv(execPath = process.execPath, script = process.argv[1]): string[] {
  if (path.basename(execPath).startsWith("bun") && script) {
    const dir = path.dirname(script);
    for (const entry of ["index.ts", "index.js"]) if (existsSync(path.join(dir, entry))) return [execPath, path.join(dir, entry)];
  }
  return [execPath];
}

type Post = (route: string, body: Record<string, unknown>) => Promise<any>;

/** One tick: watch main, queue what landed, and claim queued shas into this host's free slots. */
export async function tickCiPool(o: { marker: PoolMarker; post: Post; log: (line: string) => void; spawnRun?: (argv: string[], logFile: string, log: (line: string) => void) => number | null }): Promise<void> {
  const { marker, post, log } = o;
  const mirror = marker.mirror ?? DEFAULT_HOST_LAYOUT.mirror;
  const branch = marker.branch ?? "main";
  const lanes = marker.lanes ?? [process.platform === "darwin" ? "darwin" : "linux"];
  const state = loadState();
  state.runs = state.runs.filter((r) => alive(r.pid));
  // The pool's registration: GitHub's webhooks queue for a repository only while codecast knows it has a pool.
  if (Date.now() - (state.registeredAt ?? 0) > 60 * 60_000) {
    await post("/cli/ci/lease/register-pool", { repository: marker.repo, branch, lanes, host: marker.host });
    state.registeredAt = Date.now();
  }

  // Watch main through the mirror's origin; fetch under the mirror's lock (cast ci run fetches the same way).
  const remote = git(mirror, ["ls-remote", "origin", `refs/heads/${branch}`], 30_000);
  const head = remote.code === 0 ? remote.out.split(/\s/)[0] : "";
  if (/^[0-9a-f]{40}$/.test(head ?? "") && head !== state.lastHead) {
    // flock is util-linux's; a Mac (the macOS lane) has none and fetches unlocked.
    const fetchArgv = ["git", "-C", mirror, "fetch", "-q", "origin", `+refs/heads/${branch}:refs/heads/${branch}`];
    const hasFlock = spawnSync("sh", ["-c", "command -v flock"]).status === 0;
    const fetched = hasFlock ? spawnSync("flock", [`${mirror}.lock`, ...fetchArgv], { encoding: "utf-8", timeout: 5 * 60_000 }) : spawnSync(fetchArgv[0]!, fetchArgv.slice(1), { encoding: "utf-8", timeout: 5 * 60_000 });
    if (fetched.status === 0) {
      // The same rule GitHub's push webhook queues by (shared/contracts/ciQueue.ts); enqueue is idempotent, so this
      // tick and the webhook never double a sha. Main rewritten under us (lastHead not an ancestor) is a forced push.
      const last = state.lastHead;
      const forced = !!last && git(mirror, ["merge-base", "--is-ancestor", last, head!]).code !== 0;
      const commits = pushQueue({
        before: last,
        after: head!,
        forced,
        chain: last && !forced ? git(mirror, ["rev-list", "--first-parent", "--reverse", `${last}..${head}`]).out.split("\n").filter(Boolean) : [],
        parentOf: (sha) => git(mirror, ["rev-parse", "--verify", "-q", `${sha}^`]).out || null,
      });
      for (const lane of lanes) await post("/cli/ci/lease/enqueue", { repository: marker.repo, lane, commits, event: "push" });
      log(`ci pool: ${marker.repo} main at ${head!.slice(0, 10)}, queued ${commits.length}`);
      state.lastHead = head!;
    } else log(`ci pool: fetching ${branch} into ${mirror} failed: ${(fetched.stderr ?? "").trim().slice(-300)}`);
  }

  try {
    for (const lane of lanes) {
      let free = marker.slots - state.runs.filter((r) => r.lane === lane).length;
      if (free <= 0) continue;
      const pending = await post("/cli/ci/lease/pending", { repository: marker.repo, lane, limit: 20 });
      for (const lease of pending?.leases ?? []) {
        if (free <= 0) break;
        const id = `${String(lease.sha).slice(0, 12)}-${Date.now().toString(36)}`;
        const claim = await post("/cli/ci/lease/claim", { repository: marker.repo, sha: lease.sha, lane, event: lease.event ?? "push", host: marker.host, run_id: id });
        if (!claim?.claimed) continue;
        const leaseKey = { repository: marker.repo, sha: lease.sha, lane, event: lease.event ?? "push", host: marker.host, run_id: id };
        // A push lease runs only a commit on the pool's branch: anything else in the queue did not come from main, and
        // this host would run it with the repository's secrets. It ends as refused, so it stops waking the pool.
        if ((lease.event ?? "push") === "push" && git(mirror, ["merge-base", "--is-ancestor", lease.sha, `refs/heads/${branch}`]).code !== 0) {
          await post("/cli/ci/lease/finish", { ...leaseKey, conclusion: "refused" });
          log(`ci pool: refused ${String(lease.sha).slice(0, 10)} (${lane}): not on ${branch}`);
          continue;
        }
        const argv = [...castArgv(), "ci", "run", lease.sha, "--lease", id, "--os", lane, "--repository", marker.repo,
          ...(lease.event === "pull_request" ? ["--event", "pull_request", ...(lease.landing ? ["--landing", lease.landing] : [])] : []),
          ...(lease.before ? ["--before", lease.before] : []),
          // The macOS lane has no sandbox yet (no slot users or namespaces on macOS): its runs go unsandboxed.
          ...(lane === "darwin" ? ["--unsandboxed"] : [])];
        const logFile = path.join(home(), "ci", "runs", `${lease.sha}-${lane}.dispatch.log`);
        const pid = (o.spawnRun ?? spawnDetached)(argv, logFile, log);
        if (pid === null) {
          // Nothing started: give the sha back for the next free slot rather than hold it under a run that never was.
          await post("/cli/ci/lease/release", leaseKey);
          continue;
        }
        state.runs.push({ sha: lease.sha, lane, id, pid, started_at: Date.now() });
        free--;
        log(`ci pool: claimed ${String(lease.sha).slice(0, 10)} (${lane})${claim.took_over ? `, taken over from ${claim.took_over}` : ""} as castci-${id}, pid ${pid}`);
      }
    }
  } finally {
    // Runs already started are recorded even when a later post throws, so the next tick counts their slots.
    saveState(state);
  }
}

/** Starts a run detached from the daemon; null when it never started (no pid), which the caller hands back. */
function spawnDetached(argv: string[], logFile: string, log: (line: string) => void): number | null {
  mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = openSync(logFile, "a");
  try {
    const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, CODECAST_CWD: home() } });
    // A spawn error arrives as an event; unheard, it would throw in the daemon.
    child.on("error", (err) => log(`ci pool: ${argv[0]} failed to start: ${err.message}`));
    child.unref();
    return child.pid ?? null;
  } finally {
    closeSync(fd);
  }
}

let ticking = false;

export async function daemonCiPoolTick(opts: { siteUrl: string | null; token: string | null; log: (line: string) => void }): Promise<void> {
  if (ticking || !opts.siteUrl || !opts.token) return;
  const marker = readPoolMarker();
  if (!marker) return;
  ticking = true;
  try {
    const post: Post = async (route, body) => {
      const resp = await fetch(`${opts.siteUrl}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: opts.token, ...body }), signal: AbortSignal.timeout(30_000) });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || (data && typeof data === "object" && "error" in data)) throw new Error((data as any)?.error ?? `${route} answered ${resp.status}`);
      return data;
    };
    await tickCiPool({ marker, post, log: opts.log });
  } finally {
    ticking = false;
  }
}
