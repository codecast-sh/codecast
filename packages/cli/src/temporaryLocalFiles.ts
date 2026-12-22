// Local files of a temporary session the server has hard-deleted.
//
// Only per-session files this module can name exactly go: the Claude transcript
// (<config dir>/projects/<project>/<id>.jsonl) and the Codex rollout
// (<codex home>/sessions/**/rollout-<time>-<id>.jsonl). Both are looked up inside the
// agent's own directory by walking real directories only, and each file is checked
// with lstat: a symlink is never followed, never removed, and a path that does not
// stay inside the agent directory is refused.
// Every id is looked for in every agent's files (a session can switch from Claude to Codex and
// hold files of both): the id must be a UUID for Claude and Codex, or an OpenCode session id,
// and any other id is refused. The server's agent_type only words the log for an agent whose
// files this cleanup does not handle.
//
// A store that holds many sessions in one place (OpenCode's database) is only read, and
// the agent's own delete command removes the session when it is safe (temporaryOpencode.ts).
// What this cleanup does not handle (another agent's files, Claude's per-session folder
// of tool results and subagents) is left alone and the outcome says so.
//
// Nothing goes while an agent for the session runs (`isRunning`), while a process holds the
// file open (`isHeld`, which also answers "held" when it cannot tell), or while the file was
// written a moment ago. All three answers are "try again later", not "left for good".
// A file with a message written after the session expired is left for good: the server revives an
// expired session on a write newer than its expiry, so a file that holds one holds work the server
// never took. The newest message timestamp in the end of the file decides (temporaryMessageTime.ts):
// Claude and Codex also write rows with no work in them on exit, and those must not keep the file for
// good. A file with no readable message timestamp is judged by its mtime. A tombstone written before the server recorded the expiry
// time has no `expired_at`: the bound is then taken from the delete time (writeCutoff), and
// with neither the file is left.

import * as fs from "node:fs";
import * as path from "node:path";
import { deleteOpencodeSession, type OpencodeStore } from "./temporaryOpencode.js";
import { lastWorkTime } from "./temporaryMessageTime.js";

export type Action = "deleted" | "left" | "refused" | "busy" | "none";
export type Agent = "claude" | "codex" | "opencode";
/** What the server says wrote the session (its agent_type) and when the session expired. */
export interface SessionInfo {
  agent_type?: string;
  expired_at?: number;
  /** When the server began the hard delete. Stands in for `expired_at` on a tombstone written before that field existed. */
  deleted_at?: number;
}
const HANDLED_AGENT: Record<string, Agent> = { claude_code: "claude", codex: "codex", opencode: "opencode" };

export interface Outcome {
  agent: Agent | "other" | "unknown";
  action: Action;
  /** The file or store the line is about. */
  target?: string;
  reason?: string;
}

export interface RunResult {
  code: number | null;
  output: string;
}

export interface FileDeps {
  claudeConfigDirs: () => string[];
  codexHome: () => string;
  /** An agent for this session runs on this machine. */
  isRunning: (sessionId: string) => boolean | Promise<boolean>;
  /** A process holds this file open. Also true when that cannot be told (`lsof` missing or failing): fail closed. */
  isHeld: (file: string) => Promise<boolean>;
  /** An OpenCode process runs on this machine, or that cannot be told. Its args never carry a session id. */
  opencodeRunning: () => Promise<boolean>;
  /** The agent's own delete command. Absent: the shared store is left alone. */
  runAgent?: (command: string, args: string[]) => Promise<RunResult>;
  /** The OpenCode stores to look in: the machine's and each profile's. Absent: OpenCode's database is left alone. */
  opencodeStores?: () => OpencodeStore[];
  now?: () => number;
}

