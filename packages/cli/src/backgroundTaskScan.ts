import * as fs from "fs";
import type { OpenTaskReport } from "@codecast/shared/contracts";
import { openTaskStart } from "./backgroundTaskStart.js";
import { countingSemaphore } from "./semaphore.js";
import { timeSyncFs } from "./slowSync.js";
import { readCompleteLinesSync, readIngestWindow } from "./transcriptWindow.js";

// Open background work in a Claude JSONL transcript: tasks the harness started
// (run_in_background Bash, a command moved to the background on timeout, a
// Monitor, a Workflow run) that have not yet reached a terminal state. While any is open, the
// harness re-invokes the agent when it finishes — so a turn that ended with an
// open task is "waiting" (an active substate), not idle/needs-input.
//
// Opens come from tool_result text (the id is only ever surfaced there);
// closes come from:
//   - a <task-notification> carrying a <status> tag. Terminal notifications
//     (completed/failed/stopped) always carry one; Monitor interim event
//     notifications carry none and must NOT close the task. Delivery shapes
//     vary: a plain user message, a queue-operation "remove" (top-level
//     content), or an attachment (prompt) — an enqueue alone is not delivery.
//   - a TaskStop tool_use (the agent tore the task down; no notification comes).
// Lines are scoped to `currentSessionId` when given: a resumed session's file
// replays prior-run history verbatim (original sessionId preserved per line),
// and those runs' tasks died with their process — counting them would latch a
// phantom "waiting".
export function scanOpenBackgroundTasks(content: string, currentSessionId?: string): Set<string> {
  return scanOpenBackgroundTasksInto(new Set<string>(), content, currentSessionId);
}

// When each open task was armed (ms), keyed by task id — the restart fence's
// input. A background task is a child of the agent process that started it;
// when that process is replaced (crash, kill, account switch, `claude
// --resume`) the task dies with it and no terminal notification is ever
// written, so its start line would keep the session "waiting" forever (the
// 1h decay merely rate-limits the lie). Same rule the web's monitor rows apply
// (monitorRows.effectiveMonitorStatus over agent_started_at).
export type OpenTaskTimes = Map<string, number>;

// The scanner core, threading an existing `open` set so a caller that already
// scanned the first N bytes can feed it only the bytes after N. Open/close are
// order-dependent but purely sequential (a task opens on its start line and
// closes on a later notification/TaskStop line), so scanning the file in two
// halves against the same set gives the same answer as scanning it whole.
// The harness's own "this is now a background task" results, anchored to the
// START of the tool_result: the harness always leads with them, and an
// unanchored scan also fired on a foreground command whose OUTPUT quoted one (an
// agent grepping a transcript for these phrases parked its own session in
// "waiting" on a task id nothing would ever close). Same rule as the web's
// monitorRows scanner.
export function openTaskStartId(text: string): string | undefined {
  return openTaskStart(text)?.id;
}

// What the scanner knows about one open task: the shared report shape (what
// gets published) plus the tool call that armed it. `command` is the FULL
// script here — the process check needs it — and is cut to its first line
// only when reported.
export type OpenTaskInfo = OpenTaskReport & { openedAt?: number };

// The tool_use blocks that can arm a task, remembered until their result lands
// (a result always follows its call closely) so the start result can be joined
// to the description/command the agent gave. Bounded: a call whose result was
// lost (an interrupted turn) must not leak forever.
export type PendingTaskCall = { name: string; description?: string; command?: string };
const PENDING_TASK_CALLS_MAX = 200;
const TASK_ARMING_TOOLS = new Set(["Bash", "Monitor", "Workflow", "Agent"]);

