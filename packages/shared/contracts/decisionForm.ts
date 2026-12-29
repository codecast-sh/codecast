import { decisionAnswerLabel } from "./decisionAnswers";
import { escapeTagAttr } from "./machineMessages";

// What answers a decision's form (`cast decide --kind form`), for every client and the server.
//
// Each field starts unanswered, and a form is an answer only once every field has one. Apps from before this rule began a
// menu on its first choice and a yes/no on No and sent those untouched, so an answer that does not say each field was
// chosen (DecisionAnswerInput.chosen) may hold values nobody picked: `maybeUntouched` names them.

export interface DecisionFormField {
  key: string;
  label: string;
  type: "text" | "number" | "select" | "bool";
  options?: string[];
}
export interface DecisionForm {
  fields: DecisionFormField[];
}

/** The mark on a field nobody is known to have chosen, on every surface. */
export const UNCONFIRMED = "Not confirmed";

type Values = Record<string, unknown> | null | undefined;
type Fields = readonly DecisionFormField[] | undefined;

/** Whether `value` answers the field. A chosen No and a zero do; a choice an edit took off the menu does not. */
export function answersField(field: DecisionFormField, value: unknown): boolean {
  if (field.type === "bool") return typeof value === "boolean";
  if (value === undefined || value === null || value === "") return false;
  return field.type !== "select" || !field.options || field.options.includes(value as string);
}

/** The fields still waiting for an answer, in the form's order. */
export const unansweredFields = (fields: Fields, values: Values): DecisionFormField[] => (fields ?? []).filter((f) => !answersField(f, values?.[f.key]));

/** Whether an answer to a form leaves fields out: only a value for every field, or the person's own words, answers one. */
export const leavesFieldsOut = (d: { kind?: string; form?: DecisionForm }, answer: { text?: string; json?: any }): boolean =>
  d.kind === "form" && !(answer.json === undefined && answer.text?.trim()) && unansweredFields(d.form?.fields, answer.json).length > 0;

/** The keys of the fields an older app may have filled in by itself: a menu on its first choice, a yes/no on No. */
export const maybeUntouched = (fields: Fields, values: Values): string[] =>
  (fields ?? []).filter((f) => (f.type === "bool" ? values?.[f.key] === false : f.type === "select" && !!f.options?.length && values?.[f.key] === f.options[0])).map((f) => f.key);

/** The labels of the fields named by `keys`, a key standing for one an edit removed. */
export const fieldLabels = (fields: Fields, keys: readonly string[]): string[] => keys.map((k) => fields?.find((f) => f.key === k)?.label ?? k);

/** A form value as a person reads it. */
export const formValueWords = (value: unknown): string => (value === true ? "Yes" : value === false ? "No" : String(value ?? ""));

/** An answer on record as a person reads it: a form by its fields' labels ("Region: North; Send a notice: No"), any other
 *  as decisionAnswerLabel, whose keys for a form are the wording the server matches an answer's message on. */
export const answerWords = (d: { kind?: string; options: { label: string }[]; form?: DecisionForm; answer_index?: number; answer_text?: string; answer_json?: any }): string | undefined =>
  d.kind === "form" && !d.answer_text && d.answer_json && typeof d.answer_json === "object"
    ? Object.entries(d.answer_json).map(([k, v]) => `${fieldLabels(d.form?.fields, [k])[0]}: ${formValueWords(v)}`).join("; ")
    : decisionAnswerLabel(d, d);

/** "Not confirmed: Region, Size" for a form answer an older app may have filled in, or null. */
export const unconfirmedWords = (d: { form?: DecisionForm; answer_unconfirmed?: string[] }): string | null =>
  d.answer_unconfirmed?.length ? `${UNCONFIRMED}: ${fieldLabels(d.form?.fields, d.answer_unconfirmed).join(", ")}` : null;

const oneLine = (text: string) => escapeTagAttr(text.replace(/\s+/g, " ").trim());

/** What the asking session reads with an answer whose fields may be untouched, or null for any other. */
export function unconfirmedNote(d: { form?: DecisionForm; answer_json?: any; answer_unconfirmed?: string[] }): string | null {
  const keys = d.answer_unconfirmed;
  if (!keys?.length) return null;
  const named = fieldLabels(d.form?.fields, keys).map((label, i) => `${oneLine(label)} (${oneLine(formValueWords(d.answer_json?.[keys[i]]))})`);
  return `Confirm before you act on this: ${named.join(", ")}. The answer came from an older version of the app, which fills in a menu's first choice and No by itself, so the person may never have chosen ${keys.length === 1 ? "it" : "these"}. Ask them.`;
}
