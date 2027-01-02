// Turns a machine opened (another session's message, a trigger, a worker's
// report) that the agent passed on (`[pass]`, shared passReply). Each folds
// from its wake to its pass, and passed turns in a row share one gray line on
// the first wake. Pure, so web's timeline and the phone's transcript agree;
// the turn's bounds are the shared ones the server's settle check reads too.
// Relative imports only: the phone uses this too.
import { isQuietWorkerSettle, parseScheduledTask } from "@codecast/shared/contracts";
import { isInternalNote, isPassReply, noteBeforePass } from "@codecast/shared/contracts/passReply";
import { agentPassRow, passedTurns, toolOutputsOf, type PassRow } from "@codecast/shared/contracts/passTurns";
import { isAlwaysVisibleToolCall, stripSystemTags } from "../components/conversation/classify";
import type { Message, TimelineItem, UserMessageKind } from "../components/conversation/types";

/** Who woke the agent: a session by its id, or a plain name. */
export type PassSender = { sessionId?: string; name: string };

export type PassRun = {
  /** Its first wake, or the pass itself when the turn has to stay on screen. The line is drawn on this row. */
  head: string;
  activity?: "workers" | "internal";
  calls?: number;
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
  /** The bare `[pass]` replies, which never draw as text. One that follows a working note in its message draws as the note. */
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
  const noteOf = (m: Message) => noteBeforePass(stripSystemTags(m.content || ""));
  const hasPass = messages.some(m => m.role === "assistant" && (isPassReply(stripSystemTags(m.content || "")) || !!noteOf(m)));
  const hasActivity = messages.some(m => m.role === "assistant" ? isInternalNote(m.content || "") :
    m.role === "user" && kindOf(m._id)?.kind === "scheduled_task");
  if (!hasPass && !hasActivity) return NO_PASS_RUNS;
  const kindAt = (msg: Message): UserMessageKind => kindOf(msg._id) ?? { kind: "normal" };
  const result = { runs, headOf, replies };
  if (hasPass) {
    const outputOf = toolOutputsOf(loaded);
    let run: PassRun | null = null;
    for (const turn of passedTurns(messages.map((m) => passRowOf(m, kindAt(m), outputOf)))) {
      const pass = messages[turn.pass];
      const note = noteOf(pass);
      if (!note) replies.add(pass._id);
      // A turn with something for the person stays on screen: only the pass itself becomes a line.
      if (!turn.whole) {
        runs.set(pass._id, { head: pass._id, ...(note ? { activity: "internal" as const } : {}), senders: [], count: note ? 1 : 0, at: pass.timestamp });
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
  }
  if (hasActivity) foldActivity(timeline, kindAt, result, loaded);
  return result;
}

/** Build on the same expandable rows as passed turns. Only completed commands
 * immediately before a routine report can join it. Never absorb a prompt,
 * a failure, live work, or a row already owned by a passed turn. */
function foldActivity(timeline: readonly TimelineItem[], kindAt: (m: Message) => UserMessageKind, { runs, headOf }: PassRuns, source: readonly Message[]) {
  // Web removes result-only rows from the timeline. Check the original pair
  // on both platforms, and include the result row only where it still exists.
  const completed = new Map<string, string>();
  for (let i = 1; i < source.length; i++) {
    const result = source[i];
    if (result.role !== "user" || !result.tool_results?.length || result.content?.trim() ||
        result.images?.length || result.thinking || result.tool_calls?.length ||
        result.tool_results.some(r => r.is_error || r.typed_answer)) continue;
    const call = source[i - 1];
    if (call.role === "assistant" && call.tool_calls?.length === result.tool_results.length &&
        call.tool_calls.every(tc => tc.name === "Bash" && tc.id &&
          result.tool_results!.some(r => r.tool_use_id === tc.id && !isAlwaysVisibleToolCall(tc, r)))) {
      completed.set(call._id, result._id);
    }
  }
  let commands: Message[] = [];
  let group: PassRun | undefined;
  let resultId: string | undefined;
  for (const item of timeline) {
    const msg = item.type === "message" ? item.data as Message : undefined;
    const isResult = msg && msg._id === resultId;
    resultId = undefined;
    if (msg && !headOf.has(msg._id) && !msg.images?.length) {
      if (msg.role === "assistant" && !msg.tool_calls?.length && isInternalNote(msg.content || "")) {
        runs.set(msg._id, { head: msg._id, activity: "internal", count: 1, senders: [], at: msg.timestamp });
        headOf.set(msg._id, msg._id);
      } else if (msg.role === "assistant" && !msg.content?.trim() && msg.tool_calls?.length &&
          completed.has(msg._id)) {
        commands.push(msg);
        resultId = completed.get(msg._id);
        group = undefined;
        continue;
      } else if (isResult && kindAt(msg).kind === "tool_results_only") {
        commands.push(msg);
        continue;
      } else if (msg.role === "user" && kindAt(msg).kind === "scheduled_task") {
        const frame = parseScheduledTask(msg.content);
        const workers = frame?.workers;
        if (workers?.length && !frame?.waiting && !frame?.role && !frame?.change && workers.every(w => isQuietWorkerSettle(w.why))) {
          if (!group) {
            const head = commands[0]?._id ?? msg._id;
            const calls = commands.reduce((n, row) => n + (row.tool_calls?.length ?? 0), 0);
            group = { head, activity: "workers", calls, count: 0, senders: [], at: msg.timestamp };
            runs.set(head, group);
            for (const row of commands) headOf.set(row._id, head);
            commands = [];
          }
          group.count += workers.length;
          group.at = msg.timestamp;
          headOf.set(msg._id, group.head);
          continue;
        }
      }
    }
    commands = [];
    group = undefined;
  }
}

export function activityLabel(run: PassRun): string {
  if (run.activity === "internal") return "Internal note";
  const calls = run.calls ? run.calls + (run.calls === 1 ? " command · " : " commands · ") : "";
  return calls + run.count + (run.count === 1 ? " worker update" : " worker updates");
}
