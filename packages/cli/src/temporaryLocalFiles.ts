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
// written a moment ago. All three answers are "try again later", not "left for good". So is a file on
// this machine's never-touch list (workspace/recordHold.ts): the hold can end, and the file goes then.
// Deleting is off until a person turns it on for this machine (`deletes`). Off, every check runs and the outcome is
// "would delete": the file stays, and the session is asked about again, so its files go once deleting is on.
// A file with a message written after the session expired is left for good: the server revives an
// expired session on a write newer than its expiry, so a file that holds one holds work the server
// never took. The newest message timestamp in the end of the file decides (temporaryMessageTime.ts):
// Claude and Codex also write rows with no work in them on exit, and those must not keep the file for
// good. A file with no readable message timestamp is judged by its mtime. The file must also end at the very message the server names as the last
// it held (endsAtMessage): one time for the whole session says nothing about a transcript on a machine that went offline while another went on.
// A tombstone that lacks `last_message_uuid`, `last_message_at` or `expired_at` gives no bound, and the file is left (writeCutoff).

import * as fs from "node:fs";
import * as path from "node:path";
import { deleteOpencodeSession, type OpencodeStore } from "./temporaryOpencode.js";
import { endsAtMessage, lastWorkTime } from "./temporaryMessageTime.js";
import { buildCodexIndex, claudeCandidates, code, codexProfileHomes, isGone, within, type CodexIndex } from "./temporaryLookup.js";
import { mayDelete } from "./workspace/recordHold.js";

export type Action = "deleted" | "would delete" | "left" | "refused" | "busy" | "none";
export type Agent = "claude" | "codex" | "opencode";
/** What the server says wrote the session (its agent_type) and when the session expired. */
export interface SessionInfo {
  /** The conversation the server purged under this id: the proof the id's files are that session's own, set against the machine's own record. */
  conversation_id?: string;
  agent_type?: string;
  expired_at?: number;
  /** The timestamp of the newest message the server held when it purged the session, as the agent wrote it (the machine's clock). */
  last_message_at?: number;
  /** The id of that message, as the agent's transcript has it. Absent: nothing shows which transcript the server has in full, and the files are left. */
  last_message_uuid?: string;
  /** When the server began the hard delete. Not a bound on its own: with no `expired_at` the files are left (writeCutoff). */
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
  /** True when the search for Claude config dirs could not read part of the machine: the dirs given may not be all of them, so nothing is decided on them. */
  claudeDirsUnreadable?: () => boolean;
  /** This machine's own record of which conversation a session id belongs to (the daemon's conversations.json): the entry for the id, `null` when there is none, "unreadable" when the record cannot be read. Without it nothing is proven and every file stays. */
  localConversation?: (sessionId: string) => { conversation: string | null } | "unreadable";
  /** Whether this machine KNOWS the id belongs to the conversation (provenLinks.ts: it assigned the id, or the agent runs in the pane it opened for the conversation). No entry, an entry for another conversation and a file that cannot be read all leave the files. Without it nothing is proven and every file stays. */
  provenLink?: (sessionId: string, conversationId: string) => "proven" | "none" | "unreadable";
  /** The session's files have been dealt with: its proof is not needed any more. */
  forgetProven?: (sessionId: string) => void;
  codexHome: () => string;
  /** The folder of saved Codex profiles, each profile's home a folder in it. Its homes are searched like the machine's. Absent: none. */
  codexProfilesDir?: () => string;
  /** Deleting is switched on for this machine. Asked right before each file goes. Absent, throwing or anything but `true`: off, and nothing goes. */
  deletes?: () => boolean;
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
/** Why a file or store the never-touch list covers waits. A list that cannot be read covers everything. */
export const HELD_REASON = "is on this machine's never-touch list, or the list cannot be read, so it is tried again";
/** Why a file or session that passed every check stays: deleting is off here. */
export const SWITCHED_OFF_REASON = "deleting is switched off on this machine, so nothing was removed and it is asked about again";
/** Whether deleting is on. A switch that is missing or cannot be read is off. */
export function deletingOn(deps: Pick<FileDeps, "deletes">): boolean {
  try { return deps.deletes?.() === true; } catch { return false; }
}
/** Clocks of this machine and the server may differ: a file this close to the bound is left. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
/** An agent writes a few rows after its last message (token counts, the end of the turn), within seconds. This is how far after the last message the
 *  server holds such a row may be, which is what lets Delete now, soon after a message, clean up. It is for rows with no work in them only: a
 *  message inside it still keeps the file (endsAtMessage). */
export const TRAILING_ROWS_MS = 2 * 60 * 1000;

/** A file written after `after`, or that does not end at `message`, may hold work the server never took. Null: no bound can be named. */
export interface Cutoff {
  after: number;
  /** The last message the server held. */
  message: { uuid: string; at: number };
  /** The bound is the time of the last message the server held, not the expiry. Present only when true. */
  lastMessage?: true;
}

/** The time after which a write may hold work the server never took. It takes both the recorded expiry and the time of the last message the
 *  server took (`last_message_at`, a message's own timestamp: the machine's clock, like the file's rows, so no skew between the two): that time
 *  plus TRAILING_ROWS_MS, never later than the expiry (a row written after the expiry is always left). A tombstone without either gives no bound and
 *  the file is left. Without a last message time the server holds nothing to compare the file with: a machine that never reached the server (offline
 *  for the whole session) has a file full of work the server never took, and the expiry less skew would have deleted it. A message another machine wrote, or one dated by a clock ahead
 *  of this one's, moves this time later, so the time alone never clears a file: it must also end at that message (`message`). A machine that was offline for the last 30 minutes of
 *  work has a newest message well past what the server took and before the expiry, and the floor would have deleted it. Rows an agent writes after
 *  its last message (exit rows, summaries, token counts, titles) are no work or come within two minutes: of 350 recent Claude and Codex transcripts
 *  on a working machine none had a timestamped row more than two minutes after its last message, and the Claude rows after it carry no timestamp.
 *  A row of an unknown type with a timestamp past the bound keeps its file, which is the safe side. */
export function writeCutoff(info: SessionInfo): Cutoff | null {
  if (info.expired_at !== undefined) {
    const last = info.last_message_at;
    const uuid = info.last_message_uuid;
    if (typeof last === "number" && Number.isFinite(last) && typeof uuid === "string" && uuid) return { after: Math.min(last + TRAILING_ROWS_MS, info.expired_at), message: { uuid, at: last }, lastMessage: true };
  }
  return null;
}

/** Why a file or session newer than the bound is left, true for whichever bound was used. */
export function writtenAfterReason(cutoff: Cutoff): string {
  const why = "so it may hold work the server never took";
  if (cutoff.lastMessage) return `has a message newer than the last one the server held (and the few rows an agent writes after it), ${why}`;
  return `written after the session expired, ${why}`;
}

/** Why a file or session that does not end at the last message the server held is left. */
export const NOT_THE_LAST_REASON = "does not end at the last message the server held, so it may hold work the server never took";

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
  deletes?: FileDeps["deletes"];
  /** The proof asked again, as the last step before the file goes (the first ask comes before the slow checks, and the record can change during them). */
  recheck?: () => { action: "left" | "busy"; reason: string } | null;
}

