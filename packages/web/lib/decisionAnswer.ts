import type { DecisionAnswerInput, SessionDecisionItem } from "../store/inboxStore";
import { optionVerdict } from "@codecast/shared/contracts/changeCard";
import { designOptionName, isDesignCard } from "@codecast/shared/contracts/designCard";
import { answersField, unansweredFields, UNCONFIRMED } from "@codecast/shared/contracts/decisionForm";
import { tActive } from "@codecast/shared/i18n";

// A decision's answer in progress (decisions-as-documents.md D1 / D4), as kept
// in the store's `drafts` by useDecisionDraft, and the rules that turn it into
// the DecisionAnswerInput answerDecision takes. Platform free: web's
// DecisionAnswerControls and the mobile decision screen both answer through
// these, so a multi, rank or form validates and sends the same everywhere.
// `revising` is the Revise option whose note box is open, `reviseNote` the note typed into it,
// `note` a change card's Revise note (ChangeCardAnswer's draft).
export type AnswerDraft = { picked: number[]; order: number[]; values: Record<string, any>; otherText: string; revising: number; reviseNote: string; note: string };

export type AnswerView = { picked: number[]; order: number[]; values: Record<string, any> };

/** The fixed words on the answer controls, the same on the web and the phone. */
export const ANSWER_WORDS = {
  send: "Send this answer",
  proceeding: "Proceeding with this",
  onRecord: "Current answer",
  openPage: "Open its page",
  yes: "Yes",
  no: "No",
  choose: "Choose",
  unconfirmed: UNCONFIRMED,
} as const;

type DecisionShape = Pick<SessionDecisionItem, "options" | "form" | "kind"> & Partial<Pick<SessionDecisionItem, "status" | "answer_index" | "answer_json" | "answer_unconfirmed">>;

/** The draft read against the decision as it stands now: an edited decision
 *  (cast decide edit) can drop options under a draft, and a form field the
 *  reader has not answered is empty: "", or undefined for a yes/no. */
export function answerView(decision: DecisionShape, draft: Partial<AnswerDraft>): AnswerView {
  const optionCount = decision.options.length;
  // An answered decision opened to change it starts from the answer on record.
  const answered = decision.status === "answered";
  const recorded = answered ? (Array.isArray(decision.answer_json) ? decision.answer_json : decision.answer_index !== undefined ? [decision.answer_index] : []) : [];
  const recordedValues = answered && decision.answer_json && typeof decision.answer_json === "object" && !Array.isArray(decision.answer_json) ? decision.answer_json : {};
  const picked = (draft.picked ?? (decision.kind === "multi" ? recorded : [])).filter((n) => n < optionCount);
  const recordedOrder = decision.kind === "rank" && recorded.length === optionCount ? recorded : null;
  const order = draft.order?.length === optionCount ? draft.order : recordedOrder ?? decision.options.map((_, i) => i);
  const values: Record<string, any> = {};
  for (const f of decision.form?.fields ?? []) {
    // A field an older app may have filled in by itself starts over when the answer is changed.
    const v = draft.values?.[f.key] ?? (decision.answer_unconfirmed?.includes(f.key) ? undefined : recordedValues[f.key]);
    values[f.key] = answersField(f, v) ? v : f.type === "bool" ? undefined : "";
  }
  return { picked, order, values };
}

/** Tick or untick option n on a multi. */
export function togglePicked(cur: Partial<AnswerDraft>, n: number): Partial<AnswerDraft> {
  const p = cur.picked ?? [];
  return { picked: p.includes(n) ? p.filter((x) => x !== n) : [...p, n] };
}

