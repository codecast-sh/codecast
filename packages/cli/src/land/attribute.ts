/**
 * Which session wrote each uncommitted file in a shared checkout.
 *
 * Every agent transcript the daemon syncs is in the sync ledger
 * (syncLedger.ts: transcript path -> conversation), and a workflow's or
 * subagent's transcript sits under its parent's directory
 * (`<project>/<parent session>/subagents/...`), so it counts as the parent's.
 * A file belongs to the session whose write of it came last. Writes are read
 * from three kinds of tool call:
 *
 *   Edit, Write, MultiEdit, NotebookEdit  the path the call names
 *   a shell command                       the paths it writes (shellWrites.ts):
 *                                         a redirect's target, sed -i, mv/cp
 *                                         destinations, rm, open(p, "w") in a
 *                                         python heredoc; never one it only
 *                                         reads or runs
 *   a Codex patch                         its *** Update/Add/Delete headers
 *
 * A `cast` command that writes files itself (`cast flow edit`) names none of
 * them in its call, so it records what it wrote in the session write ledger
 * (writeLedger.ts), read here beside the transcripts.
 *
 * A shell command is read for what it says it writes, not what it did; the
 * latest write decides. A script (a codemod, a generator, a formatter run as
 * `bun scripts/x.ts`) names nothing it writes, so what it wrote is read from
 * its output (`wrote <path>`), or, for a changed file no call names that was
 * last modified while it ran, from the script itself (scriptRuns.ts). That a
 * file was saved during a session's command is never enough in a shared
 * checkout: the file comes back unattributed, and `unproven` names the
 * sessions a program of whose was running, for the caller to say. It is enough in
 * two cases: a linked worktree only one session has worked in, and a path the
 * caller vouches for as the session's (`cast flow run --only <path>`).
 *
 * Transcripts only grow, so each one is read once: the scan keeps the offset
 * and the writes found so far (cache/land-attribution/, a file per checkout)
 * and reads only what was appended since.
 *
 * The work is one generator (attributionSteps) that pauses after every small
 * piece of it. A command drains it in one call (attributeEdits); the daemon
 * runs the same steps and gives its event loop back between them
 * (attributeYielding), so both reach the same answer.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { defaultConfigDir } from "../config/configDir.js";
import { antigravitySessionIdFromPath } from "../antigravityPaths.js";
import { extractAntigravityNormalizedCalls } from "../antigravityTranscript.js";
import { claudeProjectDirName } from "../projectPathResolver.js";
import { getAllSyncRecords } from "../syncLedger.js";
import { readLocalConversationMap } from "../localConversationMap.js";
import { programRuns, shellWritePaths, type ProgramRun } from "./shellWrites.js";
import { couldWrite, LOCKFILES, runWrote, saidWritten } from "./scriptRuns.js";
import { readSessionWrites } from "./writeLedger.js";

export interface SessionEdits {
  sessionId: string;
  conversationId: string | null;
  client: string;
  transcript: string;
  /** Repo-relative path -> time of this session's last write of it. */
  edits: Map<string, number>;
  /** The session's last words, when its transcript ends with assistant text. */
  lastText: string | null;
  /** The newest mtime among its transcripts. */
  lastActivity: number;
  /** The hook status on disk (working, idle, ...); "stale" when a mid-turn status went quiet. */
  status: string | null;
}

