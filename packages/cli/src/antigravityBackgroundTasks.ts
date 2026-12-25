import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import type { OpenTaskKind } from "@codecast/shared/contracts";
import { antigravityDataDirFromTranscript } from "./antigravityPaths.js";
import type { OpenTaskInfo, OpenTaskTimes } from "./backgroundTaskScan.js";
import { SCAN_CHUNK_BYTES } from "./backgroundTaskScan.js";
import { countingSemaphore } from "./semaphore.js";
import { timeSyncFs } from "./slowSync.js";
import { readCompleteLinesSync, readIngestWindow } from "./transcriptWindow.js";

// Open background work in an Antigravity CLI (`agy`) session: subagents
// (`invoke_subagent`), background commands (`run_command` that went async),
// background workflows (`run_workflow`), and timers (`schedule`) that will
// wake the parent when they finish. While any is open, a finished parent turn
// is "waiting" with `open_tasks` populated (matching Claude's backgroundTaskScan),
// so the web/mobile inbox splits it into Working ("1 subagent · reviewing")
// instead of filing it under Needs You.
//
// Three sources cooperate:
//   1. Incremental scan of `transcript_full.jsonl` — gives the exact task/subagent
//      ids, descriptions (`Role`, `toolSummary`, `Task Description`), and commands.
//   2. `conversation_summaries.db` (`not_fully_idle` on the parent row and
//      `status`/`not_fully_idle`/`killed` on child subagent rows) — `agy`'s own
//      live truth. Confirms which subagents are still running and drains stale
//      transcript tasks once `agy` reports `not_fully_idle = 0` & `IDLE`.
//   3. Optional live tmux pane footer (`1 subagent · /agents`, `1 task(s) · /tasks`)
//      — positive backstop when a background primitive is running on screen even
//      before a DB refresh or transcript rule matches it.

export interface AntigravityPaneBackgroundWork {
  subagents: number;
  tasks: number;
}

/**
 * Antigravity CLI (`agy`) footer counts when the parent turn ended but
 * subagents or background tasks are still running inside the session:
 *   `? for shortcuts   ... auto · Gemini Neon · high · 1 subagent · /agents`
 *   `? for shortcuts   ... auto · Gemini Neon · high · 1 task(s) · /tasks`
 * Read strictly from the footer (the last few non-empty lines below any box
 * separator) so conversation prose quoting those words never matches.
 */
export function antigravityPaneBackgroundWork(paneContent: string): AntigravityPaneBackgroundWork {
  const lines = paneContent.split("\n");
  let start = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[─━]{20,}\s*$/.test(lines[i])) {
      start = i + 1;
      break;
    }
  }
  const footer = lines.slice(start).filter((l) => l.trim()).slice(-3);
  let subagents = 0;
  let tasks = 0;
  for (const line of footer) {
    const sub = line.match(/·\s*(\d+)\s+subagents?\s*·\s*\/agents\b/i);
    if (sub) subagents = Math.max(subagents, parseInt(sub[1], 10) || 0);
    const task = line.match(/·\s*(\d+)\s+task(?:\(s\)|s)?\s*·\s*\/tasks\b/i);
    if (task) tasks = Math.max(tasks, parseInt(task[1], 10) || 0);
  }
  return { subagents, tasks };
}

const PENDING_CALLS_MAX = 200;
const KNOWN_SUBAGENTS_MAX = 200;
const DB_SNAPSHOT_TTL_MS = 5_000;

