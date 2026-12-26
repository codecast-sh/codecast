// The rules of a plan waiting for approval, in one place for the web card
// (components/conversation/blocks) and the phone's (mobile PlanModeCard): which
// key answers what, the poll payload, the plan's title, the key its notes sit
// under, and when the card is live. Pure: no store, no React.
import { isAskTool, isExitPlanTool } from "@codecast/shared/render";
import { failureLine } from "./modernRow";
import { buildKeysPayload } from "./pollPayload";
import { formatPlanFeedback } from "./quoteFormat";

export { isExitPlanTool };
export { planPlace } from "./planPlace";

export type PlanAnswer = "clear" | "keep" | "changes";

/** The menu key each answer presses in the terminal; the SDK runner reads the same
 *  keys (cli claudeSdk/pollAnswer.ts: 1, 2, 3 start, 4 asks for changes). */
export const PLAN_KEYS: Record<PlanAnswer, string> = { clear: "1", keep: "3", changes: "4" };

/** What the sent message says in the transcript. */
export const PLAN_DISPLAY: Record<PlanAnswer, string> = {
  clear: "Start (clear context)",
  keep: "Start (keep context)",
  changes: "Requested changes",
};

/** What a folded card says was answered from it. */
export const PLAN_CHOICE: Record<PlanAnswer, string> = {
  clear: "Start, clear context",
  keep: "Start, keep context",
  changes: "Requested changes",
};

const PLAN_NOTES_SUFFIX = "#plan";

export const isEnterPlanTool = (name: string): boolean => name === "EnterPlanMode" || name === "enter_plan_mode";

/** Whether a message carries a question or a plan, whose answers are pressed inside it. */
export const holdsAnswers = (calls: ReadonlyArray<{ name: string }> | null | undefined): boolean => !!calls?.some((c) => isExitPlanTool(c.name) || isAskTool(c.name));

/** The review batch key a plan's notes sit under. It is the message's own id plus a
 *  suffix, so the notes never mix with the notes on that message's prose. */
export const planNotesKey = (messageId: string): string => `${messageId}${PLAN_NOTES_SUFFIX}`;

/** Whether a pending comment is a note on a plan. */
export const isPlanNote = (c: { messageId?: string | null }): boolean => !!c.messageId && c.messageId.endsWith(PLAN_NOTES_SUFFIX);

/** The plan markdown an ExitPlanMode call carries; "" when the input is cut off, has none, or only blanks. */
export function planOfInput(input: string): string {
  try {
    const plan = JSON.parse(input)?.plan;
    return typeof plan === "string" && plan.trim() ? plan : "";
  } catch {
    return "";
  }
}

/** Whether there is a plan to read. A call whose input is empty or cut off has none, and
 *  nobody can approve what they cannot read: it takes only a request for changes. */
export const planHasText = (plan: string): boolean => plan.trim().length > 0;

