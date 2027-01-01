// The turns an agent passed on (`[pass]`), as the settle check reads them (idleSummary.ts).
import { isAgentMessage, isQuietWorkerSettle, isScheduledTaskMessage, isSessionMessage, isTaskNotificationMessage, isTeammateMessage, parseScheduledTask } from "@codecast/shared/contracts";
import { isInternalNote, isPassReply } from "@codecast/shared/contracts/passReply";
import { agentPassRow, passedTurns, toolOutputsOf, type PassRow } from "@codecast/shared/contracts/passTurns";
import { stripContextTags } from "../userMessagesFilter";

export type TailRow = { role?: string; content?: string | null; tool_results?: unknown[] | null; tool_calls?: unknown[] | null; images?: unknown[] | null; thinking?: string | null; client_id?: string; timestamp?: number };

/** The machine messages the thread folds with a pass (web passRuns WAKE_KINDS). Any other row is owed an answer in words. */
const isPassableWake = (m: TailRow) =>
  !!m.client_id?.startsWith("task-wait:") || [isSessionMessage, isAgentMessage, isTeammateMessage, isScheduledTaskMessage, isTaskNotificationMessage].some((is) => is(m.content));

function passRowOf(m: TailRow, outputOf: ReturnType<typeof toolOutputsOf>): PassRow {
  const text = (m.content ?? "").trim();
  if (m.role === "assistant") return agentPassRow(text, m, outputOf);
  if (m.role !== "user") return { kind: "quiet" };
  // Who sent it, not whether it has words to summarize: a person's picture or interruption is theirs too.
  const picture = !!m.images?.some((i) => !(i as { tool_use_id?: string }).tool_use_id);
  if (!picture && (m.tool_results?.length || !text)) return { kind: "quiet" };
  if (isPassableWake(m)) return { kind: "wake", keep: !!parseScheduledTask(text)?.workers?.some((w) => !isQuietWorkerSettle(w.why)) };
  return { kind: picture || stripContextTags(text) ? "person" : "quiet" };
}

/** The rows without the turns the agent passed on, and whether the newest turn is one. */
export function readPasses<T extends TailRow>(newestFirst: T[]): { left: T[]; endsInPass: boolean } {
  const rows = [...newestFirst].reverse();
  const outputOf = toolOutputsOf(rows);
  const kinds = rows.map((m) => passRowOf(m, outputOf));
  const gone = new Set<number>();
  let endsInPass = false;
  for (const turn of passedTurns(kinds)) {
    // A turn longer than the window lost its wake: its rows are as passed as the rest.
    const cut = !turn.wakes.length && !kinds.slice(0, turn.pass).some((k) => k.kind === "person" || k.kind === "pass" || k.kind === "wake");
    for (let i = turn.whole ? turn.rows[0] : cut ? 0 : turn.pass; i <= turn.pass; i++) gone.add(i);
    endsInPass = (cut || !!turn.wakes.length) && kinds.slice(turn.pass + 1).every((k) => k.kind === "quiet");
  }
  // A pass beside a tool call or a picture is not words, and a working note is not for the person: the row stands without either.
  const left = rows.filter((_, i) => !gone.has(i)).map((m) => (m.role === "assistant" && (isPassReply(m.content) || isInternalNote(m.content)) ? { ...m, content: "" } : m));
  return { left: left.reverse(), endsInPass };
}

/** The rows without the turns the agent passed on: a machine woke it and it
 *  had nothing to say, so where the work stands is what it said before. The
 *  bounds are the thread's own (shared passedTurns), so what is folded away
 *  there is never read as the agent's last word here. */
export const withoutPassedTurns = <T extends TailRow>(newestFirst: T[]): T[] => readPasses(newestFirst).left;

/** Whether these rows hold passed turns and nothing else. A turn with no words to read (a picture nobody answered, a call that never returned) is still a turn. */
export function onlyPasses(newestFirst: TailRow[]): boolean {
  const { left, endsInPass } = readPasses(newestFirst);
  return endsInPass && left.every((m) => passRowOf(m, () => undefined).kind === "quiet");
}