const BG_TASK_START_RE = /(?:^|\n)Tool is running as a background task with task id:\s*([^\s\n]+)/;
const BG_TASK_DESC_RE = /(?:^|\n)Task Description:\s*([^\n]+)/;
const SUBAGENT_CREATED_RE = /(?:^|\n)Created the following subagent:\s*\{[\s\S]{0,600}?"conversationId"\s*:\s*"([0-9a-f-]+)"/i;
const SYSTEM_STOP_ALL_NOTICE = "[Notice] All your subagents and background tasks have been stopped";
const SYSTEM_MESSAGE_RE = /\[Message\][^\n]*?\bsender=([^\s\n]+)[^\n]*?\bcontent=([^\n]*)/g;
const TASK_TERMINAL_RE = /\b(?:finished|was cancell?ed|was killed|failed|exited|stopped|terminated|timed out|completed)\b/i;
const TASK_STILL_RUNNING_RE = /\bstill running\b/i;

const ACTIVE_CASCADE_STATUSES = new Set([
  "CASCADE_RUN_STATUS_RUNNING",
  "CASCADE_RUN_STATUS_BUSY",
  "CASCADE_RUN_STATUS_CANCELING",
]);

interface PendingAgyCall {
  name: string;
  args: Record<string, unknown>;
  toolUseId?: string;
}

export interface AntigravityDbChildState {
  id: string;
  active: boolean;
  killed: boolean;
  agentName?: string;
  title?: string;
}

export interface AntigravityDbSessionState {
  at: number;
  parentFound: boolean;
  parentStatus?: string;
  /** Undefined when the database schema has no `not_fully_idle` column (unknown is never treated as idle). */
  notFullyIdle: boolean | undefined;
  killed: boolean;
  children: Map<string, AntigravityDbChildState>;
}

function str(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function truthy(value: unknown): boolean {
  return value === true || (typeof value === "string" && value.toLowerCase() === "true");
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {}
  }
  return {};
}

function parseStringArray(raw: unknown): string[] {
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return []; }
  }
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function firstLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const line = text.split("\n").find((l) => l.trim());
  return line ? line.trim().slice(0, 200) : undefined;
}

function isErrorOrCanceled(status: unknown): boolean {
  const s = typeof status === "string" ? status.toUpperCase() : "";
  return s === "ERROR" || s === "CANCELED" || s === "CANCELLED";
}

function isRunningCascadeStatus(status: string | undefined): boolean {
  return !!status && ACTIVE_CASCADE_STATUSES.has(status);
}

export interface AntigravityScanMutableState {
  open: Set<string>;
  /** Open IsDaemon task ids skipped from `open` so DB/pane fallbacks don't re-add them. */
  openDaemons: Set<string>;
  openedAt: OpenTaskTimes;
  info: Map<string, OpenTaskInfo>;
  pendingCalls: PendingAgyCall[];
  knownSubagents: Map<string, OpenTaskInfo>;
}

function createEmptyScanState(): AntigravityScanMutableState {
  return {
    open: new Set<string>(),
    openDaemons: new Set<string>(),
    openedAt: new Map<string, number>(),
    info: new Map<string, OpenTaskInfo>(),
    pendingCalls: [],
    knownSubagents: new Map<string, OpenTaskInfo>(),
  };
}

/**
 * Scan one chunk of an Antigravity `transcript_full.jsonl` into `state`.
 * Pure and incremental: scanning a transcript in chunks produces the same
 * open set and metadata as scanning it whole.
 */
