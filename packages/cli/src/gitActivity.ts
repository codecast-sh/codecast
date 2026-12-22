/**
 * Local git activity, read off the reflog.
 *
 * Every git command that moves HEAD appends one line to the checkout's
 * `logs/HEAD` — commit, checkout, merge, pull, rebase, reset, cherry-pick,
 * revert — and every push appends "update by push" to the remote-tracking
 * branch's log under `logs/refs/remotes/origin/`. That file is the local
 * equivalent of a GitHub webhook: it names the old and new sha, the actor, the
 * time and the command, and it is written the moment the command finishes,
 * whoever ran it — an agent through Bash, a person in a terminal, an editor.
 *
 * The tailer remembers how far into each log it has read and hands back only
 * new lines, classified. It starts at the end of the log, so a checkout with a
 * year of history costs nothing to adopt. The daemon posts what it finds as
 * activity events (convex gitActivity.recordLocal), where a commit also
 * becomes a commits row and both link back to the session that made it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { RecursiveWatcher } from "./recursiveWatcher.js";
import { walkFiles } from "./fsWalk.js";
import { describeCommit, runGit, type GitRunner, type MirrorCommit } from "./repoMirror.js";

export interface ReflogEntry {
  old_sha: string;
  new_sha: string;
  actor_name: string;
  actor_email: string;
  /** Milliseconds since the epoch. */
  at: number;
  /** The word before the first ": " — commit, checkout, merge origin/main, pull, rebase (finish), reset … */
  action: string;
  /** Everything after it: the commit subject, "moving from a to b", "Fast-forward" … */
  message: string;
}

export type GitActivityKind =
  | "commit"
  | "amend"
  | "checkout"
  | "merge"
  | "pull"
  | "rebase"
  | "reset"
  | "cherry_pick"
  | "revert"
  | "push";

export interface GitActivityEvent {
  kind: GitActivityKind;
  old_sha: string;
  new_sha: string;
  at: number;
  actor_name: string;
  actor_email: string;
  /** The branch the event concerns: the branch pushed, merged from, or checked out onto. */
  ref?: string;
  from_ref?: string;
  to_ref?: string;
  message: string;
  /** For a commit, amend, cherry-pick or revert: the commits-table row for new_sha. */
  commit?: MirrorCommit;
}

const NULL_SHA = "0".repeat(40);

/** `<old> <new> <name> <email> <unix> <tz>\t<action>: <message>` */
export function parseReflogLine(line: string): ReflogEntry | null {
  const m = /^([0-9a-f]{40}) ([0-9a-f]{40}) (.*?) <([^>]*)> (\d+) [+-]\d{4}\t(.*)$/.exec(line);
  if (!m) return null;
  const tail = m[6];
  const colon = tail.indexOf(": ");
  return {
    old_sha: m[1],
    new_sha: m[2],
    actor_name: m[3],
    actor_email: m[4],
    at: Number(m[5]) * 1000,
    action: colon === -1 ? tail.trim() : tail.slice(0, colon).trim(),
    message: colon === -1 ? "" : tail.slice(colon + 2).trim(),
  };
}

type Classified = Omit<GitActivityEvent, "commit"> | null;

/** What a HEAD reflog line means, or null for the housekeeping lines a reader never wants (fetch, clone, rebase steps). */
export function classifyHeadEntry(entry: ReflogEntry): Classified {
  const base = { old_sha: entry.old_sha, new_sha: entry.new_sha, at: entry.at, actor_name: entry.actor_name, actor_email: entry.actor_email, message: entry.message };
  const action = entry.action;
  if (action.startsWith("commit (amend)")) return { ...base, kind: "amend" };
  if (action.startsWith("commit")) return { ...base, kind: "commit" };
  if (action === "checkout") {
    const moving = /^moving from (\S+) to (\S+)$/.exec(entry.message);
    return { ...base, kind: "checkout", from_ref: moving?.[1], to_ref: moving?.[2], ref: moving?.[2] };
  }
  if (action.startsWith("merge ")) return { ...base, kind: "merge", ref: action.slice("merge ".length).trim() };
  if (action === "pull" || action.startsWith("pull ")) return { ...base, kind: "pull" };
  if (/^rebase( -i)? \(finish\)$/.test(action) || action === "rebase finished") return { ...base, kind: "rebase" };
  if (action === "reset") return { ...base, kind: "reset", ref: /^moving to (\S+)$/.exec(entry.message)?.[1] };
  if (action === "cherry-pick") return { ...base, kind: "cherry_pick" };
  if (action === "revert") return { ...base, kind: "revert" };
  return null;
}

