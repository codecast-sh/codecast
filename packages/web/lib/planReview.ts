// The rules of a plan waiting for approval, in one place for the web card
// (components/conversation/blocks) and the phone's (mobile PlanModeCard): which
// key answers what, the poll payload, the plan's title, the key its notes sit
// under, and when the card is live. Pure: no store, no React.
import { failureLine } from "./modernRow";
import { formatPlanFeedback } from "./quoteFormat";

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

export const isExitPlanTool = (name: string): boolean => name === "ExitPlanMode" || name === "exit_plan_mode";
export const isEnterPlanTool = (name: string): boolean => name === "EnterPlanMode" || name === "enter_plan_mode";

/** The review batch key a plan's notes sit under. It is the message's own id plus a
 *  suffix, so the notes never mix with the notes on that message's prose. */
export const planNotesKey = (messageId: string): string => `${messageId}${PLAN_NOTES_SUFFIX}`;

/** Whether a pending comment is a note on a plan. */
export const isPlanNote = (c: { messageId?: string | null }): boolean => !!c.messageId && c.messageId.endsWith(PLAN_NOTES_SUFFIX);

/** The plan markdown an ExitPlanMode call carries. */
export function planOfInput(input: string): string {
  try {
    const plan = JSON.parse(input)?.plan;
    return typeof plan === "string" ? plan : "";
  } catch {
    return "";
  }
}

/** A plan's title: its first heading, else its first line. */
export function planTitle(plan: string): string | undefined {
  return plan.match(/^#+\s+(.+)$/m)?.[1] ?? plan.split("\n").find((l) => l.trim())?.trim();
}

/** The poll message that answers a waiting plan. `notes` is the compiled batch of the
 *  plan's notes, for a request for changes. */
export function planAnswerPayload(answer: PlanAnswer, notes = ""): string {
  return JSON.stringify({
    __cc_poll: true,
    keys: [PLAN_KEYS[answer]],
    ...(answer === "changes" ? { text: formatPlanFeedback(notes) } : {}),
    display: PLAN_DISPLAY[answer],
  });
}

/**
 * Whether a plan card offers its answers. The call is an exit with no result yet,
 * the viewer may answer the session, and nothing was sent from this card. `newest`
 * is false for a plan the session has moved past without a result (the agent was
 * stopped, or the terminal answered it): its keys would land on whatever the pane
 * shows now. The web does not pass it.
 */
export function planWaiting(o: { exit: boolean; resulted: boolean; canAnswer: boolean; sent: boolean; newest?: boolean }): boolean {
  return o.exit && !o.resulted && o.canAnswer && !o.sent && (o.newest ?? true);
}

/** Request changes needs a note once the plan can be quoted. */
export const planCanRequestChanges = (quotable: boolean, notes: number): boolean => !quotable || notes > 0;

/** The id of the newest ExitPlanMode call in a transcript, oldest first. */
export function newestPlanCallId(messages: ReadonlyArray<{ tool_calls?: ReadonlyArray<{ id: string; name: string }> | null }> | undefined): string | undefined {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const calls = messages![i].tool_calls;
    for (let j = (calls?.length ?? 0) - 1; j >= 0; j--) if (isExitPlanTool(calls![j].name)) return calls![j].id;
  }
  return undefined;
}

/** What a plan's result says, for the folded line: the harness's first line, or
 *  "rejected" for an error with no words. Null while there is no result. */
export function planOutcome(result: { content?: string; is_error?: boolean } | undefined): string | null {
  if (!result) return null;
  return result.is_error ? failureLine(result.content) || "rejected" : failureLine(result.content);
}