export function scanAntigravityOpenTasksInto(state: AntigravityScanMutableState, content: string): Set<string> {
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let row: {
      step_index?: unknown;
      type?: unknown;
      status?: unknown;
      created_at?: unknown;
      content?: unknown;
      tool_calls?: unknown;
    };
    try {
      row = JSON.parse(line);
    } catch {
      continue; // torn tail
    }
    if (!row || typeof row !== "object") continue;

    const lineAt = typeof row.created_at === "string" ? Date.parse(row.created_at) : NaN;
    const step = typeof row.step_index === "number" && Number.isSafeInteger(row.step_index) ? row.step_index : undefined;

    switch (row.type) {
      case "USER_INPUT":
      case "ERROR_MESSAGE": {
        state.pendingCalls.length = 0;
        break;
      }
      case "PLANNER_RESPONSE": {
        state.pendingCalls.length = 0;
        if (Array.isArray(row.tool_calls)) {
          row.tool_calls.forEach((raw, idx) => {
            const call = raw as { name?: unknown; args?: unknown } | null;
            const name = typeof call?.name === "string" ? call.name : "";
            if (!name) return;
            state.pendingCalls.push({
              name,
              args: parseArgs(call?.args),
              ...(step !== undefined ? { toolUseId: `agy-t${step}-${idx}` } : {}),
            });
          });
          if (state.pendingCalls.length > PENDING_CALLS_MAX) {
            state.pendingCalls.splice(0, state.pendingCalls.length - PENDING_CALLS_MAX);
          }
        }
        break;
      }
      case "GENERIC": {
        const call = state.pendingCalls.shift();
        if (isErrorOrCanceled(row.status)) break;
        const text = typeof row.content === "string" ? row.content : "";

        // 1. Background command / workflow / schedule
        const bgMatch = text.match(BG_TASK_START_RE);
        if (bgMatch) {
          const id = bgMatch[1].trim();
          // Daemon processes (dev servers, watchers) and daemon crons are not
          // work the agent is waiting on to finish its turn. Track their ids
          // separately so DB/pane fallbacks don't synthesize work for them.
          if (call && truthy(call.args.IsDaemon)) {
            state.openDaemons.add(id);
            break;
          }
          const descFromOutput = text.match(BG_TASK_DESC_RE)?.[1]?.trim();
          let kind: OpenTaskKind = "background";
          let description: string | undefined;
          let command: string | undefined;
          if (call?.name === "run_workflow") {
            kind = "workflow";
            description = str(call.args.Description) || descFromOutput || "workflow";
          } else if (call?.name === "run_command") {
            command = str(call.args.CommandLine);
            description = str(call.args.toolSummary) || descFromOutput || firstLine(command);
          } else if (call?.name === "schedule") {
            description = firstLine(str(call.args.Prompt)) || descFromOutput || "scheduled task";
          } else {
            description = descFromOutput;
          }
          state.open.add(id);
          if (Number.isFinite(lineAt)) state.openedAt.set(id, lineAt);
          state.info.set(id, {
            id,
            kind,
            ...(description ? { description: description.slice(0, 200) } : {}),
            ...(command ? { command } : {}),
            ...(Number.isFinite(lineAt) ? { started_at: lineAt, openedAt: lineAt } : {}),
            ...(call?.toolUseId ? { tool_use_id: call.toolUseId } : {}),
          });
          break;
        }

        // 2. Subagent launched via invoke_subagent
        const subMatch = text.match(SUBAGENT_CREATED_RE);
        if (subMatch) {
          const id = subMatch[1];
          const description = (call ? str(call.args.Role) || str(call.args.TypeName) : undefined) || "subagent";
          const entry: OpenTaskInfo = {
            id,
            kind: "agent",
            description: description.slice(0, 200),
            ...(Number.isFinite(lineAt) ? { started_at: lineAt, openedAt: lineAt } : {}),
            ...(call?.toolUseId ? { tool_use_id: call.toolUseId } : {}),
          };
          state.open.add(id);
          if (Number.isFinite(lineAt)) state.openedAt.set(id, lineAt);
          state.info.set(id, entry);
          state.knownSubagents.set(id, entry);
          if (state.knownSubagents.size > KNOWN_SUBAGENTS_MAX) {
            const oldest = state.knownSubagents.keys().next().value;
            if (oldest !== undefined) state.knownSubagents.delete(oldest);
          }
          break;
        }

        // 3. Explicit kill / follow-up message
        if (call?.name === "manage_task" && str(call.args.Action)?.toLowerCase() === "kill") {
          const taskId = str(call.args.TaskId);
          if (taskId) {
            state.open.delete(taskId);
            state.openDaemons.delete(taskId);
          }
          break;
        }
        if (call?.name === "manage_subagents") {
          const action = str(call.args.Action)?.toLowerCase();
          if (action === "kill_all") {
            for (const id of [...state.open]) {
              if (state.info.get(id)?.kind === "agent") state.open.delete(id);
            }
          } else if (action === "kill") {
            for (const cid of parseStringArray(call.args.ConversationIds)) {
              state.open.delete(cid);
            }
          }
          break;
        }
        if (call?.name === "send_message") {
          const recipient = str(call.args.Recipient);
          const known = recipient ? state.knownSubagents.get(recipient) : undefined;
          if (recipient && known) {
            state.open.add(recipient);
            if (Number.isFinite(lineAt)) state.openedAt.set(recipient, lineAt);
            state.info.set(recipient, {
              ...known,
              ...(Number.isFinite(lineAt) ? { started_at: lineAt, openedAt: lineAt } : {}),
            });
          }
        }
        break;
      }
      case "SYSTEM_MESSAGE": {
        const text = typeof row.content === "string" ? row.content : "";
        if (!text) break;
        if (text.includes(SYSTEM_STOP_ALL_NOTICE)) {
          state.open.clear();
          state.openDaemons.clear();
          break;
        }
        SYSTEM_MESSAGE_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = SYSTEM_MESSAGE_RE.exec(text)) !== null) {
          const sender = m[1];
          const body = m[2] ?? "";
          if (state.openDaemons.has(sender)) {
            if (TASK_TERMINAL_RE.test(body) && !TASK_STILL_RUNNING_RE.test(body)) {
              state.openDaemons.delete(sender);
            }
            continue;
          }
          if (!state.open.has(sender)) continue;
          const entry = state.info.get(sender);
          if (entry?.kind === "agent") {
            // Subagent sent its reply / blocked message to the parent.
            state.open.delete(sender);
          } else {
            // Background task notification: close on terminal notices, keep open
            // on NotificationTimeoutSeconds interim "still running" reminders.
            if (TASK_TERMINAL_RE.test(body) && !TASK_STILL_RUNNING_RE.test(body)) {
              state.open.delete(sender);
            }
          }
        }
        break;
      }
      default:
        break;
    }
  }
  return state.open;
}