/** What a remote-tracking log line means: only a push counts, a fetch is not activity. */
export function classifyRemoteEntry(entry: ReflogEntry, branch: string): Classified {
  if (entry.action !== "update by push") return null;
  return { kind: "push", old_sha: entry.old_sha, new_sha: entry.new_sha, at: entry.at, actor_name: entry.actor_name, actor_email: entry.actor_email, ref: branch, message: entry.message };
}

/** Kinds whose new sha is a commit worth a row of its own. */
export function producesCommit(kind: GitActivityKind): boolean {
  return kind === "commit" || kind === "amend" || kind === "cherry_pick" || kind === "revert";
}

async function gitPath(run: GitRunner, root: string, name: string): Promise<string | null> {
  try {
    const out = (await run(root, ["rev-parse", "--path-format=absolute", "--git-path", name])).trim();
    return out ? path.resolve(root, out) : null;
  } catch {
    return null;
  }
}

/** How long a pass waits on the disk. A read still going then carries on, and the next poll hands back what it found. */
export const GIT_ACTIVITY_WAIT_MS = 20_000;

/**
 * One round of reading many checkouts' reflogs. Every linked worktree of a
 * repository shares its remote-tracking logs, a file per remote branch (1,714
 * in one clone), so a pass lists each such directory once for all of them and
 * joins a listing another pass already has under way. Every read goes through
 * fs.promises: a Mac with 46 checkouts read them all on the event loop, and
 * those reads froze its daemon for 300 s an hour (2026-12-08). The daemon's
 * maintenance awaits a pass, so a pass never waits on the disk past its
 * deadline.
 */
export class GitActivityPass {
  private readonly listings = new Map<string, Promise<Map<string, number>>>();
  private readonly until: number;

  constructor(waitMs = GIT_ACTIVITY_WAIT_MS) {
    this.until = Date.now() + waitMs;
  }

  /** Every log file under `dir`, with its size. */
  remoteLogs(dir: string): Promise<Map<string, number>> {
    let listing = this.listings.get(dir);
    if (!listing) this.listings.set(dir, (listing = listRemoteLogs(dir)));
    return listing;
  }

  /** What `work` gives, or undefined when the deadline comes first. */
  async wait<T>(work: Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), Math.max(0, this.until - Date.now())); });
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Listings under way, by directory: a watcher's poll that lands inside another pass joins its walk. */
const listingsUnderWay = new Map<string, Promise<Map<string, number>>>();

function listRemoteLogs(dir: string): Promise<Map<string, number>> {
  let listing = listingsUnderWay.get(dir);
  if (!listing) {
    const sizes = new Map<string, number>();
    listing = walkFiles(dir, {}, (f) => { sizes.set(f.path, f.stat.size); })
      .then(() => sizes)
      .finally(() => listingsUnderWay.delete(dir));
    listingsUnderWay.set(dir, listing);
  }
  return listing;
}

/**
 * One checkout's reflogs, read incrementally. `init` seats every offset at the
 * current end so only what happens from now on is reported; `poll` returns the
 * events since the last call. A log that shrank (gc rewrote it) is re-seated
 * at its new end rather than replayed.
 */
export class GitActivityTailer {
  private headLog: string | null = null;
  private remoteDir: string | null = null;
  private peers?: Set<GitActivityTailer>;

  // A remote cursor advances on read. Keep the pushes until the server
  // accepts them, including reads that finish after the polling deadline.
  private pushes = new Map<GitActivityEvent, { reader?: GitActivityTailer; shared: boolean }>();

  finishDelivery(events: GitActivityEvent[], published: boolean): void {
    for (const event of events) {
      const pending = this.pushes.get(event);
      if (pending?.reader !== this) continue;
      if (published) this.pushes.delete(event);
      else pending.reader = undefined;
    }
  }

