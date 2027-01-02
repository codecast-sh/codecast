/**
 * `git fetch` for everything that refreshes a checkout in the background.
 *
 * Kill git while it indexes a pack it has downloaded, and its index-pack goes on alone: it stores the pack with a
 * `pack-*.keep` beside it, which every later gc and repack then skips, no ref is written, and the next fetch downloads
 * the same objects again. So a fetch here gets a limit a real download fits in and is ended with all its children, a
 * repository runs one at a time across every process and worktree of it, and a caller that cannot wait stops waiting
 * (waitAtMost) while the download goes on. Only a fetch at work keeps that one place: one whose connection died without
 * a word is ended after a minute (FetchWatch), and the next in line goes on.
 *
 * The running fetch is recorded in the repository's git directory. Whoever fetches next waits for it, ends it when it
 * is idle or past its limit with nobody left to do so, and removes the .keep of one that died.
 *
 * Nothing here prunes, whatever the person's own fetch.prune says, and neither does run/hostRunner.ts: while `pruning`
 * is off, a branch its remote deleted keeps its bookmark here. So a
 * remote-tracking ref is no proof that the remote still has the branch: ask remoteNow.ts.
 *
 * Fetches with a limit of their own that stay out of here:
 * - run/hostRunner.ts travels to a host as the source of one function, which can import nothing.
 * - ciPoolHost.ts and ciRun/command.ts hold the CI mirror's flock, and their limit ends flock alone: git goes on and finishes.
 * - cloud/transfer.ts fetches into a repository it makes for the purpose and deletes, or on a host over ssh, as
 *   cloud/env/apply.ts does.
 * - lineMerge.ts defaultExec, the merge stations' runner, is synchronous and swapped whole by their callers. Its 120s
 *   still ends git alone.
 * - packages/convex/scripts/gated-push.ts, the backend's dev watcher, runs outside this package. Its 20s ends git alone too.
 * - workflow/templates/personal/land.sh and landed.sh are shell, and their 60s ends git alone. Little is left to
 *   download by then: round.sh fetches the same branch, with no limit, just before.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { githubRepo } from "./cloud/gitOrigin.js";
import { isGitAuthError, isSshRemote } from "./gitIdentity.js";
import { noCleanup } from "./gitNoCleanup.js";
import { execFileAsync } from "./proc.js";
import { runGitGroup } from "./gitGroup.js";
import { isPidAlive } from "./pidAlive.js";
import { killProcessTree, snapshotProcessTableAsync } from "./processTable.js";

/** Longer than a large repository takes to download. */
export const FETCH_LIMIT_MS = 20 * 60_000;
/** How long a fetch may show no sign of work before it is ended. */
const FETCH_IDLE_MS = 60_000;
/** How long a caller that acts on main waits for it: past the end of a dead fetch in front, and then its own. */
export const MAIN_WAIT_MS = 90_000;
const POLL_MS = 500;
const LOOK_MS = 5_000;
/** What git runs on a pack as it arrives: a large one is indexed, a small one unpacked. */
const RECEIVING = /\bgit\b.* (index-pack|unpack-objects) /;
/** One of git's own processes, by its command. */
const GIT = /^(\S*\/)?git[\s-]/;
/** What git runs before a download and after one, to check what the repository holds. */
const CHECKING = /\bgit\b.* rev-list /;
/** How long a record may lack its pid: the moment between claiming the repository and git starting. */
const CLAIM_MS = 10_000;

export interface FetchResult {
  ok: boolean;
  stderr: string;
  /** Ended here, at its limit or idle. */
  timedOut: boolean;
  /** A fetch that failed had begun to receive a pack, so the next one downloads it again. */
  received: boolean;
  /** Git's exit status: 1 when it was served and could not store every ref, 128 when it could not go through. */
  code?: number | null;
  /** Never started: `stop` said why. */
  stopped?: string;
}
interface FetchRecord { pid?: number; startedAt: number; limitMs: number; idleMs?: number }
export interface FetchOptions {
  env?: NodeJS.ProcessEnv;
  limitMs?: number;
  idleMs?: number;
  fresh?: boolean;
  /** `git -c` settings for this fetch alone (key=value), which go before `fetch`; the repository's config is not written. */
  config?: readonly string[];
  /** This fetch may drop the names its remote deleted, once `pruning` allows any to. */
  prune?: boolean;
  /** False for a caller with another login to try before reading without one (fetchAnonymously). */
  anonymous?: boolean;
  /** Asked until git starts, before anything is written: why this repository gets no fetch, or null. */
  stop?: () => Promise<string | null>;
}

