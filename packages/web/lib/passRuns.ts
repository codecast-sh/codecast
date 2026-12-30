// Turns a machine opened (another session's message, a trigger, a worker's
// report) that the agent passed on (`[pass]`, shared passReply). Each folds
// from its wake to its pass, and passed turns in a row share one gray line on
// the first wake. Pure, so web's timeline and the phone's transcript agree;
// the turn's bounds are the shared ones the server's settle check reads too.
// Relative imports only: the phone uses this too.
import { isQuietWorkerSettle, parseScheduledTask } from "@codecast/shared/contracts";
import { isPassReply } from "@codecast/shared/contracts/passReply";
import { agentPassRow, passedTurns, toolOutputsOf, type PassRow } from "@codecast/shared/contracts/passTurns";
import { stripSystemTags } from "../components/conversation/classify";
import type { Message, TimelineItem, UserMessageKind } from "../components/conversation/types";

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

/** A worker that is blocked, has stopped or waits on a permission: its report stays in sight. */
const holdsReport = (msg: Message, kind: UserMessageKind) =>
  kind.kind === "scheduled_task" && !!parseScheduledTask(msg.content)?.workers?.some((w) => !isQuietWorkerSettle(w.why));

function passRowOf(msg: Message, kind: UserMessageKind, outputOf: ReturnType<typeof toolOutputsOf>): PassRow {
  if (msg.role === "user") {
    if (SILENT_KINDS.has(kind.kind)) return { kind: "quiet" };
    return WAKE_KINDS.has(kind.kind) ? { kind: "wake", keep: holdsReport(msg, kind) } : { kind: "person" };
  }
  if (msg.role !== "assistant") return { kind: "quiet" };
  return agentPassRow(stripSystemTags(msg.content || "").trim(), msg, outputOf);
}

/** `loaded` is every loaded message: web's timeline leaves out the rows that hold only tool results, and a setup card is read from one. */
export function buildPassRuns(timeline: readonly TimelineItem[], kindOf: (id: string) => UserMessageKind | undefined, loaded: readonly Message[]): PassRuns {
  const runs = new Map<string, PassRun>();
  const headOf = new Map<string, string>();
  const replies = new Set<string>();
  // Commits, git events and system notices keep their own rows beside a run.
  const messages = timeline.flatMap((item) => (item.type === "message" ? [item.data as Message] : []));
  // Most threads hold no pass, and then nothing else needs reading.
  if (!messages.some((m) => m.role === "assistant" && isPassReply(stripSystemTags(m.content || "")))) return NO_PASS_RUNS;
  const outputOf = toolOutputsOf(loaded);
  const kindAt = (msg: Message): UserMessageKind => kindOf(msg._id) ?? { kind: "normal" };
  let run: PassRun | null = null;
  for (const turn of passedTurns(messages.map((m) => passRowOf(m, kindAt(m), outputOf)))) {
    const pass = messages[turn.pass];
    replies.add(pass._id);
    // A turn with something for the person stays on screen: only the pass itself becomes a line.
    if (!turn.whole) {
      runs.set(pass._id, { head: pass._id, senders: [], count: 0, at: pass.timestamp });
      headOf.set(pass._id, pass._id);
      continue;
    }
    if (!run || !turn.joins) {
      run = { head: messages[turn.rows[0]]._id, senders: [], count: 0, at: pass.timestamp };
      runs.set(run.head, run);
    }
    for (const s of turn.wakes.flatMap((i) => sendersOf(messages[i], kindAt(messages[i])))) {
      if (!run.senders.some((o) => (s.sessionId ? o.sessionId === s.sessionId : !o.sessionId && o.name === s.name))) run.senders.push(s);
    }
    run.count += turn.wakes.length;
    run.at = pass.timestamp;
    for (const i of turn.rows) headOf.set(messages[i]._id, run.head);
  }
  return { runs, headOf, replies };
}