export interface Attribution {
  /** Repo-relative path -> the session that wrote it last. */
  owners: Map<string, SessionEdits>;
  sessions: SessionEdits[];
  /** A changed file nobody is credited with -> the sessions (conversation, else session id) a program of whose, one not known to only read, was running when it was saved. */
  unproven: Map<string, string[]>;
  scanned: number;
  tookMs: number;
  /** The budget ran out before every transcript was read: owners may name an earlier writer than the last. What was read is kept. */
  partial?: true;
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
export const SHELL_TOOLS = new Set(["Bash", "shell", "exec_command", "local_shell", "container.exec"]);
const MID_TURN = new Set(["working", "thinking", "compacting", "permission_blocked"]);
/** A mid-turn hook status this old says nothing about now. */
const STATUS_TRUST_MS = 15 * 60_000;
const TAIL_BYTES = 256 * 1024;
/**
 * Bumped whenever what a transcript line is read as changes (4: shellWrites;
 * 5: command spans; 6: scriptRuns; 7: Antigravity PLANNER_RESPONSE tool_calls).
 */
export const CACHE_VERSION = 7;
/** Pinned hash of the attribution rules (attributeCacheRules.test.ts). */
export const CACHE_RULES_HASH = "b6717c23cfe010d8";

export function isMidTurn(s: Pick<SessionEdits, "status">): boolean {
  return !!s.status && MID_TURN.has(s.status);
}

function relDirect(root: string, p: string): string | null {
  const rel = path.relative(root, p);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

const realDirs = new Map<string, string>();
/** A path with its directory's symlinks resolved (/tmp/x is /private/tmp/x on macOS), when the directory exists. */
function realOf(p: string): string {
  const dir = path.dirname(p);
  let real = realDirs.get(dir);
  if (real === undefined) {
    try { real = fs.realpathSync(dir); } catch { real = dir; }
    realDirs.set(dir, real);
  }
  return path.join(real, path.basename(p));
}

/** Where other volumes and on-demand mounts live: resolving a path there can wait on a disk or the automounter for minutes. */
const MOUNT_ROOTS = ["/Volumes", "/home", "/net", "/Network", "/mnt", "/media", "/run/media"];
/** macOS's own symlinked roots: /tmp/x is /private/tmp/x. */
const PRIVATE_LINKS: ReadonlyArray<[string, string]> = [["/tmp", "/private/tmp"], ["/var", "/private/var"], ["/etc", "/private/etc"]];

/** The volume a path sits on under a mount root (`/Volumes/Archive`, `/home/ubuntu`), or null for the system's own disk. */
function volumeOf(p: string): string | null {
  for (const m of MOUNT_ROOTS) {
    if (p !== m && !p.startsWith(`${m}/`)) continue;
    const next = p.slice(m.length + 1).split("/")[0];
    return next ? `${m}/${next}` : m;
  }
  return null;
}

const under = (p: string, base: string) => p === base || p.startsWith(`${base}/`);
const rootNames = new Map<string, { real: string; bases: string[]; volumes: Array<string | null> }>();
/** The names a checkout goes by without a symlink anyone made: as given, its real path, and through /tmp and /var's links. */
function namesOf(root: string): { real: string; bases: string[]; volumes: Array<string | null> } {
  let n = rootNames.get(root);
  if (!n) {
    const real = realOf(path.join(root, "x")).slice(0, -2);
    const bases = new Set([root, real]);
    for (const b of [root, real]) for (const [link, target] of PRIVATE_LINKS) {
      if (under(b, target)) bases.add(link + b.slice(target.length));
      if (under(b, link)) bases.add(target + b.slice(link.length));
    }
    n = { real, bases: [...bases], volumes: [...new Set([volumeOf(root), volumeOf(real)])] };
    rootNames.set(root, n);
  }
  return n;
}

const aliases = new Map<string, string | null>();
/**
 * The prefix of `cwd` that is the checkout under a name someone linked (`~/work/app` to `/Volumes/Dev/app`), or
 * null. Only the prefix ending in a segment named like the checkout is ever resolved, and only on the checkout's
 * own volume: a session's cwd elsewhere is never looked at on disk.
 */
function aliasIn(root: string, cwd: string): string | null {
  const n = namesOf(root);
  const name = path.basename(n.real);
  const parts = cwd.split("/");
  const at = parts.lastIndexOf(name);
  if (at <= 0) return null;
  const candidate = parts.slice(0, at + 1).join("/");
  if (n.bases.some((b) => under(candidate, b)) || !n.volumes.includes(volumeOf(candidate))) return null;
  const key = `${root}\0${candidate}`;
  if (!aliases.has(key)) {
    let real: string | null = null;
    try { real = fs.realpathSync(candidate); } catch {}
    aliases.set(key, real === n.real ? candidate : null);
  }
  return aliases.get(key)!;
}

/**
 * Whether `p` can name something inside `root`, from the path's text: under one of the checkout's own names, or
 * under the name the session's cwd reaches it by (aliasIn). Nothing else is touched on disk: commands name paths
 * on other volumes, network mounts, remote hosts and cloud-backed folders (`cd /Volumes/Archive`, `/home/ubuntu`
 * on macOS, which mounts on demand, a Photos library), and resolving one once held attribution for minutes.
 */
function nearRoot(root: string, p: string, cwd?: string): boolean {
  if (namesOf(root).bases.some((b) => under(p, b))) return true;
  const alias = cwd ? aliasIn(root, cwd) : null;
  return !!alias && under(p, alias);
}

/** The repo-relative path of `p`, as written or through the symlinks either side names (git reports a checkout by its real path; a transcript records the path the agent typed). */
export function relIn(root: string, p: string, cwd?: string): string | null {
  const direct = relDirect(root, p);
  if (direct !== null || !nearRoot(root, p, cwd)) return direct;
  return relDirect(namesOf(root).real, realOf(p));
}

// ── shell commands ───────────────────────────────────────────────────────────

const checkouts = new Map<string, string | null>();
/** The checkout a directory is in: its nearest ancestor holding a .git (a nested worktree's own, not the one around it). */
function checkoutOf(dir: string): string | null {
  const start = realOf(path.join(dir, "."));
  if (checkouts.has(start)) return checkouts.get(start)!;
  let found: string | null = null;
  for (let d = start; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, ".git"))) { found = d; break; }
    if (path.dirname(d) === d) break;
  }
  checkouts.set(start, found);
  return found;
}

/** A path's stats, or undefined when nothing is there (missing, or under a file: `package.json/bun.lock`). */
function statOf(p: string): fs.Stats | undefined {
  try { return fs.statSync(p); } catch { return undefined; }
}

/**
 * Repo-relative paths a shell command writes (shellWrites.ts names only writes: a path it reads or runs is never
 * one), each read from the directory the command stood in when it named it, and only when that can be this
 * checkout (nearRoot). A path that does not exist (a file it deleted, or will create) still counts; a directory
 * does not.
 */