/**
 * Whether any fetch may prune. Off until the order that nothing may be deleted on any machine ends. A caller that may
 * prune says so with `prune`, after goneNames.ts planPrune has saved the names a hold kept; that goes on meanwhile.
 */
export const pruning = { allowed: false };

/** For a fetch that must start none of git's clean-up. */
export const NO_CLEANUP: readonly string[] = noCleanup();

/** The git directory every worktree of `cwd`'s repository shares, or null outside one. */
export async function gitCommonDir(cwd: string, env?: NodeJS.ProcessEnv): Promise<string | null> {
  return (await gitLine(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], env)) || null;
}

/** A local git read's output, or "" when it failed. */
async function gitLine(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout: 30_000, ...(env ? { env } : {}) });
    return stdout.trim();
  } catch {
    return "";
  }
}

/** The last fetch asked for per repository, which the next one follows, or joins when it asks the same. */
const queued = new Map<string, { key: string; run: Promise<FetchResult>; /** It has its turn, so origin may have answered already. */ asked: boolean }>();

/**
 * `git fetch <args>` in `cwd`, after any fetch the repository already runs. Never prompts, never rejects, and never
 * holds the process open. One that asks the same as the last one waiting or running takes its answer, unless it is
 * `fresh` and that one has begun: its answer can predate a push.
 */
export async function fetchRemote(cwd: string, args: string[], opts: FetchOptions = {}): Promise<FetchResult> {
  const res = await enqueue(cwd, args, opts, true);
  return (opts.anonymous !== false && (await fetchAnonymously(cwd, args, opts, res))) || res;
}

/**
 * The same fetch over https with no login, when ssh refused `refused` and the remote is on GitHub: a public repository
 * answers anyone, so a machine whose key has no access still gets its code. It writes nothing to the repository's
 * config and gives no push. Null when there was nothing to ask, or the repository did not answer (a private one): the
 * ssh refusal then stands, which names what to fix.
 */
export async function fetchAnonymously(cwd: string, args: string[], opts: FetchOptions, refused: FetchResult): Promise<FetchResult | null> {
  if (refused.ok || refused.received || refused.stopped || !(isGitAuthError(refused.stderr) || /host key verification failed/i.test(refused.stderr))) return null;
  const remote = args.find((a) => !a.startsWith("-")) ?? "origin";
  const url = (await gitLine(cwd, ["config", "--get", `remote.${remote}.url`], opts.env)) || remote;
  const repo = isSshRemote(url) ? githubRepo(url) : undefined;
  if (!repo) return null;
  const res = await enqueue(cwd, args, {
    ...opts,
    config: [...(opts.config ?? []), `url.https://github.com/${repo}.git.insteadOf=${url}`, "credential.helper=", "http.extraHeader=", "http.https://github.com/.extraHeader="],
    env: { ...(opts.env ?? process.env), GIT_ASKPASS: "true" }, // answers every question with nothing
  }, true);
  return res.ok || res.stopped ? res : null;
}