/** Whether this machine's own record proves the id's files belonged to the purged session. A file goes only with proof, and a missing answer
 *  leaves it. The server names the conversation it purged under the id, and the machine's conversations.json (the daemon's record of which
 *  conversation each session id synced into) must link the id to that same conversation. A tombstone with no conversation, an id with no entry
 *  and an id linked to another conversation leave the file for good: the files cannot be shown to be that session's own, and an id a kept or
 *  ordinary conversation took points at that one. The link must also be one the machine KNOWS (proven-links.json: it assigned the id, or the agent
 *  runs in the pane it opened for the conversation): a link it merely holds, whatever way it was made, proves nothing and leaves the file for good.
 *  A record that cannot be read is tried again. Null: proven. */
export function unprovenOwner(sessionId: string, info: SessionInfo, deps: Pick<FileDeps, "localConversation" | "provenLink">): { action: "left" | "busy"; reason: string } | null {
  if (!info.conversation_id) return { action: "left", reason: "the server's record names no conversation for this id, so nothing shows the file is the deleted session's own" };
  const local = deps.localConversation?.(sessionId);
  if (!local) return { action: "left", reason: "this machine has no way to tell which conversation the id belongs to, so nothing shows the file is the deleted session's own" };
  if (local === "unreadable") return { action: "busy", reason: "this machine's record of its sessions (conversations.json) cannot be read, so it is tried again" };
  if (local.conversation === null) return { action: "left", reason: "this machine's record of its sessions has no entry for the id, so nothing shows the file is the deleted session's own" };
  if (local.conversation !== info.conversation_id) return { action: "left", reason: "this machine's record links the id to another conversation than the deleted one" };
  const proof = deps.provenLink?.(sessionId, local.conversation);
  if (!proof) return { action: "left", reason: "this machine has no way to tell whether it knows the link of the id, so nothing shows the file is the deleted session's own" };
  if (proof === "unreadable") return { action: "busy", reason: "this machine's record of the links it knows (proven-links.json) cannot be read, so it is tried again" };
  if (proof === "none") return { action: "left", reason: "this machine never saw the id assigned to the conversation or its process in the conversation's pane, so nothing shows the file is the deleted session's own" };
  return null;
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
  const held: Outcome = { agent, action: "busy", target: file, reason: HELD_REASON };
  if (!mayDelete(file)) return held; // asked here so the slow checks are skipped, and again right before the file goes
  if (!ctx.cutoff) return { agent, action: "left", target: file, reason: "the server names no last message (or no expiry), so the file may hold work the server never took" };
  // The last message decides; the file's mtime counts too when a row cannot be read or dated, or no message time can be found.
  const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
  const kind = agent === "codex" ? "codex" : "claude";
  const written = lastWorkTime(file, kind, mtimeMs);
  if (written > ctx.cutoff.after) return { agent, action: "left", target: file, reason: writtenAfterReason(ctx.cutoff) };
  if (!endsAtMessage(file, kind, ctx.cutoff.message.uuid)) return { agent, action: "left", target: file, reason: NOT_THE_LAST_REASON };
  if (ctx.now - mtimeMs < RECENT_WRITE_MS) return { agent, action: "busy", target: file, reason: "written a moment ago" };
  // Last of the checks, in this order: is an agent running, does a process hold the file, is an agent running again, is it still the file seen at the start. `lsof` is the
  // slow one (it walks every process, seconds on a loaded machine), so it goes last and what it leaves open is only the time from its answer
  // to the unlink: the final lstat, then the unlink with nothing asynchronous between them. A failed running check counts as running.
  let running: boolean;
  try { running = await ctx.isRunning(ctx.sessionId); } catch { running = true; }
  if (running) return { agent, action: "busy", target: file, reason: "an agent for this session started while the file was checked" };
  if (await ctx.isHeld(file)) return { agent, action: "busy", target: file, reason: "a process holds it open, or that could not be checked" };
  // `lsof` can take seconds and a Claude started in them (`claude --resume <id>`) has not opened the transcript yet, so ask again.
  try { running = await ctx.isRunning(ctx.sessionId); } catch { running = true; }
  if (running) return { agent, action: "busy", target: file, reason: "an agent for this session started while the file was checked" };
  // The slow checks are done: the proof is read once more, so a link that changed during them is seen before the file goes.
  const lost = ctx.recheck?.();
  if (lost) return { agent, target: file, ...lost };
  // The list can have gained the file during the slow checks. It and the switch are read before the final lstat, so nothing stands between that and the unlink.
  if (!mayDelete(file)) return held;
  const on = deletingOn(ctx);
  let again: fs.BigIntStats;
  try { again = fs.lstatSync(file, { bigint: true }); } catch (err) { return isGone(err) ? null : { agent, action: "busy", target: file, reason: `cannot inspect it again (${code(err) ?? "error"})` }; }
  if (fingerprint(again) !== fingerprint(stat)) return { agent, action: "busy", target: file, reason: "changed while it was checked" };
  if (!on) return { agent, action: "would delete", target: file, reason: SWITCHED_OFF_REASON };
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
      // The server's id and the machine's record are asked for in this exact spelling, and the file lookups below fold case: an id in capitals would match a lower-case file the record says nothing about.
      if (uuid && sessionId !== sessionId.toLowerCase()) return [...other, { agent: "unknown", action: "refused", reason: "the id is not in lower case, so the files of the same uuid in lower case are not this id's" }];
      if (uuid && deps.claudeDirsUnreadable?.()) return [...other, { agent: "unknown", action: "busy", reason: "a Claude config dir on this machine cannot be read" }];
      const claude = uuid ? claudeCandidates(sessionId, deps.claudeConfigDirs()) : [];
      const codexHomes = uuid ? await codexIndexes() : null;
      const rollouts = (codexHomes?.indexes ?? []).flatMap((index) => (index.files.get(sessionId.toLowerCase()) ?? []).map((file) => ({ root: index.root, file })));
      const notes = codexHomes?.notes ?? [];
      if (!claude.length && !rollouts.length && !notes.length && !opencode) return other;
      if (claude.length || rollouts.length) {
        const unproven = unprovenOwner(sessionId, info, deps);
        if (unproven) return [...other, { agent: "unknown", ...unproven }];
      }
      if (await deps.isRunning(sessionId)) return [...other, { agent: "unknown", action: "busy", reason: "an agent for this session runs on this machine" }];
      const ctx: FileContext = { now: now(), cutoff: writeCutoff(info), sessionId, isHeld: deps.isHeld, isRunning: deps.isRunning, deletes: deps.deletes, recheck: () => unprovenOwner(sessionId, info, deps) };
      const outcomes: Outcome[] = [];
      for (const c of claude) {
        const outcome = "outcome" in c ? c.outcome : await removeFile(c.root, c.file, "claude", ctx);
        if (outcome) outcomes.push(outcome);
      }
      outcomes.push(...notes);
      for (const { root, file } of rollouts) outcomes.push((await removeFile(root, file, "codex", ctx)) ?? { agent: "codex", action: "none", target: file });
      if (opencode) {
        const outcome = await deleteOpencodeSession(sessionId, deps, ctx.now, RECENT_WRITE_MS, ctx.cutoff, () => unprovenOwner(sessionId, info, deps));
        if (outcome) outcomes.push(outcome);
      }
      return [...other, ...outcomes.filter((o) => o.action !== "none")];
    },
  };
}