export function shellWrites(command: string, cwd: string, root: string): string[] {
  const found = new Set<string>();
  const here = realOf(path.join(root, "."));
  for (const w of shellWritePaths(command, cwd)) {
    let abs = path.isAbsolute(w.path) ? path.normalize(w.path) : path.resolve(w.dir, w.path);
    if (!nearRoot(root, abs, cwd)) continue;
    // A root-relative path written from a directory inside the checkout (the session's cwd is often a package):
    // the checkout's own file when only that one is there.
    if (!path.isAbsolute(w.path) && !statOf(abs) && nearRoot(root, w.dir, cwd) && checkoutOf(w.dir) === here) {
      const fromRoot = path.resolve(root, w.path);
      if (statOf(fromRoot)) abs = fromRoot;
    }
    // A path inside a worktree nested under the checkout (.conductor/<name>) is that worktree's file.
    if (checkoutOf(path.dirname(abs)) !== here) continue;
    const rel = relIn(root, abs, cwd);
    if (!rel || statOf(abs)?.isDirectory() || underAFile(abs)) continue;
    found.add(rel);
  }
  return [...found];
}

/** Whether a path that is not there runs through a file (`README.md/bun.lock`): it names nothing anyone could write. */
function underAFile(p: string): boolean {
  if (statOf(p)) return false;
  for (let d = path.dirname(p); d !== path.dirname(d); d = path.dirname(d)) {
    const st = statOf(d);
    if (st) return !st.isDirectory();
  }
  return false;
}

const PATCH_HEADER = /\*\*\* (?:Update|Add|Delete) File: ([^\n\\]+)|\*\*\* Move to: ([^\n\\]+)/g;

interface ScanState {
  offset: number;
  cwd: string | null;
  /** Repo-relative path -> last write time, for every path inside the root. */
  writes: Record<string, number>;
  /** When each shell command run from inside the root started and ended, as flat [start, end, start, end, ...] (ms). */
  spans?: number[];
  /** Shell commands started from inside the root whose result has not been read yet: tool call id -> start (ms). */
  open?: Record<string, OpenCommand>;
  /** The programs those commands ran that can write files (programRuns), each over its command's span. */
  runs?: ScriptRun[];
}
type OpenCommand = { at: number; programs?: ProgramRun[] };
type ScriptRun = { from: number; to: number; programs: ProgramRun[] };

/** How far a file's mtime may sit outside a command's span and still be its write: transcript stamps are not the process's. */
const SPAN_SLACK_BEFORE_MS = 1_000;
const SPAN_SLACK_AFTER_MS = 2_000;
/** A span older than this is not kept: the cache holds every span of every transcript it reads. */
const SPAN_KEEP_MS = 14 * 86_400_000;
/** A command that ran longer than this (a typecheck, a test suite) says nothing: a person's save during it is not its write. */
const SPAN_LONGEST_MS = 10 * 60_000;
/**
 * A git command that moves the working tree rewrites every file it touches, other sessions' uncommitted ones included
 * (an autostash, a stash pop, a rebase): its span credits nothing.
 */
const MOVES_TREE = /\bgit\s+(?:-C\s+\S+\s+|-c\s+\S+\s+)*(?:pull|rebase|stash|merge|reset|switch|checkout|cherry-pick|revert|am|worktree)\b/;

/** Whether `cwd` stands in this checkout itself (not in a worktree nested under it), so a command run there can write it. */
function standsIn(root: string, cwd: string): boolean {
  if (!nearRoot(root, cwd, cwd)) return false;
  return checkoutOf(cwd) === realOf(path.join(root, "."));
}

/** Whether `at` falls inside one of the spans (the header). */
export function inSpans(spans: readonly number[] | undefined, at: number): boolean {
  if (!spans) return false;
  for (let i = 0; i + 1 < spans.length; i += 2) {
    if (at >= spans[i] - SPAN_SLACK_BEFORE_MS && at <= spans[i + 1] + SPAN_SLACK_AFTER_MS) return true;
  }
  return false;
}

/** What a tool result line says command `id` printed. */
function outputOf(obj: any, id: string): string {
  const block = Array.isArray(obj?.message?.content) ? obj.message.content.find((b: any) => b?.tool_use_id === id) : null;
  const out = block ? block.content : obj?.payload?.output;
  return typeof out === "string" ? out : Array.isArray(out) ? out.map((b: any) => (typeof b?.text === "string" ? b.text : "")).join("\n") : "";
}

