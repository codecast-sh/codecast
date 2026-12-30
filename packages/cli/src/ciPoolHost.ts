// The CI pool as a daemon duty (ct-103161): on a host whose role marker says it is in a repository's CI pool
// (/etc/codecast-ci/pool.json), the daemon watches the repository's main, queues each new first-parent commit in
// codecast (ciLeases.enqueue), and claims queued shas into its free run slots, each run a detached
// `cast ci run <sha> --lease <id>` that heartbeats its lease and finishes it. No laptop and no ssh: every host in the
// pool runs this same tick, and the lease decides who runs what. A host that dies mid-run stops heartbeating; two
// minutes on, its lease is expired and the next host's tick takes the sha over.
//
// A machine without the marker spends nothing: the tick reads one missing file and returns.
//
// On a host that also carries agent sessions (Union's line hosts), the repository's ci.toml [host] decides whether the
// host may take a run now (ciRun/host.ts): its CI slot free (shared with Union's own-ci under shared_ci_slot) and its
// memory and pressure readings admitted. A host that may not leaves the leases queued for another host; a sha this
// host gave back after an infra run is left to another host for a while.

import { execFileAsync, spawn } from "./proc.js";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_HOST_LAYOUT, parseCiConfig, type CiConfig } from "@codecast/shared/contracts/ciConfig";
import { pushQueue } from "@codecast/shared/contracts/ciQueue";
import { admissionRefusal, avoiding, ciSlotCount, ciSlotDir, describeReadings, heldSlots, hostReadings, sweepAvoid, type HostReadings } from "./ciRun/host.js";
import { entryArgv } from "./bunIsolation.js";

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
type State = { lastHead: string | null; runs: Run[]; registeredAt?: number; refusal?: string | null; runnerName?: string; hidden?: Array<"linux" | "darwin"> };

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