/** A transcript written within this long may still be held by an agent. */
export const RECENT_WRITE_MS = 10 * 60 * 1000;
/** Clocks of this machine and the server may differ: a file this close to the bound is left. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
/** The day between a session's expiry and its hard delete. Mirrors GRACE_MS in packages/convex/convex/lib/temporarySessions.ts. */
export const SERVER_GRACE_MS = 24 * 60 * 60 * 1000;
/** How late the hard delete may begin after its day is up: the 5 minute sweep (convex/crons.ts) and a purge lease (PURGE_LEASE_MS in the same lib). */
export const PURGE_LAG_MS = 15 * 60 * 1000;

/** A file written after `after` may hold work the server never took. Null: no bound can be named. */
export interface Cutoff {
  after: number;
  /** The bound is estimated from the delete time, not the recorded expiry. */
  estimated: boolean;
}

/** The time after which a write may hold work the server never took. The recorded expiry when there is one. A tombstone from before
 *  the server recorded it has only `deleted_at`: the expiry was at most `deleted_at - SERVER_GRACE_MS`, and at least that much minus
 *  the sweep's lag, so a file written later than that bound is left. With neither time, no bound exists and the file is left. */
export function writeCutoff(info: SessionInfo): Cutoff | null {
  if (info.expired_at !== undefined) return { after: info.expired_at - CLOCK_SKEW_MS, estimated: false };
  if (info.deleted_at !== undefined) return { after: info.deleted_at - SERVER_GRACE_MS - PURGE_LAG_MS - CLOCK_SKEW_MS, estimated: true };
  return null;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLLOUT = /^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const OPENCODE_ID = /^ses_[A-Za-z0-9]+$/;
const MAX_WALK_FILES = 200_000;

/** An id safe to put in a file name: no separator, no dot segment. */
export function isSafeSessionId(id: string): boolean {
  return SAFE_ID.test(id) && !id.includes("..");
}

const within = (root: string, file: string) => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const code = (err: unknown) => (err as NodeJS.ErrnoException)?.code;

/** The agent directory with its own symlinks resolved, or null when it is not there. */
function realRoot(dir: string): string | null {
  try { return fs.realpathSync(dir); } catch { return null; }
}

/** `dir` as a real directory under `root`: not a symlink, and resolving inside root. */
function realChildDir(root: string, dir: string): boolean {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    return within(root, fs.realpathSync(dir));
  } catch { return false; }
}

interface FileContext {
  now: number;
  cutoff: Cutoff | null;
  sessionId: string;
  isHeld: FileDeps["isHeld"];
  isRunning: FileDeps["isRunning"];
}