/** Parse the complete lines in `chunk`, updating `state`. */
export function scanChunk(chunk: string, root: string, state: ScanState): void {
  const note = (rel: string | null, at: number) => {
    if (rel && (state.writes[rel] ?? 0) <= at) state.writes[rel] = at;
  };
  // A shell command from inside the root opens a span; its result closes it (the header).
  const opened = (id: unknown, command: string, cwd: string, at: number) => {
    if (typeof id !== "string" || !at || MOVES_TREE.test(command)) return;
    const programs = programRuns(command, cwd).filter((r) => standsIn(root, r.dir));
    if (programs.length || standsIn(root, cwd)) (state.open ??= {})[id] = { at, ...(programs.length ? { programs } : {}) };
  };
  const closed = (id: string, at: number, output: string) => {
    const cmd = state.open?.[id];
    if (cmd === undefined) return;
    delete state.open![id];
    if (cmd.programs) for (const said of saidWritten(output)) {
      const abs = cmd.programs.filter((r) => r.kind !== "test").map((r) => path.resolve(r.dir, said)).find((p) => nearRoot(root, p) && checkoutOf(path.dirname(p)) === namesOf(root).real && statOf(p)?.isFile());
      if (abs) note(relIn(root, abs), at);
    }
    if (at < cmd.at || at - cmd.at > SPAN_LONGEST_MS) return;
    (state.spans ??= []).push(cmd.at, at);
    if (cmd.programs) (state.runs ??= []).push({ from: cmd.at, to: at, programs: cmd.programs });
  };
  for (const line of chunk.split("\n")) {
    if (!line) continue;
    // A result closing an open command span: its id is read without parsing, and only a match is parsed.
    if (state.open && (line.includes("\"tool_result\"") || line.includes("_call_output"))) {
      const ids = [...line.matchAll(/"(?:tool_use_id|call_id)":"([^"]+)"/g)].map((m) => m[1]).filter((id) => state.open![id] !== undefined);
      if (ids.length) {
        try { const obj = JSON.parse(line); for (const id of ids) closed(id, Date.parse(obj?.timestamp) || 0, outputOf(obj, id)); } catch {}
      }
    }
    // Cheap gates before JSON.parse: most lines are messages, reads and results.
    const hasCall = line.includes("\"tool_use\"") || line.includes("function_call") || line.includes("custom_tool_call") || line.includes("\"tool_calls\"");
    const hasPatch = line.includes("*** ");
    if (!state.cwd && line.includes("\"cwd\"")) {
      const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line);
      if (m) state.cwd = JSON.parse(`"${m[1]}"`);
    }
    if (!hasCall && !hasPatch) continue;
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    const at = Date.parse(obj?.timestamp ?? obj?.created_at) || 0;
    const cwd = (typeof obj?.cwd === "string" && obj.cwd) || state.cwd || root;

    // Claude: tool_use blocks in an assistant message.
    for (const block of Array.isArray(obj?.message?.content) ? obj.message.content : []) {
      if (block?.type !== "tool_use") continue;
      const input = block.input ?? {};
      if (EDIT_TOOLS.has(block.name)) {
        const p = input.file_path ?? input.notebook_path;
        if (typeof p === "string") note(relIn(root, path.resolve(cwd, p), cwd), at);
      } else if (SHELL_TOOLS.has(block.name) && typeof input.command === "string") {
        for (const rel of shellWrites(input.command, cwd, root)) note(rel, at);
        // A command left running in the background ends long after its result: its span says nothing.
        if (!input.run_in_background) opened(block.id, input.command, cwd, at);
      }
    }

    // Antigravity: PLANNER_RESPONSE tool_calls.
    for (const norm of extractAntigravityNormalizedCalls(obj)) {
      if (EDIT_TOOLS.has(norm.name) && typeof norm.input.file_path === "string") note(relIn(root, path.resolve(cwd, norm.input.file_path), cwd), at);
      else if (SHELL_TOOLS.has(norm.name) && typeof norm.input.command === "string") for (const rel of shellWrites(norm.input.command, cwd, root)) note(rel, at);
    }

    // Codex: function calls carrying a shell command or a patch.
    const payload = obj?.payload;
    if (payload && (payload.type === "function_call" || payload.type === "custom_tool_call")) {
      let args: any = payload.arguments ?? payload.input;
      if (typeof args === "string") { try { args = JSON.parse(args); } catch {} }
      const command = Array.isArray(args?.command) ? args.command.join(" ") : typeof args?.command === "string" ? args.command : typeof args?.cmd === "string" ? args.cmd : null;
      const workdir = typeof args?.workdir === "string" ? path.resolve(cwd, args.workdir) : cwd;
      if (command) {
        for (const rel of shellWrites(command, workdir, root)) note(rel, at);
        opened(payload.call_id, command, workdir, at);
      }
      const patchText = typeof args === "string" ? args : command ?? (typeof args?.input === "string" ? args.input : null);
      if (patchText?.includes("*** ")) {
        for (const m of patchText.matchAll(PATCH_HEADER)) note(relIn(root, path.resolve(workdir, (m[1] ?? m[2]).trim()), workdir), at);
      }
    }
  }
}

interface CacheEntry extends ScanState { size: number }
type RootCache = Record<string, CacheEntry>;
/** One piece of work done: a caller on a shared loop may give it back here. */
type Steps<T> = Generator<void, T>;