export function scanOpenBackgroundTasksInto(
  open: Set<string>,
  content: string,
  currentSessionId?: string,
  openedAt?: OpenTaskTimes,
  info?: Map<string, OpenTaskInfo>,
  pendingCalls?: Map<string, PendingTaskCall>,
): Set<string> {
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let d: {
      type?: string;
      sessionId?: string;
      timestamp?: string;
      operation?: string;
      content?: unknown;
      attachment?: { prompt?: unknown; hookName?: unknown };
      message?: { role?: string; content?: unknown };
      toolUseResult?: unknown;
    };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (mid-write tail) -> skip
    }
    if (currentSessionId && d.sessionId && d.sessionId !== currentSessionId) continue;
    const lineAt = d.timestamp ? Date.parse(d.timestamp) : NaN;
    // A notification that arrives while the agent is mid-turn is recorded as a
    // queue-operation (top-level content) and an attachment (prompt), never as
    // a plain user message — close on the delivered forms. "remove" = dequeued
    // for delivery; an enqueue alone is left open (the wake hasn't happened
    // yet, so the session is still the harness's move).
    if (d.type === "queue-operation") {
      if (d.operation === "remove" && typeof d.content === "string") closeNotifiedTasks(d.content, open);
      continue;
    }
    if (d.type === "attachment") {
      const prompt = d.attachment?.prompt;
      if (typeof prompt === "string") closeNotifiedTasks(prompt, open);
      // A new agent process starts here: the harness records its SessionStart
      // hooks on startup and on every resume (not on compaction, which keeps
      // the process). Each task still open was a child of an earlier process
      // and died with it, unnoticed. The restart fence (notBefore) drops them
      // too, but only while the daemon still holds the process's start, which
      // it forgets once the process is gone. So the watchdog, which only sees
      // dead processes, revived a dormant session on every exit for ten days
      // over a Monitor that had died on Oct 22 (jx71nrj).
      else if (d.attachment?.hookName === "SessionStart:startup" || d.attachment?.hookName === "SessionStart:resume") {
        for (const id of open) { openedAt?.delete(id); info?.delete(id); }
        open.clear();
      }
      continue;
    }
    if (d.type !== "user" && d.type !== "assistant") continue;
    const blocks = d.message?.content;
    const surface = typeof blocks === "string" ? blocks : "";
    if (!Array.isArray(blocks)) {
      closeNotifiedTasks(surface, open);
      continue;
    }
    const soleResult = blocks.filter((b) => (b as { type?: string } | null)?.type === "tool_result").length === 1;
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      const block = b as { type?: string; id?: string; name?: string; input?: unknown; content?: unknown; text?: string; tool_use_id?: string };
      if (block.type === "text" && block.text) {
        closeNotifiedTasks(block.text, open);
      } else if (block.type === "tool_result") {
        const text = typeof block.content === "string"
          ? block.content
          : Array.isArray(block.content)
            ? block.content.map((c) => (c && typeof c === "object" ? String((c as { text?: unknown }).text ?? "") : "")).join(" ")
            : "";
        const started = openTaskStart(text, soleResult ? d.toolUseResult : undefined);
        const call = block.tool_use_id && pendingCalls ? pendingCalls.get(block.tool_use_id) : undefined;
        if (block.tool_use_id) pendingCalls?.delete(block.tool_use_id);
        if (started) {
          open.add(started.id);
          if (openedAt && Number.isFinite(lineAt)) openedAt.set(started.id, lineAt);
          info?.set(started.id, {
            id: started.id,
            kind: started.kind,
            ...(call?.description ? { description: call.description } : {}),
            ...(call?.command ? { command: call.command } : {}),
            ...(Number.isFinite(lineAt) ? { started_at: lineAt, openedAt: lineAt } : {}),
            ...(block.tool_use_id ? { tool_use_id: block.tool_use_id } : {}),
          });
        }
      } else if (block.type === "tool_use" && block.name === "TaskStop") {
        const taskId = (block.input as { task_id?: unknown } | undefined)?.task_id;
        if (typeof taskId === "string") open.delete(taskId);
      } else if (block.type === "tool_use" && block.id && block.name && TASK_ARMING_TOOLS.has(block.name) && pendingCalls) {
        const input = (block.input ?? {}) as { description?: unknown; command?: unknown };
        pendingCalls.set(block.id, {
          name: block.name,
          ...(typeof input.description === "string" ? { description: input.description } : {}),
          ...(typeof input.command === "string" ? { command: input.command } : {}),
        });
        if (pendingCalls.size > PENDING_TASK_CALLS_MAX) {
          const oldest = pendingCalls.keys().next().value;
          if (oldest !== undefined) pendingCalls.delete(oldest);
        }
      }
    }
  }
  return open;
}