/** The rank order with the row at `from` moved one step; null at an edge. */
export function moveInOrder(order: number[], from: number, dir: -1 | 1): number[] | null {
  const to = from + dir;
  if (to < 0 || to >= order.length) return null;
  const next = [...order];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

/** The submit of a multi, rank or form: the answer, or why it cannot go yet; `missing` holds the keys of the form
 *  fields still unanswered, which each surface marks on the field itself. */
export function buildDecisionAnswer(
  decision: DecisionShape,
  view: AnswerView,
): { input: DecisionAnswerInput } | { error: string; missing: string[] } | null {
  const kind = decision.kind ?? "single";
  if (kind === "multi") {
    if (view.picked.length === 0) return { error: "Pick at least one option.", missing: [] };
    return { input: { json: [...view.picked].sort((a, b) => a - b) } };
  }
  if (kind === "rank") return { input: { json: view.order } };
  if (kind === "form") {
    const fields = decision.form?.fields ?? [];
    const left = unansweredFields(fields, view.values);
    if (left.length) return { error: `Not answered: ${left.map((f) => f.label).join(", ")}`, missing: left.map((f) => f.key) };
    const odd = fields.find((f) => f.type === "number" && Number.isNaN(Number(view.values[f.key])));
    if (odd) return { error: `${odd.label} must be a number.`, missing: [] };
    const out: Record<string, any> = {};
    for (const f of fields) out[f.key] = f.type === "number" ? Number(view.values[f.key]) : view.values[f.key];
    return { input: { json: out, chosen: true } };
  }
  return null;
}

/** Whether answering this option sends the builder a note: a Revise, by its route or its words ("Revise: tighten the close"), on any decision. */
export const takesReviseNote = (option: { label?: string; route?: string } | undefined): boolean => optionVerdict(option) === "revise";

/** A Revise answer with the person's note, or null while the note is empty. The note rides as the answer's text,
 *  after "Revise:", so the agent and the run read it as the verdict plus what to change. */
export function reviseAnswer(index: number, note: string): DecisionAnswerInput | null {
  return note.trim() ? pickWithWords({ label: "Revise" }, index, note) : null;
}

/** The open box a single leads with (CC-design-5). An ordinary single takes the person's own words. A gate on a
 *  workflow run takes only its options, since free words would reach the run as its gate reply and a leading option
 *  letter would read as that option, and a change card answers only Ship, Revise or Drop: for either, the box is
 *  its Revise note, sent back as Revise (a change card's in its own `note` draft), and one without a Revise has none.
 *  `revise` is the option the note answers (-1 for an own-words box). */
export function leadingBox(decision: { kind?: SessionDecisionItem["kind"]; options: { label?: string; route?: string }[]; workflow_run_id?: string | null; card?: unknown }): { field: "otherText" | "reviseNote" | "note" | null; revise: number } {
  if ((decision.kind ?? "single") !== "single") return { field: null, revise: -1 };
  if (!decision.workflow_run_id && !decision.card) return { field: "otherText", revise: -1 };
  const revise = decision.options.findIndex((o) => takesReviseNote(o));
  if (revise < 0) return { field: null, revise: -1 };
  return { field: decision.card ? "note" : "reviseNote", revise };
}

/** A pick with what was typed in the card's box: the words follow the option's name ("Build: bigger map"), so the agent
 *  reads the choice first and a run still routes on the option. A Revise's are its note. */
export function pickWithWords(option: { label?: string; route?: string } | undefined, index: number, words: string): DecisionAnswerInput & { index: number } {
  const t = words.trim();
  if (!t) return { index };
  const name = takesReviseNote(option) ? "Revise" : designOptionName(option).replace(/^\[.\]\s*/, "");
  return { index, text: `${name}: ${t}` };
}

/** Words typed in a card's open box hold its other options until they are sent or cleared, so a pick never answers
 *  and drops them without a word (CC-design-5, CC-store-2). A Revise is never held: pressing it sends the words. Nor is
 *  any option of a design card, whose box asks what should change: the words go with the one pressed (pickWithWords).
 *  Elsewhere a few cards act on the text itself (the areas card), so a pick there never carries any. */
export function heldForWords(wordsTyped: boolean, option: { label?: string; route?: string } | undefined, decision?: (Parameters<typeof isDesignCard>[0] & { card?: unknown }) | null): string | undefined {
  return wordsTyped && !takesReviseNote(option) && !(isDesignCard(decision) && !decision?.card) ? tActive("Send or clear your words") : undefined;
}

/** Whether an answer is the person talking to the asking session in their own words
 *  (not a structured option pick, a Revise gate note, a dismissal, a workflow gate,
 *  a silent card or a priority card). */
export function isOwnWordsTalk(
  decision: { workflow_run_id?: unknown; silent?: boolean | null; priority_card?: unknown } | null | undefined,
  input: DecisionAnswerInput,
): boolean {
  if (!decision || decision.workflow_run_id || decision.silent || decision.priority_card) return false;
  if ("dismiss" in input) return false;
  return input.index === undefined && input.json === undefined && !!input.text?.trim();
}