/** Pure whole-content scan (convenience for tests and one-off callers). */
export function scanAntigravityOpenTasks(content: string): OpenTaskInfo[] {
  const state = createEmptyScanState();
  scanAntigravityOpenTasksInto(state, content);
  return [...state.open].map((id) => state.info.get(id) ?? { id, kind: "background" });
}

/** True when the last parseable step in an Antigravity transcript tail was
 *  canceled by the user (status CANCELED/CANCELLED), matching Claude's
 *  `transcriptTailEndsInterrupted` so a canceled turn always settles idle. */
export function antigravityTranscriptTailCanceled(tailContent: string): boolean {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const row = JSON.parse(line) as { status?: unknown };
      if (!row || typeof row !== "object") continue;
      const s = typeof row.status === "string" ? row.status.toUpperCase() : "";
      return s === "CANCELED" || s === "CANCELLED";
    } catch {
      continue;
    }
  }
  return false;
}

// ---- Incremental transcript scan cache -------------------------------------

interface AgyOpenTaskCacheEntry extends AntigravityScanMutableState {
  offset: number;
  sessionId?: string;
}

const agyScanCache = new Map<string, AgyOpenTaskCacheEntry>();
const agyPrimeSlots = countingSemaphore(4);

function agyScanState(transcriptPath: string, size: number, sessionId?: string): AgyOpenTaskCacheEntry {
  let entry = agyScanCache.get(transcriptPath);
  if (entry && (entry.offset > size || entry.sessionId !== sessionId)) entry = undefined;
  if (!entry) entry = { ...createEmptyScanState(), offset: 0, sessionId };
  return entry;
}

function consumeAgyChunk(entry: AgyOpenTaskCacheEntry, content: string, bytesConsumed: number): void {
  scanAntigravityOpenTasksInto(entry, content);
  entry.offset += bytesConsumed;
}