  // The remote log belongs to the repository. Only the first live checkout
  // reads it. Hand its cursor to the next checkout when that reader leaves.
  release(owners: Map<string, Set<GitActivityTailer>>): void {
    if (!this.peers?.has(this) || !this.remoteDir) return;
    const wasReader = this.remoteReader() === this;
    this.peers.delete(this);
    if (!this.peers.size) owners.delete(this.remoteDir);
    else if (wasReader) this.handOver(this.remoteReader()!);
  }

  private handOver(next: GitActivityTailer): void {
    for (const pending of this.pushes.values()) {
      pending.reader = undefined;
      pending.shared = true;
    }
    for (const [file, size] of this.offsets) if (file !== this.headLog) next.offsets.set(file, size);
  }

  // A removed worktree leaves the shared log readable, but git no longer runs
  // in its folder, so its pushes would be filed under the wrong repository.
  // The sweep drops its tailer minutes later; the role moves on before that.
  // The checkout goes to the back of the line and still counts as a peer: its
  // folder can return under the same tailer. With every folder gone, a full round
  // ends where it began and that reader delivers.
  private async liveReader(): Promise<GitActivityTailer | undefined> {
    for (let left = this.peers?.size ?? 0; left > 0; left--) {
      const reader = this.remoteReader();
      if (!reader || !(await isMissing(reader.root))) return reader;
      if (this.remoteReader() !== reader || this.peers!.size < 2) continue;
      this.peers!.delete(reader);
      this.peers!.add(reader);
      reader.handOver(this.remoteReader()!);
    }
    return this.remoteReader();
  }

  private remoteReader(): GitActivityTailer | undefined {
    return this.peers ? this.peers.values().next().value : this;
  }

  conversationFor(event: GitActivityEvent, sessions: string[]): string | undefined {
    if (event.kind === "push" && this.peers && (this.peers.size !== 1 || this.pushes.get(event)?.shared)) return undefined;
    return sessions.length === 1 ? sessions[0] : undefined;
  }

  // A branch per watcher would rebuild the macOS FSEvents stream hundreds
  // of times. Watch the remote directory once and follow reader handoffs.
  async watch(watchers: Map<string, RecursiveWatcher>, schedule: (root: string) => void): Promise<void> {
    const { root } = this;
    for (const target of this.watchPaths()) {
      if (watchers.has(target) || (await sizeOf(target)) === null) continue;
      const head = target === this.headLog;
      const watcher = new RecursiveWatcher({
        path: head ? path.dirname(target) : target,
        filter: head ? (rel) => rel === path.basename(target) : () => true,
        maxDepth: head ? 1 : 3,
        rescanIntervalMs: 60_000,
        callback: () => {
          if (head) schedule(root);
          else void this.liveReader().then((reader) => { if (reader) schedule(reader.root); });
        },
      });
      watcher.on("error", () => {});
      watcher.start();
      watchers.set(target, watcher);
    }
  }

  private offsets = new Map<string, number>();
  /** The read under way. One at a time, so reads stay in order and never pile up behind a slow disk. */
  private reading: Promise<void> | null = null;
  /** Events a read found that no poll has handed back yet. */
  private found: GitActivityEvent[] = [];

  constructor(
    readonly root: string,
    private readonly run: GitRunner = runGit,
  ) {}

  /** The files worth watching, for a filesystem watcher; empty until init. */
  watchPaths(): string[] {
    return [this.headLog, this.remoteDir].filter((p): p is string => !!p);
  }

  /** False for a folder with no HEAD log, or when its logs could not be read before the pass's deadline (the next sweep tries again). */
  async init(pass = new GitActivityPass(), owners?: Map<string, Set<GitActivityTailer>>): Promise<boolean> {
    this.headLog = await gitPath(this.run, this.root, "logs/HEAD");
    this.remoteDir = await gitPath(this.run, this.root, "logs/refs/remotes/origin");
    if (!this.headLog) return false;
    if (owners && this.remoteDir) {
      this.peers = owners.get(this.remoteDir) ?? new Set();
      this.pushes = this.remoteReader()?.pushes ?? this.pushes;
      this.peers.add(this);
      owners.set(this.remoteDir, this.peers);
    }
    const seated = await pass.wait(this.eachLog(pass, (file, size) => void this.offsets.set(file, size)).then(() => true));
    if (!seated && owners) this.release(owners);
    return seated === true;
  }

