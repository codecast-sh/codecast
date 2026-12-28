// Turns a machine opened (another session's message, a trigger, a worker's
// report) that the agent passed on (`[pass]`, shared passReply). Each folds
// from its wake to its pass, and passed turns in a row share one gray line on
// the first wake. Pure, so web's timeline and the phone's transcript agree.
// Relative imports only: the phone uses this too.
import { isPassReply, parseScheduledTask } from "@codecast/shared/contracts";
import { isCleanVisibleToolCall, isSayToolCall, stripSystemTags } from "../components/conversation/classify";
import type { Message, TimelineItem, ToolCall, UserMessageKind } from "../components/conversation/types";

/** Who woke the agent: a session by its id, or a plain name. */
export type PassSender = { sessionId?: string; name: string };

export type PassRun = {
  /** Its first wake, or the pass itself when the turn has to stay on screen. The line is drawn on this row. */
  head: string;
  senders: PassSender[];
  /** How many wakes it holds. */
  count: number;
  /** When the last of them was passed on. */
  at: number;
};

export type PassRuns = {
  runs: Map<string, PassRun>;
  /** Every row of a run, its head included, to that head. */
  headOf: Map<string, string>;
  /** The `[pass]` replies, which never draw as text. */
  replies: Set<string>;
};

export const NO_PASS_RUNS: PassRuns = { runs: new Map(), headOf: new Map(), replies: new Set() };

const WAKE_KINDS = new Set<UserMessageKind["kind"]>(["session_message", "scheduled_task", "task_notification", "teammate_events", "task_wait"]);
// User rows that draw nothing and open no turn: they never break a run.
const SILENT_KINDS = new Set<UserMessageKind["kind"]>(["tool_results_only", "noise", "empty", "poll_response"]);

function sendersOf(msg: Message, kind: UserMessageKind): PassSender[] {
  if (kind.kind === "session_message") {
    return [kind.variant === "agent" ? { name: kind.from } : { sessionId: kind.from === "unknown" ? undefined : kind.from, name: kind.name || kind.from }];
  }
  if (kind.kind === "scheduled_task") {
    const frame = parseScheduledTask(msg.content);
    if (frame?.workers?.length) return frame.workers.map((w) => ({ sessionId: w.short_id, name: w.title || w.short_id }));
    return [{ name: frame?.title || "Trigger" }];
  }
  return [{ name: kind.kind === "teammate_events" ? "Teammate" : kind.kind === "task_wait" ? "Task update" : "Background task" }];
}

/** A card that waits on the person, or words sent to them: a turn holding one never folds. */
const addressesPerson = (tc: ToolCall) => isCleanVisibleToolCall(tc) || isSayToolCall(tc);

type Turn = { rows: string[]; senders: PassSender[]; wakes: number; started: boolean; midTurn: boolean; spoke: boolean; card: boolean };

export function buildPassRuns(timeline: readonly TimelineItem[], kindOf: (id: string) => UserMessageKind | undefined): PassRuns {
  const runs = new Map<string, PassRun>();
  const headOf = new Map<string, string>();
  const replies = new Set<string>();
  let turn: Turn | null = null;
  let run: PassRun | null = null;
  // Whether the agent had finished its last turn when the next row came. A
  // message can land while it is still working for the person, and what it
  // says then answers them.
  let ended = true;

  for (const item of timeline) {
    // Commits, git events and system notices keep their own rows beside a run.
    if (item.type !== "message") continue;
    const msg = item.data as Message;
    if (msg.role === "user") {
      const kind = kindOf(msg._id) ?? { kind: "normal" as const };
      if (SILENT_KINDS.has(kind.kind)) continue;
      if (!WAKE_KINDS.has(kind.kind)) { turn = null; run = null; continue; }
      // Wakes that land together, or while the agent works on one, are one turn.
      if (!turn || (turn.started && ended)) {
        // The turn before this one was not passed on, so the run ends at it.
        if (turn) run = null;
        turn = { rows: [], senders: [], wakes: 0, started: false, midTurn: !ended, spoke: false, card: false };
      }
      turn.rows.push(msg._id);
      turn.senders.push(...sendersOf(msg, kind));
      turn.wakes++;
      continue;
    }
    if (msg.role !== "assistant") continue;
    const text = stripSystemTags(msg.content || "").trim();
    if (!isPassReply(text)) {
      if (!text && !msg.tool_calls?.length && !msg.images?.length && !msg.thinking) continue;
      ended = !!text && !msg.tool_calls?.length;
      if (!turn) { run = null; continue; }
      turn.started = true;
      turn.spoke ||= !!text;
      turn.card ||= !!msg.images?.length || !!msg.tool_calls?.some(addressesPerson);
      turn.rows.push(msg._id);
      continue;
    }
    ended = true;
    replies.add(msg._id);
    // A card the turn put up, or an answer the person was owed, stays on
    // screen: only the pass itself becomes a line.
    const whole = !!turn && !turn.card && !(turn.midTurn && turn.spoke);
    if (!whole || !turn) {
      runs.set(msg._id, { head: msg._id, senders: [], count: 0, at: msg.timestamp });
      headOf.set(msg._id, msg._id);
      turn = null;
      run = null;
      continue;
    }
    if (!run) {
      run = { head: turn.rows[0], senders: [], count: 0, at: msg.timestamp };
      runs.set(run.head, run);
    }
    for (const s of turn.senders) {
      if (!run.senders.some((o) => (s.sessionId ? o.sessionId === s.sessionId : !o.sessionId && o.name === s.name))) run.senders.push(s);
    }
    run.count += turn.wakes;
    run.at = msg.timestamp;
    for (const id of turn.rows) headOf.set(id, run.head);
    headOf.set(msg._id, run.head);
    turn = null;
  }
  return { runs, headOf, replies };
}
