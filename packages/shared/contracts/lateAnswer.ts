// The row the daemon writes into a conversation when an answer to a plan or a
// question arrived after what it answered had gone (cli/lateAnswer): no key was
// pressed. It carries the words the person wrote with the answer, so they can be
// read and sent again.
//
// The first paragraph is a plain sentence, so an agent reading the transcript and a
// client that predates this row both read the outcome before the kept words.

export const ANSWER_TOO_LATE_SUBTYPE = "answer_too_late";

/**
 * The client id of a "Send again" message: the kept words of a refused answer, sent as an ordinary
 * message. Its words are not an answer to whatever is open when it lands (a question that names a
 * colour, a permission that has "yes" in it), so the daemon never turns it into a key.
 */
export const LATE_ANSWER_RESEND_PREFIX = "late-answer_";

export const lateAnswerResendId = (timestamp: number): string => `${LATE_ANSWER_RESEND_PREFIX}${timestamp}`;

export const isLateAnswerResend = (clientId: string | null | undefined): boolean => !!clientId && clientId.startsWith(LATE_ANSWER_RESEND_PREFIX);

export type LateAnswerNotice = {
  /** What happened and why, one or two sentences. */
  said: string;
  /** What the person wrote with the answer, whole. Empty when it was only a choice. */
  notes: string;
  /** The call (`tool_use_id`) the refused answer was for, when it named one: its card is open again. */
  call?: string;
};

const KEPT = "\n\nYour text, kept so you can send it again:\n\n";
const CALL = "\n\nRequest: ";

export function formatLateAnswerNotice(n: LateAnswerNotice): string {
  const head = n.call ? `${n.said}${CALL}${n.call}` : n.said;
  return n.notes ? `${head}${KEPT}${n.notes}` : head;
}

export function parseLateAnswerNotice(content: string | null | undefined): LateAnswerNotice | null {
  if (!content) return null;
  const at = content.indexOf(KEPT);
  const head = at < 0 ? content : content.slice(0, at);
  const notes = at < 0 ? "" : content.slice(at + KEPT.length);
  const callAt = head.lastIndexOf(CALL);
  return callAt < 0 ? { said: head, notes } : { said: head.slice(0, callAt), notes, call: head.slice(callAt + CALL.length) };
}
