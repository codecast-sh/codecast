// A decision answered by number from its push. The server lists the options in
// the push's words and names the category; the phone registers that category's
// buttons ("1", "2", …) and, on a press, opens the card and answers it there.
// Both sides take every string from here, so a rename can never half-land.
import { PROTECTED_CATEGORIES } from "./decisionCategory";
import { hash53 } from "./inboxSplit";

/** iOS shows at most four buttons on one notification. */
export const DECISION_PUSH_MAX_OPTIONS = 4;

/** The notification category for a decision with `count` options. Buttons are registered ahead of time, so there is one per count. */
export const decisionPushCategory = (count: number): string => `decision_${count}`;
export const DECISION_PUSH_CATEGORIES = Array.from({ length: DECISION_PUSH_MAX_OPTIONS }, (_, i) => ({
  id: decisionPushCategory(i + 1),
  actions: Array.from({ length: i + 1 }, (_, n) => ({ id: `option_${n + 1}`, label: String(n + 1) })),
}));

/** What a card is to a number: the words the push shows, and everything that decides whether a number may answer it. */
export type NumberedCard = {
  question: string;
  options: readonly { label: string }[];
  kind?: string;
  category?: string;
  run?: unknown;
  plan_review?: unknown;
  /** Moves each time the same question is asked again, which may give it other content behind the same words. */
  created_at?: number;
};

/**
 * Whether a card can be answered with one number. A protected card (a send,
 * a deploy, a spend, access) approves something concrete its text does not
 * carry, such as the body of a message, so it is answered in the app, where
 * the person sees what they approve.
 */
export function answerableByNumber(d: Pick<NumberedCard, "kind" | "options" | "category">): boolean {
  if (d.category && (PROTECTED_CATEGORIES as readonly string[]).includes(d.category)) return false;
  return (d.kind ?? "single") === "single" && d.options.length > 0;
}

/** The longest question and option a numbered push carries: one that would be cut is answered in the app, where it is read whole. */
const QUESTION_MAX = 300;
const OPTION_MAX = 120;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * The words of a card whose push may be answered by number, or null for one
 * that must be read in the app first: a protected one, one that runs a
 * command, a plan review, or one too long to show whole. The server asks this
 * when it sends the push and the phone asks it again when a number is
 * pressed, since the card may have become another one in between.
 */
export function numberedCardWords(d: NumberedCard): { question: string; labels: string[] } | null {
  if (d.run || d.plan_review || !answerableByNumber(d) || d.options.length > DECISION_PUSH_MAX_OPTIONS) return null;
  const question = oneLine(d.question);
  const labels = d.options.map((o) => oneLine(o.label));
  return question.length > QUESTION_MAX || labels.some((l) => l.length > OPTION_MAX) ? null : { question, labels };
}

/** The card the push showed, as a mark: one edited or asked again since has another, and a number pressed on the old push must not answer it. */
export function decisionPushMark(d: NumberedCard): string {
  return hash53(JSON.stringify([d.question, d.options.map((o) => o.label), d.kind ?? "single", d.category ?? null, d.created_at ?? null]));
}

/** Whether a number pressed on this push may still answer the card as it stands. */
export function pushAnswersCard(answer: DecisionPushAnswer, d: NumberedCard): boolean {
  return !!numberedCardWords(d) && decisionPushMark(d) === answer.mark;
}

/** The push data that lets a number answer: the card, how many options, and its mark. */
export type DecisionPushAnswer = { decision_id: string; options: number; mark: string };

export function decisionPushAnswer(d: NumberedCard & { id: string }): DecisionPushAnswer {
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