// Off the event loop: the tick runs inside the daemon, which also carries the host's agent sessions.
async function run(file: string, args: string[], timeoutMs: number): Promise<{ code: number; out: string; err: string }> {
  try {
    const r = await execFileAsync(file, args, { encoding: "utf-8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
    return { code: 0, out: String(r.stdout ?? "").trim(), err: String(r.stderr ?? "").trim() };
  } catch (e: any) {
    return { code: typeof e?.code === "number" ? e.code : 1, out: String(e?.stdout ?? "").trim(), err: String(e?.stderr ?? e?.message ?? "").trim() };
  }
}
const git = (dir: string, args: string[], timeoutMs = 120_000) => run("git", ["-C", dir, ...args], timeoutMs);

/** Fetches the pool's branch into the mirror, under the mirror's lock (cast ci run fetches the same way). */
async function fetchBranch(mirror: string, branch: string) {
  // flock is util-linux's; a Mac (the macOS lane) has none and fetches unlocked.
  const fetchArgv = ["git", "-C", mirror, "fetch", "-q", "origin", `+refs/heads/${branch}:refs/heads/${branch}`];
  const hasFlock = (await run("sh", ["-c", "command -v flock"], 10_000)).code === 0;
  return hasFlock ? await run("flock", [`${mirror}.lock`, ...fetchArgv], 5 * 60_000) : await run(fetchArgv[0]!, fetchArgv.slice(1), 5 * 60_000);
}

/**
 * Whether a commit is on the pool's branch. The mirror's copy can be older than lastHead says (a spot host's mirror
 * lives on instance storage a stop wipes and the image reseeds), so a commit the mirror lacks is checked again after a
 * fresh fetch; null when that fetch fails and the answer is unknown.
 */
async function onBranch(mirror: string, branch: string, sha: string): Promise<boolean | null> {
  const isAncestor = async () => (await git(mirror, ["merge-base", "--is-ancestor", sha, `refs/heads/${branch}`])).code === 0;
  if (await isAncestor()) return true;
  if ((await fetchBranch(mirror, branch)).code !== 0) return null;
  return isAncestor();
}

/** How to start this same cast from a daemon: the compiled binary, or bun with the CLI's entry when run from source. */
export function castArgv(execPath = process.execPath, script = process.argv[1]): string[] {
  if (path.basename(execPath).startsWith("bun") && script) {
    const dir = path.dirname(script);
    for (const entry of ["index.ts", "index.js"]) if (existsSync(path.join(dir, entry))) return entryArgv(execPath, path.join(dir, entry));
  }
  return [execPath];
}

type Post = (route: string, body: Record<string, unknown>) => Promise<any>;

/** The repository's ci.toml on the pool's branch in the mirror (trusted: what main says): the defaults when it has none. */
async function mirrorConfig(mirror: string, branch: string): Promise<{ config: CiConfig } | { problem: string }> {
  const r = await git(mirror, ["show", `refs/heads/${branch}:.codecast/ci.toml`]);
  try {
    const parsed = parseCiConfig(r.code === 0 ? Bun.TOML.parse(r.out) : {});
    return "config" in parsed ? parsed : { problem: `.codecast/ci.toml on ${branch} is wrong: ${parsed.problems.join("; ")}` };
  } catch (err) {
    return { problem: `.codecast/ci.toml on ${branch} does not parse: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Why this host takes no run now, or null when it may: its CI slot held (shared with Union's own-ci), or its readings
 * outside ci.toml's [host] admission. Read before any claim, so a refused host leaves the lease for another.
 */
export function hostRefusal(config: CiConfig, readings: () => HostReadings | null = () => hostReadings()): string | null {
  if (config.host.shared_ci_slot && heldSlots(ciSlotDir(config), ciSlotCount(config)) > 0) return `its CI slot (${ciSlotDir(config)}) is held by another CI run`;
  const r = readings();
  const refused = admissionRefusal(r, config.host);
  return refused ? `${refused}${r ? ` (${describeReadings(r)})` : ""}` : null;
}

/** How many wait on a lane, as the server counts them; null from a server that does not say, or when all were shown. */
export function hiddenWaiting(pending: any): string | null {
  const w = pending?.waiting;
  if (!w?.more) return null;
  const n = (k: { count: number; at_least?: boolean }) => `${k.at_least ? "at least " : ""}${k.count}`;
  return `${n(w.landing)} landing(s) and ${n(w.main)} main run(s) wait, ${pending.leases.length} shown`;
}

/** One tick: watch main, queue what landed, and claim queued shas into this host's free slots. */
export async function tickCiPool(o: { marker: PoolMarker; post: Post; log: (line: string) => void; spawnRun?: (argv: string[], logFile: string, log: (line: string) => void) => number | null; readings?: () => HostReadings | null }): Promise<void> {
  const { marker, post, log } = o;
  const mirror = marker.mirror ?? DEFAULT_HOST_LAYOUT.mirror;
  const branch = marker.branch ?? "main";
  const lanes = marker.lanes ?? [process.platform === "darwin" ? "darwin" : "linux"];
  const state = loadState();
  state.runs = state.runs.filter((r) => alive(r.pid));
  // The pool's registration: GitHub's webhooks queue for a repository only while codecast knows it has a pool.
  // With the runner's name from ci.toml (the name `cast ci record` writes its verdicts under), as this host last read
  // it, so the leases' GitHub statuses post under the same codecast/<name> context.
  // A server that refuses the name (an older one, or a name it will not take) still registers the pool without it:
  // a refused name costs only the GitHub statuses, never the pool's runs.
  const register = async () => {
    const base = { repository: marker.repo, branch, lanes, host: marker.host };
    try {
      await post("/cli/ci/lease/register-pool", { ...base, ...(state.runnerName ? { name: state.runnerName } : {}) });
    } catch (err) {
      if (!state.runnerName) throw err;
      log(`ci pool: registering ${marker.repo} with runner name ${state.runnerName} failed (${err instanceof Error ? err.message : String(err)}); registered without it, so its leases post no GitHub status`);
      await post("/cli/ci/lease/register-pool", base);
    }
    state.registeredAt = Date.now();
  };
  if (Date.now() - (state.registeredAt ?? 0) > 60 * 60_000) await register();

  // Watch main through the mirror's origin.
  const remote = await git(mirror, ["ls-remote", "origin", `refs/heads/${branch}`], 30_000);
  const head = remote.code === 0 ? remote.out.split(/\s/)[0] : "";
  if (/^[0-9a-f]{40}$/.test(head ?? "") && head !== state.lastHead) {
    const fetched = await fetchBranch(mirror, branch);
    if (fetched.code === 0) {
      // The same rule GitHub's push webhook queues by (shared/contracts/ciQueue.ts); enqueue is idempotent, so this
      // tick and the webhook never double a sha. Main rewritten under us (lastHead not an ancestor) is a forced push.
      const last = state.lastHead;
      const forced = !!last && (await git(mirror, ["merge-base", "--is-ancestor", last, head!])).code !== 0;
      // The chain and each commit's first parent in one read: "<sha> <parent> ..." per line, oldest first.
      const rows = last && !forced ? (await git(mirror, ["log", "--first-parent", "--reverse", "--format=%H %P", `${last}..${head}`])).out.split("\n").filter(Boolean).map((l) => l.split(" ")) : [];
      const parents = new Map(rows.map(([sha, parent]) => [sha!, parent || null]));
      const commits = pushQueue({
        before: last,
        after: head!,
        forced,
        chain: rows.map(([sha]) => sha!),
        ...(rows.length ? { parentOf: (sha: string) => parents.get(sha) ?? null } : {}),
      });
      for (const lane of lanes) await post("/cli/ci/lease/enqueue", { repository: marker.repo, lane, commits, event: "push" });
      log(`ci pool: ${marker.repo} main at ${head!.slice(0, 10)}, queued ${commits.length}`);
      state.lastHead = head!;
    } else log(`ci pool: fetching ${branch} into ${mirror} failed: ${fetched.err.slice(-300)}`);
  }

  try {
    const lanesFree = lanes.filter((lane) => marker.slots - state.runs.filter((r) => r.lane === lane).length > 0);
    // ci.toml and the host's readings only when a slot is free: a busy host reads nothing more.
    const read = lanesFree.length ? await mirrorConfig(mirror, branch) : null;
    const refusal = !read ? null : "problem" in read ? read.problem : hostRefusal(read.config, o.readings);
    // A runner name this host had not registered yet (its first read, or ci.toml renamed it) registers at once.
    if (read && "config" in read && read.config.name !== state.runnerName) {
      state.runnerName = read.config.name;
      await register();
    }
    // Logged when the reason changes, not every 30 seconds.
    if (refusal && refusal !== state.refusal) log(`ci pool: ${marker.host} takes no run now: ${refusal}; queued shas wait for another host`);
    else if (!refusal && state.refusal && lanesFree.length) log(`ci pool: ${marker.host} admits runs again`);
    if (lanesFree.length) state.refusal = refusal;
    if (refusal) return;
    sweepAvoid();
    // The marker's slots are the host's sandboxes; cast ci run starts only ci.toml's runs_per_host of them at once and
    // the rest wait on the host's CI slot. A lease claimed past that waits here while another host could run it, and
    // the pool controller, seeing nothing queued, wakes none: so a host claims only what it can start now.
    const slots = read && "config" in read ? Math.min(marker.slots, ciSlotCount(read.config)) : marker.slots;
    for (const lane of lanesFree) {
      let free = slots - state.runs.filter((r) => r.lane === lane).length;
      if (free <= 0) continue;
      const pending = await post("/cli/ci/lease/pending", { repository: marker.repo, lane, limit: 20 });
      // Logged when a lane's queue outgrows what one answer shows and when it fits again, not every 30 seconds.
      const more = hiddenWaiting(pending);
      const wasMore = !!state.hidden?.includes(lane);
      if (more && !wasMore) log(`ci pool: ${marker.repo} ${lane}: ${more}`);
      else if (!more && wasMore) log(`ci pool: ${marker.repo} ${lane}: everything waiting is shown again`);
      state.hidden = [...(state.hidden ?? []).filter((l) => l !== lane), ...(more ? [lane] : [])];
      // Another host is awake on the lane while it holds a live run (the pool controller wakes none for a sha an idle
      // host leaves alone). With none, a sha this host gave back would wait AVOID_MS for nobody, a landing's lease held.
      const others = (pending?.running ?? []).some((r: { host?: string | null }) => r.host && r.host !== marker.host);
      for (const lease of pending?.leases ?? []) {
        if (free <= 0) break;
        // This host gave the sha back after an infra run: another host runs the retry (this one does, past AVOID_MS).
        if (others && avoiding(String(lease.sha), lane)) continue;
        const id = `${String(lease.sha).slice(0, 12)}-${Date.now().toString(36)}`;
        const claim = await post("/cli/ci/lease/claim", { repository: marker.repo, sha: lease.sha, lane, event: lease.event ?? "push", host: marker.host, run_id: id });
        // The server refuses this host any job (it holds its share, or is benched): no other sha would do better.
        if (claim?.reason === "host_full" || claim?.reason === "host_benched") break;
        if (!claim?.claimed) continue;
        const leaseKey = { repository: marker.repo, sha: lease.sha, lane, event: lease.event ?? "push", host: marker.host, run_id: id };
        // A push lease runs only a commit on the pool's branch: anything else in the queue did not come from main, and
        // this host would run it with the repository's secrets. It ends as refused, so it stops waking the pool.
        const landed = (lease.event ?? "push") === "push" ? await onBranch(mirror, branch, String(lease.sha)) : true;
        if (landed === null) {
          // The mirror could not be brought up to date: give the sha back rather than refuse a commit main may hold. The
          // next one would go the same way here, so this is a host that cannot start a run, as below.
          await post("/cli/ci/lease/release", { ...leaseKey, unstarted: true });
          log(`ci pool: gave back ${String(lease.sha).slice(0, 10)} (${lane}): fetching ${branch} failed, so whether it is on ${branch} is unknown`);
          return;
        }
        if (!landed) {
          await post("/cli/ci/lease/finish", { ...leaseKey, conclusion: "refused" });
          log(`ci pool: refused ${String(lease.sha).slice(0, 10)} (${lane}): not on ${branch}`);
          continue;
        }
        const argv = [...castArgv(), "ci", "run", lease.sha, "--lease", id, "--attempt", String(claim.lease?.attempts ?? 1), "--os", lane, "--repository", marker.repo,
          ...(lease.event === "pull_request" ? ["--event", "pull_request", ...(lease.landing ? ["--landing", lease.landing] : []), ...(lease.fork_pr ? ["--fork-pr", String(lease.fork_pr)] : [])] : []),
          // The claim's `before`: a run that supersedes queued commits below it diffs from below them (ciLeases.claim).
          ...((claim.lease?.before ?? lease.before) ? ["--before", claim.lease?.before ?? lease.before] : []),
          // The macOS lane has no sandbox yet (no slot users or namespaces on macOS): its runs go unsandboxed.
          ...(lane === "darwin" ? ["--unsandboxed"] : [])];
        const logFile = path.join(home(), "ci", "runs", `${lease.sha}-${lane}.dispatch.log`);
        const pid = (o.spawnRun ?? spawnDetached)(argv, logFile, log);
        if (pid === null) {
          // Nothing started: the sha goes to another host, and this one, which could not start the next one either, claims
          // no more now. The server gives it none for a while (ciLeases.ts benchHost).
          await post("/cli/ci/lease/release", { ...leaseKey, unstarted: true });
          log(`ci pool: gave back ${String(lease.sha).slice(0, 10)} (${lane}): its run could not be started`);
          return;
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