/** The most text read, parsed or written between two pauses, unless one line is longer: a long session's transcript runs to hundreds of MB. */
export const BLOCK_BYTES = 256 * 1024;
/** How much of a transcript is read between two looks at the budget. */
const BUDGET_BYTES = 2 * 1024 * 1024;
/** How long the steps hold a shared loop before giving it back (attributeYielding). */
export const LOOP_SLICE_MS = 25;
/** Files looked at (a stat, a directory listing) between two pauses. */
export const FILES_PER_STEP = 32;
/** A checkout's cache nothing has written for this long is of one no longer worked in. */
const CACHE_KEEP_MS = 30 * 86_400_000;

/** The whole lines of `fd` between two offsets, in blocks of about BLOCK_BYTES; a longer line comes alone. A last line without its newline is left. */
function* lineBlocks(fd: number, from: number, to: number): Generator<{ text: string; end: number }> {
  let want = BLOCK_BYTES;
  while (from < to) {
    const buf = Buffer.allocUnsafe(Math.min(to - from, want));
    const got = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, from));
    const cut = want > BLOCK_BYTES ? got.indexOf(0x0a) : got.lastIndexOf(0x0a);
    if (cut < 0) {
      if (got.length < buf.length || buf.length === to - from) return;
      want *= 2;
      continue;
    }
    from += cut + 1;
    want = BLOCK_BYTES;
    yield { text: got.toString("utf-8", 0, cut), end: from };
  }
}

const cacheDir = () => path.join(defaultConfigDir(), "cache", "land-attribution");
const cacheFile = (root: string) => path.join(cacheDir(), `${createHash("sha256").update(root).digest("hex").slice(0, 24)}.jsonl`);
/** Where every checkout's cache sat in one JSON document until Dec 2026: parsed and rewritten whole for each of them. */
const oldCacheFile = () => path.join(defaultConfigDir(), "cache", "land-attribution.json");

/** A checkout's cache: a line naming the version and the checkout, then one [transcript, entry] a line. */
function* loadCache(root: string): Steps<RootCache> {
  if (!fs.existsSync(cacheFile(root))) yield* splitOldCache();
  const entries: RootCache = {};
  let fd: number;
  try { fd = fs.openSync(cacheFile(root), "r"); } catch { return entries; }
  try {
    let head = true;
    for (const { text } of lineBlocks(fd, 0, fs.fstatSync(fd).size)) {
      for (const line of text.split("\n")) {
        const data = JSON.parse(line);
        if (head) {
          if (data?.version !== CACHE_VERSION || data.root !== root) return {};
          head = false;
        } else entries[data[0]] = data[1];
      }
      yield;
    }
    return entries;
  } catch {
    return {};
  } finally {
    fs.closeSync(fd);
  }
}

/** Written beside and renamed over, under a name of its own: a command and the daemon may save the same checkout at once. */
function* saveCache(root: string, entries: RootCache): Steps<void> {
  const file = cacheFile(root);
  const isNew = !fs.existsSync(file);
  fs.mkdirSync(cacheDir(), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, "wx");
  let renamed = false;
  try {
    let block = `${JSON.stringify({ version: CACHE_VERSION, root })}\n`;
    for (const entry of Object.entries(entries)) {
      block += `${JSON.stringify(entry)}\n`;
      if (block.length < BLOCK_BYTES) continue;
      fs.writeFileSync(fd, block);
      block = "";
      yield;
    }
    fs.writeFileSync(fd, block);
    fs.renameSync(tmp, file);
    renamed = true;
  } finally {
    fs.closeSync(fd);
    if (!renamed) fs.rmSync(tmp, { force: true });
  }
  if (isNew) yield* dropStaleCaches();
}

/** Remove the caches of checkouts no longer worked in, and any temp file a kill stranded. */
function* dropStaleCaches(): Steps<void> {
  let looked = 0;
  for (const name of fs.readdirSync(cacheDir())) {
    const file = path.join(cacheDir(), name);
    const st = statOf(file);
    if (st && Date.now() - st.mtimeMs > (name.endsWith(".tmp") ? 86_400_000 : CACHE_KEEP_MS)) fs.rmSync(file, { force: true });
    if (++looked % FILES_PER_STEP === 0) yield;
  }
}

/** Carry the single-document cache over to a file per checkout, once: reading two weeks of transcripts afresh costs minutes. */
function* splitOldCache(): Steps<void> {
  let old: { version?: number; roots?: Record<string, RootCache> };
  try { old = JSON.parse(fs.readFileSync(oldCacheFile(), "utf-8")); } catch { return; }
  yield;
  try {
    if (old?.version === CACHE_VERSION) for (const [root, entries] of Object.entries(old.roots ?? {})) {
      if (fs.existsSync(root) && !fs.existsSync(cacheFile(root))) yield* saveCache(root, entries);
    }
    fs.rmSync(oldCacheFile(), { force: true });
  } catch {}
}

/**
 * Read what `file` appended since the cached offset, a block at a time, until it is read or `stop` says so; a file
 * left part read keeps `size` at what it has read, so the next call goes on from its offset.
 */