/** What identifies a file and its last write: a different value is a different file or a write since. */
const fingerprint = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}`;

/** Decide on one candidate file and remove it when it is exactly a regular file inside `root`. */
async function removeFile(root: string, file: string, agent: Agent, ctx: FileContext): Promise<Outcome | null> {
  let stat: fs.BigIntStats;
  try { stat = fs.lstatSync(file, { bigint: true }); } catch (err) { return code(err) === "ENOENT" || code(err) === "ENOTDIR" ? null : { agent, action: "refused", target: file, reason: `cannot inspect (${code(err) ?? "error"})` }; }
  if (stat.isSymbolicLink()) return { agent, action: "refused", target: file, reason: "is a symlink, never followed" };
  if (!stat.isFile()) return { agent, action: "refused", target: file, reason: "is not a regular file" };
  let real: string;
  try { real = fs.realpathSync(file); } catch { return { agent, action: "refused", target: file, reason: "does not resolve" }; }
  if (!within(root, real)) return { agent, action: "refused", target: file, reason: "resolves outside the agent directory" };
  if (!ctx.cutoff) return { agent, action: "left", target: file, reason: "expiry unknown, so it may hold work the server never took" };
  // The last message decides; the file's mtime counts too when a row cannot be read or dated, or no message time can be found.
  const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
  const written = lastWorkTime(file, agent === "codex" ? "codex" : "claude", mtimeMs);
  if (written > ctx.cutoff.after) return { agent, action: "left", target: file, reason: ctx.cutoff.estimated ? "may have been written after the session expired (expiry estimated from the delete time), so it may hold work the server never took" : "written after the session expired, so it may hold work the server never took" };
  if (ctx.now - mtimeMs < RECENT_WRITE_MS) return { agent, action: "busy", target: file, reason: "written a moment ago" };
  if (await ctx.isHeld(file)) return { agent, action: "busy", target: file, reason: "a process holds it open, or that could not be checked" };
  // lsof can take seconds, and an agent may start or write meanwhile. Ask whether one runs again, then look at the file again, and
  // go straight to the unlink: nothing asynchronous sits between that lstat and the unlink. A failed check counts as running.
  let running: boolean;
  try { running = await ctx.isRunning(ctx.sessionId); } catch { running = true; }
  if (running) return { agent, action: "busy", target: file, reason: "an agent for this session started while the file was checked" };
  let again: fs.BigIntStats;
  try { again = fs.lstatSync(file, { bigint: true }); } catch (err) { return code(err) === "ENOENT" || code(err) === "ENOTDIR" ? null : { agent, action: "busy", target: file, reason: `cannot inspect it again (${code(err) ?? "error"})` }; }
  if (!again.isFile() || fingerprint(again) !== fingerprint(stat)) return { agent, action: "busy", target: file, reason: "changed while it was checked" };
  // What is left is the gap between this lstat and the unlink itself, a few microseconds, and a process of the same user that swaps the
  // file in it: unlink then removes whatever is at the path, never a link's target. Nobody else can write here, so no lock is taken.
  try { fs.unlinkSync(file); } catch (err) { return { agent, action: "left", target: file, reason: `could not remove (${code(err) ?? "error"})` }; }
  return { agent, action: "deleted", target: file };
}

/** What the lookup found: a file to decide on, or an outcome that is already final (refused, left). */
type Candidate = { root: string; file: string } | { outcome: Outcome };

const present = (file: string) => { try { fs.lstatSync(file); return true; } catch (err) { return code(err) !== "ENOENT" && code(err) !== "ENOTDIR"; } };

/** The Claude files of one session, looked up and not touched. */
function claudeCandidates(id: string, dirs: string[]): Candidate[] {
  const out: Candidate[] = [];
  for (const dir of dirs) {
    const root = realRoot(dir);
    if (!root) continue;
    const projects = path.join(root, "projects");
    if (!realChildDir(root, projects)) {
      if (fs.existsSync(projects)) out.push({ outcome: { agent: "claude", action: "refused", target: projects, reason: "projects is not a real directory inside the agent directory" } });
      continue;
    }
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(projects, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const file = path.join(projects, entry.name, `${id}.jsonl`);
      if (entry.isSymbolicLink()) {
        // Looked at, never entered: a transcript behind a linked project folder is left where it is.
        if (present(file)) out.push({ outcome: { agent: "claude", action: "refused", target: file, reason: "project folder is a symlink, never followed" } });
        continue;
      }
      if (!entry.isDirectory()) continue;
      if (present(file)) out.push({ root, file });
      // The folder beside the transcript (tool results, subagents) holds more than one file and goes in no pass: left, and said.
      const folder = path.join(projects, entry.name, id);
      try { if (fs.lstatSync(folder).isDirectory()) out.push({ outcome: { agent: "claude", action: "left", target: folder, reason: "per-session folder of tool results and subagents, not removed" } }); } catch { /* not there */ }
    }
  }
  return out;
}

/** Every rollout file under a Codex sessions dir, by session id. Real directories only. Reads one directory at a time and lets the
 *  event loop run between them, since a long history holds many thousands of files and the daemon shares this loop. */
async function walkRollouts(root: string, top: string, into: Map<string, string[]>, refused: Outcome[]): Promise<void> {
  if (!realChildDir(root, top)) {
    // Looked at, never entered: a linked or odd folder is said, the way Claude's projects folder is.
    if (present(top)) refused.push({ agent: "codex", action: "refused", target: top, reason: "is not a real directory inside the codex home, never followed" });
    return;
  }
  let seen = 0;
  const visit = async (dir: string, depth: number): Promise<void> => {
    let entries: fs.Dirent[] = [];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (++seen > MAX_WALK_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (depth < 5) await visit(full, depth + 1); continue; }
      const id = ROLLOUT.exec(entry.name)?.[1]?.toLowerCase();
      if (!id) continue;
      into.set(id, [...(into.get(id) ?? []), full]);
    }
  };
  await visit(top, 0);
}

export interface Remover {
  /** Deal with one deleted session. Empty: no local file was found. */
  remove: (sessionId: string, info?: SessionInfo) => Promise<Outcome[]>;
}

/** A remover for one pass over several sessions: the Codex tree is walked once, lazily. */
export function createRemover(deps: FileDeps): Remover {
  const now = () => (deps.now ?? Date.now)();
  let codex: Promise<{ root: string; files: Map<string, string[]>; refused: Outcome[] } | null> | undefined;
  const codexIndex = () => (codex ??= (async () => {
    const root = realRoot(deps.codexHome());
    if (!root) return null;
    const files = new Map<string, string[]>();
    const refused: Outcome[] = [];
    await walkRollouts(root, path.join(root, "sessions"), files, refused);
    await walkRollouts(root, path.join(root, "archived_sessions"), files, refused);
    return { root, files, refused };
  })());

  return {
    async remove(sessionId, info = {}) {
      if (!isSafeSessionId(sessionId)) return [{ agent: "unknown", action: "refused", reason: "the id is not a plain file name" }];
      // A session can switch agent (Claude to Codex), so every id is looked for in every agent this cleanup handles. The
      // server's agent_type only words the log for an agent whose files it does not handle.
      const unhandled = info.agent_type && !HANDLED_AGENT[info.agent_type] ? info.agent_type : undefined;
      const other: Outcome[] = unhandled ? [{ agent: "other", action: "left", target: `${unhandled} files`, reason: "this cleanup does not handle that agent's files" }] : [];
      const uuid = UUID.test(sessionId);
      const opencode = OPENCODE_ID.test(sessionId);
      if (!uuid && !opencode) return other.length ? other : [{ agent: "unknown", action: "refused", reason: "the id is neither a UUID nor an OpenCode session id, so it names no file of an agent this cleanup handles" }];
      const claude = uuid ? claudeCandidates(sessionId, deps.claudeConfigDirs()) : [];
      const index = uuid ? await codexIndex() : null;
      const rollouts = index?.files.get(sessionId.toLowerCase()) ?? [];
      const refusedDirs = index?.refused ?? [];
      if (!claude.length && !rollouts.length && !refusedDirs.length && !opencode) return other;
      if (await deps.isRunning(sessionId)) return [...other, { agent: "unknown", action: "busy", reason: "an agent for this session runs on this machine" }];
      const ctx: FileContext = { now: now(), cutoff: writeCutoff(info), sessionId, isHeld: deps.isHeld, isRunning: deps.isRunning };
      const outcomes: Outcome[] = [];
      for (const c of claude) {
        const outcome = "outcome" in c ? c.outcome : await removeFile(c.root, c.file, "claude", ctx);
        if (outcome) outcomes.push(outcome);
      }
      outcomes.push(...refusedDirs);
      if (index) for (const file of rollouts) outcomes.push((await removeFile(index.root, file, "codex", ctx)) ?? { agent: "codex", action: "none", target: file });
      if (opencode) {
        const outcome = await deleteOpencodeSession(sessionId, deps, ctx.now, RECENT_WRITE_MS, ctx.cutoff);
        if (outcome) outcomes.push(outcome);
      }
      return [...other, ...outcomes.filter((o) => o.action !== "none")];
    },
  };
}