// `notBefore` is the restart fence (60s slack, matching Claude's
// openBackgroundTasks): by default each `agy` client runs its own embedded
// language server, so tasks armed before the current process started died with
// the prior process even though agy writes its stop notice only on the next
// user turn. Active child rows in conversation_summaries.db still survive via
// reconcileAntigravityOpenTasks when running against an optional shared server.
export function openAntigravityBackgroundTasks(transcriptPath: string, sessionId?: string, notBefore?: number): OpenTaskInfo[] {
  try {
    const size = fs.statSync(transcriptPath).size;
    const entry = agyScanState(transcriptPath, size, sessionId);
    if (size > entry.offset) {
      timeSyncFs("openAntigravityBackgroundTasks", transcriptPath, () => {
        const fd = fs.openSync(transcriptPath, "r");
        const buffer = Buffer.allocUnsafe(Math.min(SCAN_CHUNK_BYTES, size - entry.offset));
        try {
          while (entry.offset < size) {
            const { content, bytesConsumed } = readCompleteLinesSync(fd, entry.offset, size - entry.offset, { step: SCAN_CHUNK_BYTES, buffer });
            if (!bytesConsumed) break;
            consumeAgyChunk(entry, content, bytesConsumed);
          }
        } finally {
          fs.closeSync(fd);
        }
      });
      agyScanCache.set(transcriptPath, entry);
    }
    const infoFor = (id: string): OpenTaskInfo => entry.info.get(id) ?? { id, kind: "background" };
    if (notBefore === undefined) return [...entry.open].map(infoFor);
    const fence = notBefore - 60_000;
    return [...entry.open].filter((id) => {
      const at = entry.openedAt.get(id);
      return at === undefined || at >= fence;
    }).map(infoFor);
  } catch {
    return [];
  }
}

// ---- Live conversation_summaries.db state cache ----------------------------

const dbStateCache = new Map<string, AntigravityDbSessionState>();
const dbRefreshInFlight = new Map<string, Promise<AntigravityDbSessionState | undefined>>();

function readAntigravityDbStateFrom(dbFile: string, sessionId: string, writable: boolean, now = Date.now()): AntigravityDbSessionState | undefined {
  const db = new Database(dbFile, writable ? {} : { readonly: true });
  try {
    const cols = new Set(
      (db.query("PRAGMA table_info(conversation_summaries)").all() as Array<{ name?: string }>)
        .map((r) => r.name)
        .filter((n): n is string => typeof n === "string"),
    );
    if (!cols.has("conversation_id") || !cols.has("status")) return undefined;

    const hasNotFullyIdle = cols.has("not_fully_idle");
    const parentCols = [
      "status",
      ...(hasNotFullyIdle ? ["not_fully_idle"] : []),
      ...(cols.has("killed") ? ["killed"] : []),
    ].join(", ");
    const parentRow = db
      .query(`SELECT ${parentCols} FROM conversation_summaries WHERE conversation_id = ?`)
      .get(sessionId) as { status?: unknown; not_fully_idle?: unknown; killed?: unknown } | null;

    const children = new Map<string, AntigravityDbChildState>();
    const hasParentCol = cols.has("parent_conversation_id");
    const hasSpawnerCol = cols.has("spawner_conversation_id");
    if (hasParentCol || hasSpawnerCol) {
      const whereParts: string[] = [];
      const params: string[] = [];
      if (hasParentCol) { whereParts.push("parent_conversation_id = ?"); params.push(sessionId); }
      if (hasSpawnerCol) { whereParts.push("spawner_conversation_id = ?"); params.push(sessionId); }
      const childCols = [
        "conversation_id",
        "status",
        ...(cols.has("not_fully_idle") ? ["not_fully_idle"] : []),
        ...(cols.has("killed") ? ["killed"] : []),
        ...(cols.has("agent_name") ? ["agent_name"] : []),
        ...(cols.has("title") ? ["title"] : []),
      ].join(", ");
      const childRows = db
        .query(`SELECT ${childCols} FROM conversation_summaries WHERE ${whereParts.join(" OR ")}`)
        .all(...params) as Array<{
          conversation_id?: unknown;
          status?: unknown;
          not_fully_idle?: unknown;
          killed?: unknown;
          agent_name?: unknown;
          title?: unknown;
        }>;
      for (const r of childRows) {
        const cid = typeof r.conversation_id === "string" ? r.conversation_id : "";
        if (!cid) continue;
        const st = typeof r.status === "string" ? r.status : "";
        const nfi = Number(r.not_fully_idle ?? 0) !== 0;
        const killed = Number(r.killed ?? 0) !== 0;
        children.set(cid, {
          id: cid,
          active: !killed && (nfi || isRunningCascadeStatus(st)),
          killed,
          agentName: typeof r.agent_name === "string" && r.agent_name.trim() ? r.agent_name.trim() : undefined,
          title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : undefined,
        });
      }
    }

    const parentStatus = typeof parentRow?.status === "string" ? parentRow.status : undefined;
    const parentNotFullyIdle = parentRow && hasNotFullyIdle ? Number(parentRow.not_fully_idle ?? 0) !== 0 : undefined;
    const parentKilled = parentRow ? Number(parentRow.killed ?? 0) !== 0 : false;
    return {
      at: now,
      parentFound: !!parentRow,
      parentStatus,
      notFullyIdle: parentNotFullyIdle,
      killed: parentKilled,
      children,
    };
  } finally {
    db.close();
  }
}