// One notification can carry SEVERAL <task-id> tags (the harness batches an
// orphan sweep into a single <status>stopped</status> notification) — close
// every id it names, but only when a <status> tag marks it terminal (Monitor
// interim events carry no status and must not close their task).
function closeNotifiedTasks(text: string, open: Set<string>): void {
  if (!text.includes("<task-notification>")) return;
  if (!/<status>[^<]+<\/status>/.test(text)) return;
  for (const m of text.matchAll(/<task-id>([^<]+)<\/task-id>/g)) open.delete(m[1]);
}

// Incremental wrapper for scanOpenBackgroundTasks. Turn-end and reconcile both
// consult it, and reconcile runs on every heartbeat. The old version cached by
// file size and re-read the WHOLE transcript on any size change — but the very
// sessions this is called for ("waiting" on background work) are the ones whose
// transcript grows on every tick, so the cache never hit and each heartbeat
// re-materialized a multi-MB file as a JS string (+ its split() array). Measured
// 2026-08-15: one 31MB transcript = +140MB RSS per scan; several live sessions
// pushed daemon phys_footprint to a 934MB peak. JSONL is append-only, so keep the
// scanner's `open` set plus the byte offset consumed and scan only the new
// bytes — same verdict, O(delta) memory. The offset only advances past complete
// lines, so a half-written tail is re-read (not skipped) on the next call. A
// shrink (rotation/rewrite) resets to a full scan.
export const SCAN_CHUNK_BYTES = 4 * 1024 * 1024;
type OpenTaskScanState = {
  offset: number;
  open: Set<string>;
  openedAt: OpenTaskTimes;
  info: Map<string, OpenTaskInfo>;
  pendingCalls: Map<string, PendingTaskCall>;
  sessionId?: string;
};
const openTaskScanCache = new Map<string, OpenTaskScanState>();
/** How far the open task scan has read a transcript (tests and diagnostics). */
export function openTaskScanOffset(transcriptPath: string): number | undefined {
  return openTaskScanCache.get(transcriptPath)?.offset;
}
// `notBefore` is the restart fence: a task armed before it belongs to a
// replaced agent process and is dead however open the transcript says it is
// (see OpenTaskTimes). Callers pass the agent's process start when known.
export function openBackgroundTaskIds(transcriptPath: string, sessionId?: string, notBefore?: number): string[] {
  return openBackgroundTasks(transcriptPath, sessionId, notBefore).map((t) => t.id);
}

// The open tasks with what the scanner knows about each (see OpenTaskInfo) —
// the transcript's claim, fenced by process generation but NOT yet checked
// against live processes (verifiedOpenTasks does that).
// The scan state for a transcript, reset when the file shrank or the session
// changed. Shared by the sync scan and the async prime so both advance the
// same offset.
function openTaskScanState(transcriptPath: string, size: number, sessionId?: string): OpenTaskScanState {
  let state = openTaskScanCache.get(transcriptPath);
  if (state && (state.offset > size || state.sessionId !== sessionId)) state = undefined;
  if (!state) state = { offset: 0, open: new Set<string>(), openedAt: new Map<string, number>(), info: new Map(), pendingCalls: new Map(), sessionId };
  return state;
}

function consumeOpenTaskChunk(state: OpenTaskScanState, content: string, bytesConsumed: number): void {
  scanOpenBackgroundTasksInto(state.open, content, state.sessionId, state.openedAt, state.info, state.pendingCalls);
  state.offset += bytesConsumed;
}

/**
 * Scan a transcript's unscanned bytes for open tasks off the loop, one
 * SCAN_CHUNK_BYTES window per step with a yield between. The heartbeat
 * maintenance path awaits this before the synchronous scan, so the sync scan
 * (which hook paths must keep, they cannot await) only ever covers the delta
 * since the last prime instead of a whole transcript after a restart.
 */