function* scanIncremental(file: string, size: number, root: string, prior: CacheEntry | undefined, stop: () => boolean, clock: () => number): Steps<CacheEntry> {
  const state: CacheEntry = prior && prior.size <= size && prior.offset <= size
    ? { ...prior, writes: { ...prior.writes }, ...(prior.spans ? { spans: [...prior.spans] } : {}), ...(prior.open ? { open: { ...prior.open } } : {}), ...(prior.runs ? { runs: [...prior.runs] } : {}) }
    : { offset: 0, size: 0, cwd: null, writes: {} };
  if (state.offset >= size) return { ...state, size };
  const fd = fs.openSync(file, "r");
  try {
    let cut = false;
    let looked = state.offset;
    for (const { text, end } of lineBlocks(fd, state.offset, size)) {
      scanChunk(text, root, state);
      state.offset = end;
      yield;
      if (end - looked < BUDGET_BYTES) continue;
      looked = end;
      if (end < size && stop()) { cut = true; break; }
    }
    // Spans older than SPAN_KEEP_MS go: no dirty file still waiting on one is worth the cache's size.
    if (state.spans?.length) {
      const keepFrom = clock() - SPAN_KEEP_MS;
      const kept: number[] = [];
      for (let i = 0; i + 1 < state.spans.length; i += 2) if (state.spans[i + 1] >= keepFrom) kept.push(state.spans[i], state.spans[i + 1]);
      state.spans = kept;
      if (state.runs) state.runs = state.runs.filter((r) => r.to >= keepFrom);
    }
    // A command whose result never came (an interrupted turn) is forgotten once its span could no longer be kept.
    if (state.open) for (const [id, start] of Object.entries(state.open)) if (start.at < clock() - SPAN_KEEP_MS) delete state.open[id];
    // Read to the last whole line: the entry stands for the file at `size`, or, cut short, at the offset reached.
    return { ...state, size: cut ? state.offset : size };
  } finally {
    fs.closeSync(fd);
  }
}

function readStatus(sessionId: string, now: number): string | null {
  try {
    const file = path.join(defaultConfigDir(), "agent-status", `${sessionId}.json`);
    const st = fs.statSync(file);
    const data = JSON.parse(fs.readFileSync(file, "utf-8"));
    const ts = typeof data.ts === "number" ? (data.ts < 1e12 ? data.ts * 1000 : data.ts) : st.mtimeMs;
    if (MID_TURN.has(data.status) && now - Math.max(ts, st.mtimeMs) > STATUS_TRUST_MS) return "stale";
    return typeof data.status === "string" ? data.status : null;
  } catch {
    return null;
  }
}

/** The last assistant text in a Claude or Codex transcript's tail. */
function lastAssistantText(file: string, size: number): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    for (const line of buf.toString("utf-8").split("\n").reverse()) {
      if (!line.includes("assistant") && !line.includes("agent_message") && !line.includes("PLANNER_RESPONSE")) continue;
      let obj: any;
      try { obj = JSON.parse(line); } catch { continue; }
      const blocks = obj?.message?.role === "assistant" ? obj.message.content : null;
      if (Array.isArray(blocks)) {
        const text = blocks.filter((b: any) => b?.type === "text" && b.text?.trim()).map((b: any) => b.text).join("\n").trim();
        if (text) return text;
      }
      const codex = obj?.payload?.type === "agent_message" ? obj.payload.message : obj?.type === "PLANNER_RESPONSE" ? obj.content : null;
      if (typeof codex === "string" && codex.trim()) return codex.trim();
    }
  } catch {} finally {
    if (fd !== null) fs.closeSync(fd);
  }
  return null;
}

/** Subagent and workflow transcripts under this repo's Claude project dirs, keyed to their parent session. */
function* subagentTranscripts(root: string, since: number): Steps<Array<{ file: string; parent: string }>> {
  const projects = path.join(process.env.HOME ?? "", ".claude", "projects");
  const prefix = claudeProjectDirName(root);
  const out: Array<{ file: string; parent: string }> = [];
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(projects).filter((d) => d === prefix || d.startsWith(`${prefix}-`)); } catch { return out; }
  let looked = 0;
  for (const d of dirs) {
    if (++looked % FILES_PER_STEP === 0) yield;
    let parents: fs.Dirent[] = [];
    try { parents = fs.readdirSync(path.join(projects, d), { withFileTypes: true }); } catch { continue; }
    for (const p of parents) {
      if (!p.isDirectory()) continue;
      if (++looked % FILES_PER_STEP === 0) yield;
      const sub = path.join(projects, d, p.name, "subagents");
      let st: fs.Stats;
      try { st = fs.statSync(sub); } catch { continue; }
      if (st.mtimeMs < since - 86_400_000) continue;
      const walk = function* (dir: string): Steps<void> {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const f = path.join(dir, e.name);
          if (e.isDirectory()) { yield; yield* walk(f); }
          else if (e.name.endsWith(".jsonl")) out.push({ file: f, parent: p.name });
        }
      };
      try { yield* walk(sub); } catch {}
    }
  }
  return out;
}

/** Paths the caller says are one session's own: a save during any of its commands is then enough, unless a call of someone's names the file. */
export type Vouched = { by: (s: Pick<SessionEdits, "sessionId" | "conversationId">) => boolean; paths: readonly string[] };

