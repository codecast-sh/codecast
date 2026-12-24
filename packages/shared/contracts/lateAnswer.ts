// The row the daemon writes into a conversation when an answer to a plan or a
// question arrived after what it answered had gone (cli/lateAnswer): no key was
// pressed. It carries the words the person wrote with the answer, so they can be
// read and sent again.
//
// The first paragraph is a plain sentence, so an agent reading the transcript and a
// client that predates this row both read the outcome before the kept words.

export const ANSWER_TOO_LATE_SUBTYPE = "answer_too_late";

export type LateAnswerNotice = {
  /** What happened and why, one or two sentences. */
  said: string;
  /** What the person wrote with the answer, whole. Empty when it was only a choice. */
  notes: string;
};

const KEPT = "\n\nYour text, kept so you can send it again:\n\n";

export function formatLateAnswerNotice(n: LateAnswerNotice): string {
  return n.notes ? `${n.said}${KEPT}${n.notes}` : n.said;
}

export function parseLateAnswerNotice(content: string | null | undefined): LateAnswerNotice | null {
  if (!content) return null;
  const at = content.indexOf(KEPT);
  return at < 0 ? { said: content, notes: "" } : { said: content.slice(0, at), notes: content.slice(at + KEPT.length) };
}