// At most this many transcripts prime at once: each chunk in flight is one
// SCAN_CHUNK_BYTES buffer plus its decoded string, and the warm restart scan
// asks for every recovered session in one tick.
const openTaskPrimeSlots = countingSemaphore(4);
export async function primeOpenTaskScan(transcriptPath: string, sessionId?: string, opts?: { front?: boolean }): Promise<void> {
  try {
    const size = (await fs.promises.stat(transcriptPath)).size;
    const state = openTaskScanState(transcriptPath, size, sessionId);
    // Cached before the first read, so a synchronous scan that lands while a
    // read is in flight shares this state instead of building its own.
    openTaskScanCache.set(transcriptPath, state);
    // The slot is only for the read. A primed transcript (one stat of work)
    // must not queue behind the fleet's whole transcript reads: after a
    // restart every recovered session is queued at once, and the prompt
    // checks and question card path await a prime before they capture.
    if (state.offset >= size) return;
    await openTaskPrimeSlots.run(() => primeOpenTaskScanNow(transcriptPath, state, size), opts);
  } catch {
    // unreadable transcript: the sync scan makes the same (empty) claim
  }
}
async function primeOpenTaskScanNow(transcriptPath: string, state: OpenTaskScanState, size: number): Promise<void> {
  try {
    while (state.offset < size) {
      const at = state.offset;
      const { content, bytesConsumed } = await readIngestWindow(transcriptPath, at, size - at, { step: SCAN_CHUNK_BYTES });
      // A hook path scanned synchronously during the read: it replaced the
      // state or moved the offset past this chunk, so the chunk is already
      // covered. Applying it again replayed its lines after later ones (a
      // task closed later came back open) and left the offset past EOF,
      // which the next sync scan read as a shrink and rescanned in full.
      if (openTaskScanCache.get(transcriptPath) !== state) return;
      if (state.offset !== at) continue;
      if (!bytesConsumed) break; // torn trailing line at EOF
      consumeOpenTaskChunk(state, content, bytesConsumed);
      await new Promise((resolve) => setImmediate(resolve));
    }
  } catch {
    // unreadable transcript: the sync scan makes the same (empty) claim
  }
}

export function openBackgroundTasks(transcriptPath: string, sessionId?: string, notBefore?: number): OpenTaskInfo[] {
  try {
    const size = fs.statSync(transcriptPath).size;
    const state = openTaskScanState(transcriptPath, size, sessionId);
    if (size > state.offset) {
      // Chunked, not one read of (size - offset): the FIRST scan of a session
      // covers the whole transcript, and at boot the daemon first-scans every
      // waiting session back to back — one-shot reads made that a ~500MB burst.
      // A window caps per-scan memory at SCAN_CHUNK_BYTES regardless of file
      // size, and a line longer than the window grows it one window at a time
      // (readCompleteLinesSync), never to the whole remaining file. Each pass
      // consumes only complete lines; the partial tail is re-read next call.
      timeSyncFs("openBackgroundTasks", transcriptPath, () => {
        const fd = fs.openSync(transcriptPath, "r");
        // One buffer for every window of this scan, not one per window.
        const buffer = Buffer.allocUnsafe(Math.min(SCAN_CHUNK_BYTES, size - state.offset));
        try {
          while (state.offset < size) {
            const { content, bytesConsumed } = readCompleteLinesSync(fd, state.offset, size - state.offset, { step: SCAN_CHUNK_BYTES, buffer });
            if (!bytesConsumed) break; // torn trailing line at EOF -> defer to next call
            consumeOpenTaskChunk(state, content, bytesConsumed);
          }
        } finally {
          fs.closeSync(fd);
        }
      });
      openTaskScanCache.set(transcriptPath, state);
    }
    const infoFor = (id: string): OpenTaskInfo => state!.info.get(id) ?? { id, kind: "background" };
    if (notBefore === undefined) return [...state.open].map(infoFor);
    // 60s of slack: the process start comes from ps etime (1s resolution) and
    // the transcript stamps come from the agent's own clock.
    const fence = notBefore - 60_000;
    return [...state.open].filter((id) => {
      const at = state!.openedAt.get(id);
      return at === undefined || at >= fence;
    }).map(infoFor);
  } catch {
    return []; // unreadable transcript -> no claim of open work
  }
}