/**
 * Read one Antigravity session's live state from `conversation_summaries.db`.
 * Tries a direct read-only open first (<5ms when `-shm` exists beside the WAL);
 * falls back to an off-the-loop temp copy when SQLite refuses a readonly WAL
 * open without `-shm` (same pattern as workers/ingestDatabase.ts).
 */
export async function readAntigravityDbStateAsync(dbFile: string, sessionId: string): Promise<AntigravityDbSessionState | undefined> {
  if (!fs.existsSync(dbFile)) return undefined;
  try {
    return readAntigravityDbStateFrom(dbFile, sessionId, false);
  } catch (error) {
    if (!/unable to open database file|SQLITE_CANTOPEN/i.test(String(error))) return undefined;
  }
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agy-live-"));
  try {
    const copy = path.join(dir, "conversation_summaries.db");
    await fs.promises.copyFile(dbFile, copy);
    await fs.promises.copyFile(`${dbFile}-wal`, `${copy}-wal`).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
    return readAntigravityDbStateFrom(copy, sessionId, true);
  } catch {
    return undefined;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function refreshAntigravityDbState(
  transcriptPath: string,
  sessionId: string,
  opts?: { fresh?: boolean },
): Promise<AntigravityDbSessionState | undefined> {
  const dataDir = antigravityDataDirFromTranscript(transcriptPath);
  if (!dataDir) return undefined;
  const dbFile = path.join(dataDir, "conversation_summaries.db");
  const key = `${dbFile}\0${sessionId}`;
  const cached = dbStateCache.get(key);
  if (!opts?.fresh && cached && Date.now() - cached.at < DB_SNAPSHOT_TTL_MS) return cached;
  const existing = dbRefreshInFlight.get(key);
  if (existing && !opts?.fresh) return existing;
  const run = readAntigravityDbStateAsync(dbFile, sessionId).then((state) => {
    if (state) {
      if (dbStateCache.size >= 512) dbStateCache.delete(dbStateCache.keys().next().value!);
      dbStateCache.set(key, state);
    }
    return state;
  }).finally(() => {
    if (dbRefreshInFlight.get(key) === run) dbRefreshInFlight.delete(key);
  });
  dbRefreshInFlight.set(key, run);
  return run;
}

function cachedAntigravityDbState(transcriptPath: string, sessionId: string): AntigravityDbSessionState | undefined {
  const dataDir = antigravityDataDirFromTranscript(transcriptPath);
  if (!dataDir) return undefined;
  const dbFile = path.join(dataDir, "conversation_summaries.db");
  const key = `${dbFile}\0${sessionId}`;
  const cached = dbStateCache.get(key);
  if (cached && Date.now() - cached.at < DB_SNAPSHOT_TTL_MS) return cached;
  // Best-effort fast read-only open when cache is cold (no WAL copy on the sync loop).
  if (fs.existsSync(dbFile)) {
    try {
      const state = readAntigravityDbStateFrom(dbFile, sessionId, false);
      if (state) {
        if (dbStateCache.size >= 512) dbStateCache.delete(dbStateCache.keys().next().value!);
        dbStateCache.set(key, state);
        return state;
      }
    } catch {
      // Fall back to cached (if any) and schedule an async refresh for next tick.
      void refreshAntigravityDbState(transcriptPath, sessionId).catch(() => {});
    }
  }
  return cached;
}

/**
 * Prime the incremental transcript scan AND refresh `conversation_summaries.db`
 * off the event loop before a synchronous settle verdict or pane reconcile.
 */
export async function primeAntigravityOpenTaskScan(
  transcriptPath: string,
  sessionId: string,
  opts?: { front?: boolean; fresh?: boolean },
): Promise<void> {
  const dbPromise = refreshAntigravityDbState(transcriptPath, sessionId, { fresh: opts?.fresh }).catch(() => undefined);
  try {
    const size = (await fs.promises.stat(transcriptPath)).size;
    const entry = agyScanState(transcriptPath, size, sessionId);
    agyScanCache.set(transcriptPath, entry);
    if (entry.offset < size) {
      await agyPrimeSlots.run(() => primeAgyScanNow(transcriptPath, entry, size), opts);
    }
  } catch {
    // unreadable transcript -> DB/pane still speak if present
  }
  await dbPromise;
}

async function primeAgyScanNow(transcriptPath: string, entry: AgyOpenTaskCacheEntry, size: number): Promise<void> {
  try {
    while (entry.offset < size) {
      const at = entry.offset;
      const { content, bytesConsumed } = await readIngestWindow(transcriptPath, at, size - at, { step: SCAN_CHUNK_BYTES });
      if (agyScanCache.get(transcriptPath) !== entry) return;
      if (entry.offset !== at) continue;
      if (!bytesConsumed) break;
      consumeAgyChunk(entry, content, bytesConsumed);
      await new Promise((resolve) => setImmediate(resolve));
    }
  } catch {
    // unreadable transcript
  }
}

// ---- Pure reconciliation across transcript + DB + live pane ----------------

/**
 * Combine the transcript scanner's open tasks with `conversation_summaries.db`
 * live state and an optional live tmux pane footer hint.
 */
export function reconcileAntigravityOpenTasks(
  scanned: OpenTaskInfo[],
  knownSubagents: ReadonlyMap<string, OpenTaskInfo>,
  dbState: AntigravityDbSessionState | undefined,
  paneWork?: AntigravityPaneBackgroundWork | null,
  openDaemonCount = 0,
): OpenTaskInfo[] {
  const paneSubagents = paneWork?.subagents ?? 0;
  const paneNonDaemonTasks = Math.max(0, (paneWork?.tasks ?? 0) - openDaemonCount);
  const paneHasSubagents = paneSubagents > 0;
  const paneHasTasks = paneNonDaemonTasks > 0;
  const paneHasWork = paneHasSubagents || paneHasTasks;

  const byId = new Map<string, OpenTaskInfo>();
  for (const t of scanned) byId.set(t.id, t);

  if (dbState?.parentFound) {
    if (dbState.killed) return [];
    const parentFullyIdle = dbState.notFullyIdle === false && !isRunningCascadeStatus(dbState.parentStatus);
    const anyActiveChild = [...dbState.children.values()].some((c) => c.active);

    if (parentFullyIdle && !anyActiveChild && !paneHasWork) {
      // agy itself reports fully idle and no active child subagents: any task
      // still open in the transcript died or finished without a matching notice.
      return [];
    }

    // Reconcile subagent rows against DB child statuses.
    for (const [id, task] of [...byId]) {
      if (task.kind !== "agent") continue;
      const child = dbState.children.get(id);
      if (child && !child.active) byId.delete(id);
    }
    for (const child of dbState.children.values()) {
      if (!child.active) continue;
      if (!byId.has(child.id)) {
        const known = knownSubagents.get(child.id);
        byId.set(child.id, known ?? {
          id: child.id,
          kind: "agent",
          description: child.agentName || child.title || "subagent",
        });
      }
    }

    // Parent itself is IDLE yet still marks not_fully_idle=1, and neither the
    // transcript nor child rows identified a specific task. Do NOT invent work
    // while parentStatus is still RUNNING: during agy's Stop hook the DB row
    // stays RUNNING / not_fully_idle=1 until ~100ms after the hook returns, so
    // an ordinary finished turn would otherwise settle "waiting" with agy-bg.
    // If skipped IsDaemon processes explain not_fully_idle, do not invent work.
    if (
      dbState.notFullyIdle === true &&
      !isRunningCascadeStatus(dbState.parentStatus) &&
      byId.size === 0 &&
      !paneHasWork &&
      openDaemonCount === 0
    ) {
      byId.set("agy-bg", { id: "agy-bg", kind: "background", description: "background work" });
    }
  }

  // Positive backstop from live tmux pane footer (`1 subagent · /agents`, `1 task(s) · /tasks`).
  if (paneHasSubagents) {
    const agentCount = [...byId.values()].filter((t) => t.kind === "agent").length;
    for (let i = agentCount; i < paneSubagents; i++) {
      const id = i === 0 ? "agy-pane-subagent" : `agy-pane-subagent-${i + 1}`;
      byId.set(id, { id, kind: "agent", description: "subagent" });
    }
  }
  if (paneHasTasks) {
    const taskCount = [...byId.values()].filter((t) => t.kind !== "agent").length;
    for (let i = taskCount; i < paneNonDaemonTasks; i++) {
      const id = i === 0 ? "agy-pane-task" : `agy-pane-task-${i + 1}`;
      byId.set(id, { id, kind: "background", description: "background task" });
    }
  }

  return [...byId.values()];
}

/**
 * The daemon's synchronous settle entry point for Antigravity sessions
 * (parallel to Claude's `verifiedOpenTasks`). Reads the incremental transcript
 * cache, cross-checks `conversation_summaries.db`, and honors any live pane
 * footer indicator (`N subagent · /agents`, `N task(s) · /tasks`).
 */
export function verifiedAntigravityOpenTasks(
  transcriptPath: string | undefined,
  sessionId: string,
  paneContent?: string,
  notBefore?: number,
): OpenTaskInfo[] {
  const paneWork = paneContent ? antigravityPaneBackgroundWork(paneContent) : null;
  if (!transcriptPath) {
    return reconcileAntigravityOpenTasks([], new Map(), undefined, paneWork);
  }
  const scanned = openAntigravityBackgroundTasks(transcriptPath, sessionId, notBefore);
  const entry = agyScanCache.get(transcriptPath);
  const knownSubagents = entry?.knownSubagents ?? new Map<string, OpenTaskInfo>();
  const openDaemonCount = entry?.openDaemons.size ?? 0;
  const dbState = cachedAntigravityDbState(transcriptPath, sessionId);
  return reconcileAntigravityOpenTasks(scanned, knownSubagents, dbState, paneWork, openDaemonCount);
}

export function resetAntigravityOpenTaskCacheForTests(): void {
  agyScanCache.clear();
  dbStateCache.clear();
  dbRefreshInFlight.clear();
}