/** A plan's title: its first heading, else its first line. */
export function planTitle(plan: string): string | undefined {
  return plan.match(/^#+\s+(.+)$/m)?.[1] ?? plan.split("\n").find((l) => l.trim())?.trim();
}

/** The poll message that answers a waiting plan. `notes` is the compiled batch of the
 *  plan's notes, for a request for changes. `toolUseId` is the plan's own call: the
 *  daemon presses the key only while that call waits (cli/lateAnswer). */
export function planAnswerPayload(answer: PlanAnswer, notes = "", toolUseId?: string): string {
  return buildKeysPayload([PLAN_KEYS[answer]], PLAN_DISPLAY[answer], toolUseId, answer === "changes" ? formatPlanFeedback(notes) : undefined);
}

/**
 * Whether a plan card offers its answers. The call is an exit with no result yet,
 * the viewer may answer the session, and nothing was sent from this card. `current`
 * is whether the plan is the last thing the agent wrote (planPlace): the keys of
 * one it moved past would land on whatever it asks now.
 */
export function planWaiting(o: { exit: boolean; resulted: boolean; canAnswer: boolean; sent: boolean; current: boolean }): boolean {
  return o.exit && !o.resulted && o.canAnswer && !o.sent && o.current;
}

/** Request changes needs a note once the plan can be quoted. */
export const planCanRequestChanges = (quotable: boolean, notes: number): boolean => !quotable || notes > 0;

/** What a plan's result says, for the folded line: the harness's first line, or
 *  "rejected" for an error with no words. Null while there is no result. */
export function planOutcome(result: { content?: string; is_error?: boolean } | undefined): string | null {
  if (!result) return null;
  return result.is_error ? failureLine(result.content) || "rejected" : failureLine(result.content);
}

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Whether a plan's result holds these notes: Claude was sent back with them, so they were
 *  delivered even when neither the queue nor the card remembers sending them (the app was closed). */
export const planResultCarries = (result: { content?: string } | undefined, notes: string): boolean =>
  !!squash(notes) && squash(result?.content ?? "").includes(squash(notes));

/** The poll a message carries, or null when it is not one. */
function pollOf(content: string | null | undefined): { keys?: unknown; display?: unknown; tool_use_id?: unknown } | null {
  const text = (content ?? "").trim();
  if (!text.startsWith("{") || !text.includes("__cc_poll")) return null;
  try {
    const poll = JSON.parse(text);
    return poll?.__cc_poll ? poll : null;
  } catch {
    return null;
  }
}

/** Which answer a message sent from a plan card is, or null when it is not one. The
 *  display line names it, so a row read back from the queue or the store says the same. */
export function planAnswerOf(content: string | null | undefined): PlanAnswer | null {
  const poll = pollOf(content);
  const key = Array.isArray(poll?.keys) ? poll.keys[0] : undefined;
  return (Object.keys(PLAN_DISPLAY) as PlanAnswer[]).find((a) => PLAN_DISPLAY[a] === poll?.display && key === PLAN_KEYS[a]) ?? null;
}

type PlanRow = { _id: string; _clientId?: string; client_id?: string; role?: string; content?: string; timestamp: number; _isFailed?: true; _isSettled?: true; tool_calls?: ReadonlyArray<{ id: string }> | null };

/** A send from a plan card may be stamped a little before the plan's own row (two clocks). */
const PLAN_ANSWER_SLACK_MS = 3000;

/** Whether these rows hold the plan's own call. */
export const planHeld = (messages: ReadonlyArray<Pick<PlanRow, "tool_calls">> | undefined, callId: string): boolean =>
  !!messages?.some((m) => m.tool_calls?.some((c) => c.id === callId));

/**
 * The queued answer this plan was sent, found among the conversation's unsent and
 * not yet echoed messages: the newest plan answer that names this call. One that
 * names no call (an older app sent it) counts when it was written after the plan,
 * which takes the plan's own row. It outlives the card's memory, so a card drawn
 * again after the app restarts reads "answered" from the saved queue and does not
 * offer a second answer.
 */
export function planAnswerRow<R extends PlanRow>(messages: ReadonlyArray<PlanRow> | undefined, pending: ReadonlyArray<R> | undefined, callId: string): R | undefined {
  const plan = messages?.find((m) => m.tool_calls?.some((c) => c.id === callId));
  for (let i = (pending?.length ?? 0) - 1; i >= 0; i--) {
    const row = pending![i];
    if (row.role !== "user" || !planAnswerOf(row.content)) continue;
    const names = pollOf(row.content)?.tool_use_id;
    if (names ? names === callId : !!plan && row.timestamp >= plan.timestamp - PLAN_ANSWER_SLACK_MS) return row;
  }
  return undefined;
}

/** What a card remembers of the answer it sent: which one, under which client id, and
 *  whether its row was seen settled, so the server had it. */
export type PlanSent = { answer: PlanAnswer; clientId: string; settled?: true };

/**
 * Whether an answer that is in the queue no more went to the agent: its row was
 * settled before it left, or the transcript echoes it. Leaving the queue says
 * nothing by itself, since a cancelled answer leaves it the same way.
 */
export const planAnswerWent = (sent: PlanSent | undefined, messages: ReadonlyArray<Pick<PlanRow, "client_id">> | undefined): boolean =>
  !!sent && (!!sent.settled || !!messages?.some((m) => m.client_id === sent.clientId));

/** Where a plan's answer stands: not sent (or cancelled before it went), on its way,
 *  refused (it can be sent again), or delivered. `went` is planAnswerWent, for one the queue holds no more. */
export type PlanSendState = "none" | "flight" | "failed" | "delivered";

export function planSendState(row: { _isFailed?: true; _isSettled?: true } | undefined, went: boolean): PlanSendState {
  if (row?._isFailed) return "failed";
  if (row?._isSettled) return "delivered";
  if (row) return "flight";
  return went ? "delivered" : "none";
}

/**
 * What becomes of a plan's notes (the quotes on its text, kept in the batch under its
 * own key). They are the person's words, so none is ever dropped unsent:
 *  - "drop": a Request changes that went out carried them, by the queue or by the plan's own result.
 *  - "move": the plan can no longer take them (answered elsewhere, passed by, or
 *    started without them), so they join the message's ordinary comments, which the
 *    next message carries.
 *  - "keep": the plan still waits, or its answer is on its way or can be sent again.
 */
export function planNotesFate(o: { exit: boolean; stale: boolean; sent: PlanAnswer | null; state: PlanSendState; carried?: boolean }): "keep" | "drop" | "move" {
  if (!o.exit) return "keep";
  if (o.carried) return "drop";
  if (o.state === "delivered") return o.sent === "changes" ? "drop" : "move";
  if (o.state === "flight") return "keep";
  return o.stale ? "move" : "keep";
}
