// A question its session took back (ct-106603). Its page leads to the question
// asked in its place, and an answer a person pressed after the withdrawal, in a
// window that had not heard of it yet, stays on record so the page can say what
// became of it instead of "nobody answered it". Shared by the web page, the
// phone screen and the server that records the late answer.
import { approvesCommandRun } from "./commandRun";

/** An answer that reached the server after the withdrawal: not recorded as the answer, kept so the page can say so. */
export type LateAnswer = { label: string; user_id: string; at: number; sent_to_session: boolean };

/** The question the same session asked once this one was withdrawn (convex decisionReplacement). */
export type DecisionReplacement = { _id: string; short_id?: string; question: string; status: string };

/**
 * Whether a client's answer goes into the asking session as a "Decision: …"
 * message on its own (store answerDecisionDraft). A silent card delivers
 * nothing, and a run's gate or a `cast decide --run` approval is the server's
 * to deliver. The client sends it before the server rules on the answer, so a
 * late answer to such a question still reached the session.
 */
export function clientSendsAnswer(row: { silent?: boolean; workflow_run_id?: unknown; run?: unknown; options: readonly { label: string }[] }, index: number | undefined): boolean {
  return !row.silent && !row.workflow_run_id && !(row.run && approvesCommandRun(row, index ?? -1));
}

/** A withdrawn question's banner: what happened to it, then what to do now. The page draws the replacement's link after `detail`. */
export function withdrawnWords({ replacement, late, mine }: { replacement?: DecisionReplacement | null; late?: LateAnswer | null; mine?: boolean }): { headline: string; detail: string } {
  if (late) {
    const went = late.sent_to_session ? " It still went to the session as a message." : "";
    return {
      headline: `${mine ? "Your answer" : "An answer"} came after it was withdrawn`,
      detail: `"${late.label}" arrived after the agent took this question back, so it is not recorded as the answer.${went}${replacement ? " The agent asked again:" : ""}`,
    };
  }
  if (replacement) return { headline: "Withdrawn and asked again", detail: "A newer question replaced it:" };
  return { headline: "Withdrawn before anyone answered it", detail: "Nobody needs to answer it now." };
}