  /**
   * This checkout's HEAD log, then the remote logs it shares with its
   * repository's other worktrees, each with its size. A visit that has
   * nothing to wait for returns nothing, so the thousands of logs that did
   * not change cost one lookup each and no turn of the event loop.
   */
  private async eachLog(pass: GitActivityPass, visit: (file: string, size: number) => Promise<void> | undefined): Promise<void> {
    const head = await sizeOf(this.headLog!);
    if (head !== null) await visit(this.headLog!, head);
    if (!this.remoteDir || this.remoteReader() !== this) return;
    for (const [file, size] of await pass.remoteLogs(this.remoteDir)) {
      if (this.remoteReader() !== this) break;
      const reading = visit(file, size);
      if (reading) await reading;
    }
  }

  /** The events since the last call. It waits for the read only until the pass's deadline; what the read finds after that comes back from the next poll. */
  async poll(pass = new GitActivityPass()): Promise<GitActivityEvent[]> {
    if (!this.headLog) return [];
    // Asked alongside the read: asked after a read that used up the deadline, it
    // would never be answered in time and would hold the pushes back every poll.
    const gone = isMissing(this.root);
    this.reading ??= this.eachLog(pass, (file, size) => this.take(file, size)).finally(() => { this.reading = null; });
    await pass.wait(this.reading);
    const events = this.found.splice(0);
    const unclaimed = this.peers && this.remoteReader() === this && [...this.pushes.values()].some((pending) => !pending.reader);
    // A folder that has not answered by the deadline is taken to be there.
    const mayDeliver = unclaimed && ((await pass.wait(gone)) ? (await pass.wait(this.liveReader())) === this : this.remoteReader() === this);
    if (mayDeliver) {
      for (const [event, pending] of this.pushes) {
        if (pending.reader) continue;
        pending.reader = this;
        events.push(event);
      }
    }
    return events;
  }

  /** Moves one log's offset to its end, and reads the lines it passed, if any. */
  private take(file: string, size: number): Promise<void> | undefined {
    const seen = this.offsets.get(file);
    // A file this tailer has never seen (a remote branch pushed for the first
    // time) starts at zero: its whole content is new. A file that shrank was
    // rewritten by gc; nothing in it is news.
    const from = seen === undefined ? 0 : size < seen ? size : seen;
    this.offsets.set(file, size);
    return size > from ? this.report(file, from, size) : undefined;
  }

  /** The events in the bytes of one log between two offsets. */
  private async report(file: string, from: number, size: number): Promise<void> {
    const handle = await fs.promises.open(file, "r");
    let lines: string[];
    try {
      const buf = Buffer.alloc(size - from);
      await handle.read(buf, 0, buf.length, from);
      lines = buf.toString("utf-8").split("\n").filter(Boolean);
    } finally {
      await handle.close();
    }
    const isHead = file === this.headLog;
    const branch = isHead ? "" : path.relative(this.remoteDir!, file).split(path.sep).join("/");
    for (const line of lines) {
      const entry = parseReflogLine(line);
      if (!entry || entry.new_sha === NULL_SHA) continue;
      const classified = isHead ? classifyHeadEntry(entry) : classifyRemoteEntry(entry, branch);
      if (!classified) continue;
      if (classified.kind === "push" && this.peers) {
        this.pushes.set(classified, { shared: this.peers.size !== 1 || this.remoteReader() !== this });
        continue;
      }
      const commit = producesCommit(classified.kind) ? (await describeCommit(this.run, this.root, classified.new_sha)) ?? undefined : undefined;
      this.found.push({ ...classified, ...(commit ? { commit } : {}) });
    }
  }
}

async function sizeOf(file: string): Promise<number | null> {
  try {
    return (await fs.promises.stat(file)).size;
  } catch {
    return null;
  }
}

/** True only when nothing is at `target`; a stat that failed for another reason says nothing about it. */
async function isMissing(target: string): Promise<boolean> {
  return fs.promises.stat(target).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
}
