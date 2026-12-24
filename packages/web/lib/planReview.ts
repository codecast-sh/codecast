// The rules of a plan waiting for approval, in one place for the web card
// (components/conversation/blocks) and the phone's (mobile PlanModeCard): which
// key answers what, the poll payload, the plan's title, the key its notes sit
// under, and when the card is live. Pure: no store, no React.
import { isAskTool } from "@codecast/shared/render";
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

/** Whether a message carries a question or a plan, whose answers are pressed inside it. */
export const holdsAnswers = (calls: ReadonlyArray<{ name: string }> | null | undefined): boolean => !!calls?.some((c) => isExitPlanTool(c.name) || isAskTool(c.name));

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
 * the viewer may answer the session, and nothing was sent from this card. `current`
 * is whether the plan is the last thing the agent wrote (planPlace): the keys of
 * one it moved past would land on whatever it asks now. The web does not pass it.
 */
export function planWaiting(o: { exit: boolean; resulted: boolean; canAnswer: boolean; sent: boolean; current?: boolean }): boolean {
  return o.exit && !o.resulted && o.canAnswer && !o.sent && (o.current ?? true);
}

/** Request changes needs a note once the plan can be quoted. */
export const planCanRequestChanges = (quotable: boolean, notes: number): boolean => !quotable || notes > 0;

/**
 * Where an unanswered plan stands in the session's transcript, oldest first.
 * "passed": the agent has written again since, so whatever it waits on now is
 * not this plan, and the plan's keys would answer that instead. "unknown": the
 * plan is not in these rows (an old window, a transcript still loading), so
 * nothing says it is the one being asked.
 */
export function planPlace(messages: ReadonlyArray<{ role?: string; tool_calls?: ReadonlyArray<{ id: string }> | null }> | undefined, callId: string): "current" | "passed" | "unknown" {
  let later = false;
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    if (messages![i].tool_calls?.some((c) => c.id === callId)) return later ? "passed" : "current";
    if (messages![i].role === "assistant") later = true;
  }
  return "unknown";
}

/** What a plan's result says, for the folded line: the harness's first line, or
 *  "rejected" for an error with no words. Null while there is no result. */
export function planOutcome(result: { content?: string; is_error?: boolean } | undefined): string | null {
  if (!result) return null;
  return result.is_error ? failureLine(result.content) || "rejected" : failureLine(result.content);
}