export type AttributeOptions = { since: number; now?: number; ledger?: string; budgetMs?: number; clock?: () => number; vouched?: Vouched };

/**
 * Attribute `paths` (repo-relative) to the sessions that wrote them. Only
 * transcripts written since `since` are read: a write older than the oldest
 * dirty file cannot be the one that left it dirty.
 */
export function attributeEdits(root: string, paths: Iterable<string>, opts: AttributeOptions): Attribution {
  const steps = attributionSteps(root, paths, opts);
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

/**
 * Give the loop back. A timer, never setImmediate: bun runs an immediate after one turn of I/O, so a message delivery
 * made of many awaits moved one await a slice (40 turns against 1,310 over the same second of work).
 */
export const yieldToLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * The same attribution for a caller on a shared loop: the loop is given back each time the steps have held it for
 * `sliceMs` (LOOP_SLICE_MS). The budget and `tookMs` count only the time the steps ran, never the time others had the loop.
 */
export async function attributeYielding(root: string, paths: Iterable<string>, opts: AttributeOptions & { sliceMs?: number; giveBack?: () => Promise<void> }): Promise<Attribution> {
  const wall = opts.clock ?? Date.now;
  let away = 0;
  const clock = () => wall() - away;
  const steps = attributionSteps(root, paths, { ...opts, clock });
  let since = clock();
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
    if (clock() - since < (opts.sliceMs ?? LOOP_SLICE_MS)) continue;
    const left = wall();
    await (opts.giveBack ?? yieldToLoop)();
    away += wall() - left;
    since = clock();
  }
}

