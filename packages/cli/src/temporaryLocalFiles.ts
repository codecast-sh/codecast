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
import { buildCodexIndex, claudeCandidates, code, codexProfileHomes, isGone, within, type CodexIndex } from "./temporaryLookup.js";

export type Action = "deleted" | "left" | "refused" | "busy" | "none";
export type Agent = "claude" | "codex" | "opencode";
/** What the server says wrote the session (its agent_type) and when the session expired. */
export interface SessionInfo {
  agent_type?: string;
  expired_at?: number;
  /** The timestamp of the newest message the server held when it purged the session, as the agent wrote it (the machine's clock). */
  last_message_at?: number;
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
  /** The folder of saved Codex profiles, each profile's home a folder in it. Its homes are searched like the machine's. Absent: none. */
  codexProfilesDir?: () => string;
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
  /** How many directory entries the Codex walk reads before it stops and calls the session busy. For tests. */
  maxWalkFiles?: number;
}

/** A transcript written within this long may still be held by an agent. */
export const RECENT_WRITE_MS = 10 * 60 * 1000;
/** Clocks of this machine and the server may differ: a file this close to the bound is left. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
/** The day between a session's expiry and its hard delete. Mirrors GRACE_MS in packages/convex/convex/lib/temporarySessions.ts. */
export const SERVER_GRACE_MS = 24 * 60 * 60 * 1000;
/** How late the hard delete may begin after its day is up: the 5 minute sweep (convex/crons.ts) and a purge lease (PURGE_LEASE_MS in the same lib). */
export const PURGE_LAG_MS = 15 * 60 * 1000;

/** An agent writes a few rows after its last message (token counts, the end of the turn), within seconds. A file whose newest row is no more than this
 *  after the last message the server holds has nothing the server missed, which is what lets Delete now, soon after a message, clean up. Two
 *  minutes is wide for those rows and far narrower than a person coming back to the session. */
export const TRAILING_ROWS_MS = 2 * 60 * 1000;

/** A file written after `after` may hold work the server never took. Null: no bound can be named. */
export interface Cutoff {
  after: number;
  /** The bound is estimated from the delete time, not the recorded expiry. */
  estimated: boolean;
  /** The bound is the time of the last message the server held, not the expiry. Present only when true. */
  lastMessage?: true;
}

/** The time after which a write may hold work the server never took. The recorded expiry (less clock skew) when there is one. A tombstone from before
 *  the server recorded it has only `deleted_at`: the expiry was at most `deleted_at - SERVER_GRACE_MS`, and at least that much minus
 *  the sweep's lag, so a file written later than that bound is left. With neither time, no bound exists and the file is left.
 *
 *  The recorded expiry is the SERVER's clock and the rows in a file are the MACHINE's, so it carries a few minutes of skew. When the tombstone
 *  also holds the time of the last message the server took (`last_message_at`, a message's own timestamp: the machine's clock, like the file's
 *  rows, so no skew between the two), the bound is that time plus TRAILING_ROWS_MS when that is later than the expiry less skew, but never later
 *  than the expiry itself: a row written after the expiry is always left. Without the field (an older tombstone) the expiry rule stands alone. */
export function writeCutoff(info: SessionInfo): Cutoff | null {
  if (info.expired_at !== undefined) {
    const base = info.expired_at - CLOCK_SKEW_MS;
    const last = info.last_message_at;
    const raised = typeof last === "number" && Number.isFinite(last) ? Math.min(last + TRAILING_ROWS_MS, info.expired_at) : base;
    return raised > base ? { after: raised, estimated: false, lastMessage: true } : { after: base, estimated: false };
  }
  if (info.deleted_at !== undefined) return { after: info.deleted_at - SERVER_GRACE_MS - PURGE_LAG_MS - CLOCK_SKEW_MS, estimated: true };
  return null;
}

