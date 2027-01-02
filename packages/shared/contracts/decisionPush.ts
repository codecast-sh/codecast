// A decision answered by number from its push. The server lists the options in
// the push's words and names the category; the phone registers that category's
// buttons ("1", "2", …) and, on a press, opens the card and answers it there.
// Both sides take every string from here, so a rename can never half-land.
import { hash53 } from "./inboxSplit";

/** iOS shows at most four buttons on one notification. */
export const DECISION_PUSH_MAX_OPTIONS = 4;

/** The notification category for a decision with `count` options. Buttons are registered ahead of time, so there is one per count. */
export const decisionPushCategory = (count: number): string => `decision_${count}`;
export const DECISION_PUSH_CATEGORIES = Array.from({ length: DECISION_PUSH_MAX_OPTIONS }, (_, i) => ({
  id: decisionPushCategory(i + 1),
  actions: Array.from({ length: i + 1 }, (_, n) => ({ id: `option_${n + 1}`, label: String(n + 1) })),
}));

type Asked = { question: string; options: readonly { label: string }[] };

/** What the push showed, as a mark: a card edited since then has another one, and a number pressed on the old words must not answer it. */
export function decisionPushMark(d: Asked): string {
  return hash53(JSON.stringify([d.question, d.options.map((o) => o.label)]));
}

/** The push data that lets a number answer: the card, how many options, and the mark of its words. */
export type DecisionPushAnswer = { decision_id: string; options: number; mark: string };

export function decisionPushAnswer(d: Asked & { id: string }): DecisionPushAnswer {
  return { decision_id: d.id, options: d.options.length, mark: decisionPushMark(d) };
}

/** Parse untrusted push data into what a number may answer, or null. */
export function parseDecisionPushAnswer(data: unknown): DecisionPushAnswer | null {
  const a = (data as { answer?: Partial<DecisionPushAnswer> } | null | undefined)?.answer;
  if (!a || typeof a !== "object") return null;
  if (typeof a.decision_id !== "string" || !a.decision_id || typeof a.mark !== "string" || typeof a.options !== "number") return null;
  if (!Number.isInteger(a.options) || a.options < 1 || a.options > DECISION_PUSH_MAX_OPTIONS) return null;
  return { decision_id: a.decision_id, options: a.options, mark: a.mark };
}

/** The option index a pressed button names, or null for a plain tap or a number the card does not have. */
export function decisionPushPick(actionIdentifier: string, answer: DecisionPushAnswer): number | null {
  const m = /^option_(\d+)$/.exec(actionIdentifier);
  const n = m ? Number(m[1]) : 0;
  return n >= 1 && n <= answer.options ? n - 1 : null;
}