/** The attribution, pausing after each piece of work no longer than a block of text or a few files. */
export function* attributionSteps(root: string, paths: Iterable<string>, opts: AttributeOptions): Steps<Attribution> {
  // The budget's clock (tests drive it, so a budget means the same under any load).
  const clock = opts.clock ?? Date.now;
  const started = clock();
  let partial = false;
  const now = opts.now ?? started;
  const wanted = new Set(paths);
  const byFile = yield* loadCache(root);
  let changed = false;
  const conversationBySession = readLocalConversationMap();
  yield;

  const sources: Array<{ file: string; sessionId: string; conversationId: string | null; client: string }> = [];
  for (const [file, record] of Object.entries(getAllSyncRecords())) {
    const agyId = antigravitySessionIdFromPath(file);
    const sessionId = record.sourceGeneration?.sessionId ?? agyId ?? path.basename(file).replace(/\.jsonl$/, "");
    const client = record.sourceGeneration?.client ?? (agyId ? "antigravity" : file.includes("/.codex/") ? "codex" : "claude");
    sources.push({ file, sessionId, conversationId: record.conversationId ?? null, client });
  }
  yield;
  for (const { file, parent } of yield* subagentTranscripts(root, opts.since)) {
    sources.push({ file, sessionId: parent, conversationId: conversationBySession[parent] ?? null, client: "claude" });
  }

  const sessions = new Map<string, SessionEdits>();
  // Each session's command spans, with what its SessionEdits row would need if a span credits it.
  const spansOf = new Map<string, { src: (typeof sources)[number]; spans: number[]; runs: ScriptRun[]; size: number }>();
  // Every session that wrote or ran anything in this checkout.
  const workedHere = new Set<string>();
  const seenFiles = new Set<string>();
  let scanned = 0;
  // The budget is for reading, and starts with it: work every call repeats once used it up before the first read, and
  // no call ever got further (ct-116760). One transcript is read however little is left.
  const readBy = clock() + (opts.budgetMs ?? Infinity);
  const stop = () => opts.budgetMs !== undefined && clock() >= readBy;
  let looked = 0;
  for (const src of sources) {
    if (++looked % FILES_PER_STEP === 0) yield;
    let st: fs.Stats;
    try { st = fs.statSync(src.file); } catch { continue; }
    seenFiles.add(src.file);
    if (st.mtimeMs < opts.since) continue;
    const prior = byFile[src.file];
    // Only a file with something left to read spends the budget.
    if (prior?.size !== st.size && scanned && stop()) { partial = true; continue; }
    const entry = prior?.size === st.size ? prior : yield* scanIncremental(src.file, st.size, root, prior, stop, clock);
    if (entry.size < st.size) partial = true;
    if (entry.offset !== prior?.offset) scanned++;
    if (entry !== prior) { byFile[src.file] = entry; changed = true; }
    const key = src.conversationId ?? src.sessionId;
    if (entry.spans?.length || Object.keys(entry.writes).length) workedHere.add(key);
    if (entry.spans?.length) {
      const known = spansOf.get(key);
      if (known) { known.spans.push(...entry.spans); known.runs.push(...(entry.runs ?? [])); }
      else spansOf.set(key, { src, spans: [...entry.spans], runs: [...(entry.runs ?? [])], size: st.size });
      if (!src.file.includes(`${path.sep}subagents${path.sep}`)) Object.assign(spansOf.get(key)!, { src, size: st.size });
    }
    const hits = Object.entries(entry.writes).filter(([p]) => wanted.has(p));
    if (!hits.length) continue;
    let s = sessions.get(key);
    if (!s) {
      s = { sessionId: src.sessionId, conversationId: src.conversationId, client: src.client, transcript: src.file, edits: new Map(), lastText: null, lastActivity: 0, status: readStatus(src.sessionId, now) };
      sessions.set(key, s);
    }
    for (const [p, at] of hits) if ((s.edits.get(p) ?? 0) < at) s.edits.set(p, at);
    // The parent's own transcript speaks for the session, not a worker's.
    if (st.mtimeMs > s.lastActivity) s.lastActivity = st.mtimeMs;
    if (!src.file.includes(`${path.sep}subagents${path.sep}`)) {
      s.transcript = src.file;
      s.lastText = lastAssistantText(src.file, st.size);
      yield;
    }
  }
  yield;
  // What a cast command wrote for a session (writeLedger.ts), credited like a write its transcript shows.
  for (const w of readSessionWrites(root, opts.since, opts.ledger)) {
    if (!wanted.has(w.path)) continue;
    const conversationId = w.conversation ?? conversationBySession[w.session] ?? null;
    const key = conversationId ?? w.session;
    let s = sessions.get(key);
    if (!s) {
      const own = sources.find((src) => src.sessionId === w.session && !src.file.includes(`${path.sep}subagents${path.sep}`));
      let size = 0;
      try { size = own ? fs.statSync(own.file).size : 0; } catch {}
      s = { sessionId: w.session, conversationId, client: own?.client ?? "claude", transcript: own?.file ?? "", edits: new Map(), lastText: own && size ? lastAssistantText(own.file, size) : null, lastActivity: w.at, status: readStatus(w.session, now) };
      sessions.set(key, s);
    }
    if ((s.edits.get(w.path) ?? 0) < w.at) s.edits.set(w.path, w.at);
    if (w.at > s.lastActivity) s.lastActivity = w.at;
  }
  for (const f of Object.keys(byFile)) if (!seenFiles.has(f)) { delete byFile[f]; changed = true; }
  yield;
  if (changed) try { yield* saveCache(root, byFile); } catch {}

  // A changed file no call names is the session's whose script wrote it (the header).
  const named = new Set([...sessions.values()].flatMap((s) => [...s.edits.keys()]));
  const unproven = new Map<string, string[]>();
  const alone = workedHere.size === 1 && statOf(path.join(root, ".git"))?.isFile() === true;
  // A lockfile goes with its manifest, so whose that is comes first.
  const isLock = (p: string) => path.basename(p) in LOCKFILES;
  const changedBy = (key: string) => {
    const by = (mine: boolean) => [...sessions].filter(([k]) => (k === key) === mine).flatMap(([, s]) => [...s.edits.keys()]);
    return { mine: by(true), theirs: by(false) };
  };
  for (const p of [...wanted].sort((a, b) => Number(isLock(a)) - Number(isLock(b)))) {
    if (named.has(p)) continue;
    yield;
    let mtime: number;
    try { mtime = fs.lstatSync(path.join(root, p)).mtimeMs; } catch { continue; }
    if (mtime < opts.since) continue;
    const during = [...spansOf].filter(([, v]) => inSpans(v.spans, mtime));
    const ran = during.map(([key, v]) => ({ key, programs: v.runs.filter((r) => inSpans([r.from, r.to], mtime)).flatMap((r) => r.programs).filter((r) => couldWrite(r, p)) })).filter((r) => r.programs.length);
    const tied = ran.filter((r) => { const changed = changedBy(r.key); return r.programs.some((prog) => runWrote(root, prog, p, changed)); });
    const vouched = opts.vouched?.paths.includes(p) ? during.find(([, v]) => opts.vouched!.by(v.src)) : undefined;
    const writer = tied.length === 1 ? tied[0].key : vouched && (!tied.length || tied.some((r) => r.key === vouched[0])) ? vouched[0] : alone && during.length ? during[0][0] : null;
    if (writer === null) {
      if (ran.length) unproven.set(p, (tied.length ? tied : ran).map((r) => r.key));
      continue;
    }
    const key = writer;
    const { src, size } = spansOf.get(key)!;
    let s = sessions.get(key);
    if (!s) {
      const parent = !src.file.includes(`${path.sep}subagents${path.sep}`);
      s = { sessionId: src.sessionId, conversationId: src.conversationId, client: src.client, transcript: src.file, edits: new Map(), lastText: parent ? lastAssistantText(src.file, size) : null, lastActivity: 0, status: readStatus(src.sessionId, now) };
      sessions.set(key, s);
    }
    s.edits.set(p, mtime);
    if (mtime > s.lastActivity) s.lastActivity = mtime;
  }

  const owners = new Map<string, SessionEdits>();
  for (const s of sessions.values()) {
    for (const [p, at] of s.edits) {
      const cur = owners.get(p);
      if (!cur || (cur.edits.get(p) ?? 0) < at) owners.set(p, s);
    }
  }
  return { owners, sessions: [...sessions.values()], unproven, scanned, tookMs: clock() - started, ...(partial ? { partial: true as const } : {}) };
}