/** Why a file or session newer than the bound is left, true for whichever bound was used. */
export function writtenAfterReason(cutoff: Cutoff): string {
  const why = "so it may hold work the server never took";
  if (cutoff.lastMessage) return `has a message newer than the last one the server held (and the few rows an agent writes after it), ${why}`;
  return cutoff.estimated ? `may have been written after the session expired (expiry estimated from the delete time), ${why}` : `written after the session expired, ${why}`;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPENCODE_ID = /^ses_[A-Za-z0-9]+$/;

/** An id safe to put in a file name: no separator, no dot segment. */
export function isSafeSessionId(id: string): boolean {
  return SAFE_ID.test(id) && !id.includes("..");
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
export async function removeFile(root: string, file: string, agent: Agent, ctx: FileContext): Promise<Outcome | null> {
  let stat: fs.BigIntStats;
  try { stat = fs.lstatSync(file, { bigint: true }); } catch (err) { return isGone(err) ? null : { agent, action: "busy", target: file, reason: `cannot be inspected (${code(err) ?? "error"}), so it is tried again` }; }
  if (stat.isSymbolicLink()) return { agent, action: "refused", target: file, reason: "is a symlink, never followed" };
  if (!stat.isFile()) return { agent, action: "refused", target: file, reason: "is not a regular file" };
  let real: string;
  try { real = fs.realpathSync(file); } catch { return { agent, action: "refused", target: file, reason: "does not resolve" }; }
  if (!within(root, real)) return { agent, action: "refused", target: file, reason: "resolves outside the agent directory" };
  if (!ctx.cutoff) return { agent, action: "left", target: file, reason: "expiry unknown, so it may hold work the server never took" };
  // The last message decides; the file's mtime counts too when a row cannot be read or dated, or no message time can be found.
  const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
  const written = lastWorkTime(file, agent === "codex" ? "codex" : "claude", mtimeMs);
  if (written > ctx.cutoff.after) return { agent, action: "left", target: file, reason: writtenAfterReason(ctx.cutoff) };
  if (ctx.now - mtimeMs < RECENT_WRITE_MS) return { agent, action: "busy", target: file, reason: "written a moment ago" };
  // Last of the checks, in this order: is an agent running, does a process hold the file, is it still the file seen at the start. `lsof` is the
  // slow one (it walks every process, seconds on a loaded machine), so it goes last and what it leaves open is only the time from its answer
  // to the unlink: the final lstat, then the unlink with nothing asynchronous between them. A failed running check counts as running.
  let running: boolean;
  try { running = await ctx.isRunning(ctx.sessionId); } catch { running = true; }
  if (running) return { agent, action: "busy", target: file, reason: "an agent for this session started while the file was checked" };
  if (await ctx.isHeld(file)) return { agent, action: "busy", target: file, reason: "a process holds it open, or that could not be checked" };
  let again: fs.BigIntStats;
  try { again = fs.lstatSync(file, { bigint: true }); } catch (err) { return isGone(err) ? null : { agent, action: "busy", target: file, reason: `cannot inspect it again (${code(err) ?? "error"})` }; }
  if (fingerprint(again) !== fingerprint(stat)) return { agent, action: "busy", target: file, reason: "changed while it was checked" };
  // What is left is the time from lsof's answer to the unlink: a process can open the file or write into it there. A write that has landed
  // by the final lstat changes the size or the modified time and is seen. One that lands between that lstat and the unlink, microseconds, goes
  // with the file. A swap of the file by a process of the user's own is seen the same way (a new inode), and unlink removes whatever is at the
  // path, never a link's target. Nobody else can write here, so no lock is taken.
  // An unlink that fails (EACCES, EPERM, EBUSY, a read-only folder) may work later: busy, never final. A file that is already gone is nothing to do.
  try { fs.unlinkSync(file); } catch (err) { return isGone(err) ? null : { agent, action: "busy", target: file, reason: `could not remove (${code(err) ?? "error"}), so it is tried again` }; }
  return { agent, action: "deleted", target: file };
}

export interface Remover {
  /** Deal with one deleted session. Empty: no local file was found. */
  remove: (sessionId: string, info?: SessionInfo) => Promise<Outcome[]>;
}

/** A remover for one pass over several sessions: the Codex tree is walked once, lazily. */
export function createRemover(deps: FileDeps): Remover {
  const now = () => (deps.now ?? Date.now)();
  // The machine's Codex home and each profile's, each walked once. Two homes that are one folder count once.
  let codex: Promise<{ indexes: CodexIndex[]; notes: Outcome[] }> | undefined;
  const codexIndexes = () => (codex ??= (async () => {
    const profiles = deps.codexProfilesDir ? codexProfileHomes(deps.codexProfilesDir()) : { homes: [], notes: [] };
    const indexes: CodexIndex[] = [];
    const notes = [...profiles.notes];
    for (const home of [deps.codexHome(), ...profiles.homes]) {
      const index = await buildCodexIndex(home, deps.maxWalkFiles);
      if (!index) continue;
      if (indexes.some((known) => known.root === index.root)) continue;
      indexes.push(index);
      notes.push(...index.notes);
    }
    return { indexes, notes };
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
      const codexHomes = uuid ? await codexIndexes() : null;
      const rollouts = (codexHomes?.indexes ?? []).flatMap((index) => (index.files.get(sessionId.toLowerCase()) ?? []).map((file) => ({ root: index.root, file })));
      const notes = codexHomes?.notes ?? [];
      if (!claude.length && !rollouts.length && !notes.length && !opencode) return other;
      if (await deps.isRunning(sessionId)) return [...other, { agent: "unknown", action: "busy", reason: "an agent for this session runs on this machine" }];
      const ctx: FileContext = { now: now(), cutoff: writeCutoff(info), sessionId, isHeld: deps.isHeld, isRunning: deps.isRunning };
      const outcomes: Outcome[] = [];
      for (const c of claude) {
        const outcome = "outcome" in c ? c.outcome : await removeFile(c.root, c.file, "claude", ctx);
        if (outcome) outcomes.push(outcome);
      }
      outcomes.push(...notes);
      for (const { root, file } of rollouts) outcomes.push((await removeFile(root, file, "codex", ctx)) ?? { agent: "codex", action: "none", target: file });
      if (opencode) {
        const outcome = await deleteOpencodeSession(sessionId, deps, ctx.now, RECENT_WRITE_MS, ctx.cutoff);
        if (outcome) outcomes.push(outcome);
      }
      return [...other, ...outcomes.filter((o) => o.action !== "none")];
    },
  };
}