async function enqueue(cwd: string, args: string[], opts: FetchOptions, mayAskAgain: boolean): Promise<FetchResult> {
  const dir = await gitCommonDir(cwd, opts.env);
  if (!dir) return { ok: false, stderr: `not a git repository: ${cwd}`, timedOut: false, received: false };
  // The remotes' URLs too: after a `remote set-url`, the old origin's answer is no answer.
  const urls = await gitLine(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"], opts.env);
  const key = JSON.stringify([args, opts.config ?? [], !!opts.prune, opts.env?.GIT_SSH_COMMAND, urls]);
  const prior = queued.get(dir);
  if (prior?.key === key && !(opts.fresh && prior.asked)) {
    const begun = prior.asked;
    const res = await prior.run;
    // A connection that was dead before this caller came says nothing about origin now.
    return begun && mayAskAgain && res.timedOut && !res.received ? enqueue(cwd, args, opts, false) : res;
  }
  const entry = { key, asked: false, run: undefined as unknown as Promise<FetchResult> };
  const fetch = () => fetchAlone(dir, cwd, args, opts, () => { entry.asked = true; })
    .catch((e): FetchResult => ({ ok: false, stderr: (e as Error).message, timedOut: false, received: false }));
  entry.run = prior ? prior.run.then(fetch) : fetch();
  queued.set(dir, entry);
  void entry.run.then(() => { if (queued.get(dir) === entry) queued.delete(dir); });
  return entry.run;
}

/** `run`'s result, or undefined when it takes longer than `ms`. The run itself goes on. */
export async function waitAtMost<T>(run: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([run, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

const pause = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref?.(); });

async function fetchAlone(dir: string, cwd: string, args: string[], opts: FetchOptions, onTurn: () => void): Promise<FetchResult> {
  const { limitMs = FETCH_LIMIT_MS, idleMs = FETCH_IDLE_MS } = opts;
  const file = path.join(dir, "codecast", "fetch.json");
  const claim: FetchRecord = { startedAt: Date.now(), limitMs, idleMs };
  let ahead: FetchWatch | undefined;
  for (;;) {
    const stopped = await opts.stop?.();
    if (stopped) return { ok: false, stderr: stopped, timedOut: false, received: false, stopped };
    if (claimRecord(file, claim)) break;
    const held = readRecord(file);
    if (held && !ahead?.of(held)) ahead = new FetchWatch(dir, held, (held.idleMs ?? FETCH_IDLE_MS) * 1.25); // the process that runs it goes first
    if (held && (await stillRuns(held, ahead!))) await pause(POLL_MS);
    else await settle(dir, file, held);
    claim.startedAt = Date.now();
  }
  onTurn();
  let started = claim;
  let watch: FetchWatch | undefined;
  let ended = "", done = false;
  const tend = async (w: FetchWatch, end: () => void) => {
    while (!done && !ended) {
      await pause(Math.max(0, Math.min(LOOK_MS, idleMs, claim.startedAt + limitMs - Date.now())));
      if (done) return;
      const over = Date.now() - claim.startedAt >= limitMs;
      const state = over ? await w.look() : await w.state(); // looked at before its end too, while what it runs still shows
      if (over) ended = `git fetch ended after ${Math.round(limitMs / 1000)}s`;
      else if (state === "idle") ended = `git fetch ended: ${w.received ? "its download stood still" : "origin sent nothing"} for ${Math.round(idleMs / 1000)}s`;
    }
    if (!done) end();
  };
  const { code, stderr, timedOut } = await runGitGroup(["-C", cwd, ...(opts.config ?? []).flatMap((c) => ["-c", c]), "fetch", opts.prune && pruning.allowed ? "--prune" : "--no-prune", ...args], {
    env: { ...(opts.env ?? process.env), GIT_TERMINAL_PROMPT: "0" },
    timeoutMs: limitMs + 60_000, // should `tend` fail to
    unref: true,
    onStart: (pid, end) => {
      started = { ...claim, pid };
      fs.writeFileSync(file, JSON.stringify(started));
      watch = new FetchWatch(dir, started, idleMs);
      void tend(watch, end).catch(() => {});
    },
  });
  done = true;
  // A fetch that succeeded removed its own .keep, and may have left git's background maintenance running.
  if (code === 0) {
    release(file, started);
    return { ok: true, stderr, timedOut: false, received: false, code };
  }
  const received = await settle(dir, file, started);
  return { ok: false, stderr: ended || stderr, timedOut: !!ended || timedOut, received: received || !!watch?.received, code };
}

/**
 * Whether a running fetch is at work. Once per `idleMs` it looks at the fetch's process group. One that runs none of
 * git's own programs, and left no pack since it began, waits on an origin that sends nothing, unless git itself still
 * reads or uses CPU: with thousands of refs on a cold disk it reads them for over a minute before it downloads. Any
 * other is at work while its processes use CPU, read, or its pack grows: a connection can also die half way.
 */
class FetchWatch {
  received = false;
  /** Never in the future, where a clock set back would leave a record that no wait outlasts. */
  readonly began: number;
  private since: number;
  private mark = "";
  private own = "";
  private readonly packDir: string;

  constructor(dir: string, private readonly held: FetchRecord, private readonly idleMs: number) {
    this.packDir = path.join(dir, "objects", "pack");
    this.began = this.since = Math.min(held.startedAt, Date.now());
  }

  of(held: FetchRecord): boolean {
    return held.pid === this.held.pid && held.startedAt === this.held.startedAt;
  }

  async state(): Promise<FetchState> {
    return Date.now() - this.since < this.idleMs ? "working" : this.look();
  }

  async look(): Promise<FetchState> {
    const packs = packsSince(this.packDir, this.began);
    // Windows has no process groups to read: a fetch that received there runs to its limit.
    if (process.platform === "win32") return (this.received ||= packs !== "") ? "working" : "idle";
    const group = await groupRows(this.held.pid!);
    if (!group) {
      this.since = Date.now() - this.idleMs + LOOK_MS; // no answer from ps: asked again shortly
      return "unknown";
    }
    // The pid can be another program's by now.
    if (!group.some((p) => p.pid === this.held.pid && /\bgit\b.* fetch /.test(p.command))) return "gone";
    const receiving = group.some((p) => RECEIVING.test(p.command));
    this.received ||= receiving || packs !== "";
    if (!this.received && !group.some((p) => CHECKING.test(p.command))) {
      // Two looks a moment apart tell a git that works from one that waits. The transport is left out, as in bytesRead.
      const own = JSON.stringify(group.filter((p) => GIT.test(p.command)).map((p) => [p.pid, p.cpu, p.read]));
      if (own === this.own) return "idle";
      this.own = own;
      this.since = Date.now() - this.idleMs + Math.min(LOOK_MS, this.idleMs);
      return "working";
    }
    // Where reads are not known, the pack's size tells, and another process's packs count only beside a program that takes one.
    const mark = JSON.stringify([group.map((p) => [p.pid, p.cpu, p.read]), receiving && !group.some((p) => p.read) && packs]);
    if (mark === this.mark) return "idle";
    this.mark = mark;
    this.since = Date.now();
    return "working";
  }
}
type FetchState = "working" | "idle" | "gone" | "unknown";

/** The processes of a group with the CPU time each has used and what git's own have read, or null when ps gave no answer. */
async function groupRows(group: number): Promise<Array<{ pid: number; cpu: string; read: string; command: string }> | null> {
  try {
    const { stdout } = await execFileAsync("ps", ["-axww", "-o", "pid=,pgid=,time=,command="], { encoding: "utf-8", timeout: 15_000, maxBuffer: 64 * 1024 * 1024 });
    const rows = [...String(stdout).matchAll(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/gm)];
    return rows.length ? rows.filter((m) => Number(m[2]) === group).map((m) => ({ pid: Number(m[1]), cpu: m[3], read: bytesRead(m[1], m[4]), command: m[4] })) : null;
  } catch {
    return null;
  }
}

function claimRecord(file: string, claim: FetchRecord): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, JSON.stringify(claim), { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

/** The record on disk; one caught half written reads as claimed when the file was. Null when it is gone. */
function readRecord(file: string): FetchRecord | null {
  try {
    const text = fs.readFileSync(file, "utf-8");
    const startedAt = fs.statSync(file).mtimeMs;
    try { return JSON.parse(text) as FetchRecord; } catch { return { startedAt, limitMs: FETCH_LIMIT_MS }; }
  } catch {
    return null;
  }
}

/**
 * On Linux, how much a git process has read, pipes and pages of mapped files included; "" elsewhere. ps there counts CPU in whole seconds, which
 * a slow download of a small pack (unpack-objects, which leaves no file to watch) never reaches. The transport is left
 * out: an ssh goes on reading keepalives when no data comes.
 */
function bytesRead(pid: string, command: string): string {
  if (process.platform !== "linux" || !GIT.test(command)) return "";
  try {
    const io = fs.readFileSync(`/proc/${pid}/io`, "utf-8");
    return [/^rchar: (\d+)/m, /^read_bytes: (\d+)/m].map((n) => n.exec(io)?.[1] ?? "").join("/");
  } catch {
    return ""; // it has ended
  }
}

/** Whether the recorded fetch holds the repository. One idle or past its limit is ended here: the process that would have may be gone. */
async function stillRuns(held: FetchRecord, watch: FetchWatch): Promise<boolean> {
  const age = Date.now() - watch.began;
  if (!held.pid) return age < CLAIM_MS;
  if (!isPidAlive(held.pid)) return false;
  // A grace past the limit, for the process that started it to end it first.
  const over = age > held.limitMs + 60_000;
  const state = over ? await watch.look() : await watch.state();
  if (state === "gone") return false;
  if (!over && state !== "idle") return true;
  if (state !== "unknown") await (await import("./workflow/stationProcs.js")).endStation(held.pid, 5_000);
  return false;
}

/**
 * Take a dead fetch's record away, with any .keep it left. An index-pack that outlived it would write one yet, so that
 * ends first. Returns whether the fetch had begun to receive a pack: it left an index-pack, a pack or part of one. A
 * pack small enough for unpack-objects (under 100 objects) leaves none of these, and is cheap to download again.
 */
async function settle(dir: string, file: string, held: FetchRecord | null): Promise<boolean> {
  if (!held) return false;
  const packDir = path.join(dir, "objects", "pack");
  const indexing = held.pid ? await endIndexPack(held.pid) : false;
  const received = indexing || packsSince(packDir, held.startedAt) !== "";
  removeDeadKeeps(packDir, held.startedAt);
  release(file, held);
  return received;
}

/** Give the place up, unless another process settled the same fetch and claimed it since. */
function release(file: string, held: FetchRecord): void {
  if (readRecord(file)?.startedAt === held.startedAt) fs.rmSync(file, { force: true });
}

/** The packs, and the temporary files git receives one into, written since `since`, each with its size. */
function packsSince(packDir: string, since: number): string {
  try {
    return fs.readdirSync(packDir).filter((n) => /^(pack-.*\.pack|tmp_pack_.*)$/.test(n)).flatMap((n) => {
      const at = fs.statSync(path.join(packDir, n), { throwIfNoEntry: false });
      return at && at.mtimeMs >= since - 1_000 ? [`${n}:${at.size}`] : [];
    }).sort().join(" ");
  } catch {
    return ""; // no packs yet
  }
}

/** End the index-pack a dead fetch left in its process group, and say whether there was one. Matched by its command too: an old record's group id can be another program's by now. */
async function endIndexPack(group: number): Promise<boolean> {
  if (process.platform === "win32") return false;
  try { process.kill(-group, 0); } catch { return false; }
  const rows = (await snapshotProcessTableAsync().catch(() => [])).filter((p) => p.pgid === group && / index-pack .*--keep=fetch-pack /.test(p.command));
  await killProcessTree(rows, 5_000);
  return rows.length > 0;
}

/**
 * Remove the .keep files a dead fetch left since `since`. git writes "fetch-pack <pid> on <host>" into the ones it
 * makes; one that names a live process or another host, or that says anything else, stays. Packs are never touched.
 */
export function removeDeadKeeps(packDir: string, since: number): string[] {
  let names: string[] = [];
  try { names = fs.readdirSync(packDir).filter((n) => /^pack-.*\.keep$/.test(n)); } catch { /* no packs yet */ }
  return names.filter((name) => {
    const keep = path.join(packDir, name);
    try {
      // A file's time can read a moment earlier than the clock that `since` came from.
      if (fs.statSync(keep).mtimeMs < since - 1_000) return false;
      const by = fs.readFileSync(keep, "utf-8").match(/^fetch-pack (\d+) on (\S+)\s*$/);
      if (!by || by[2] !== os.hostname() || isPidAlive(Number(by[1]))) return false;
      fs.unlinkSync(keep);
      return true;
    } catch {
      return false; // git removed it first
    }
  });
}
