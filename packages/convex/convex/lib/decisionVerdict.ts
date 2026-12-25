// The verdict an answer settles a decision at, and the pure helpers around it:
// reading it off a resolved row, the one-line label the asking agent acts on,
// and validating a raw answer against the row's kind. Split out of
// sessionDecisions.ts so the queue's mutations and the run gates share them.
// With them, a form's answer as an app sends it (below), which the message
// rail reads too: conversations.ts and pendingMessages.ts load this file, so
// it stays a leaf (entryClosure.test.ts).
import { decisionAnswerLabel, parseDecisionAnswer } from "@codecast/shared/contracts";
import { fieldLabels, maybeUntouched, unansweredFields, unconfirmedNote } from "@codecast/shared/contracts/decisionForm";
import type { Doc, Id } from "../_generated/dataModel";

type DecisionKind = "single" | "multi" | "rank" | "form";
type DecisionRow = Doc<"session_decisions">;

export type Verdict = {
  // withdrawn: the asker took the question back (withdrawCore); it settles
  // like a dismissal so the ladder learns the fact, and never scores a grant.
  status: "answered" | "dismissed" | "withdrawn";
  answer_index?: number;
  answer_text?: string;
  answer_json?: any;
};

/** The verdict a resolved row stands at, or null while it is open (pending, with its readers, or only suggested). */
export function verdictOfRow(row: DecisionRow): Verdict | null {
  if (row.status === "answered") return { status: "answered", answer_index: row.answer_index, answer_text: row.answer_text, answer_json: row.answer_json };
  return row.status === "pending" || row.status === "checking" || row.status === "suggested" ? null : { status: row.status };
}

// The one line the asking agent acts on, per kind.
export function answerLabel(row: { kind?: string; options: { label: string }[] }, verdict: Verdict): string | undefined {
  if (verdict.status !== "answered") return undefined;
  return decisionAnswerLabel(row, verdict);
}

// Validate an answer against the row's kind. Returns the normalized verdict.
export function normalizeVerdict(row: DecisionRow, raw: Verdict): Verdict | { error: string } {
  if (raw.status === "dismissed") return { status: "dismissed" };
  const kind: DecisionKind = (row.kind ?? "single") as DecisionKind;
  const n = row.options.length;
  const inRange = (i: any) => Number.isInteger(i) && i >= 0 && i < n;
  if (kind === "single") {
    if (raw.answer_index === undefined && !raw.answer_text) return { error: "answer_index or answer_text required" };
    if (raw.answer_index !== undefined && !inRange(raw.answer_index)) return { error: "answer_index out of range" };
    return { status: "answered", answer_index: raw.answer_index, answer_text: raw.answer_text };
  }
  if (kind === "multi" || kind === "rank") {
    const list = Array.isArray(raw.answer_json) ? raw.answer_json : raw.answer_index !== undefined ? [raw.answer_index] : null;
    if (!list || list.length === 0) return { error: `${kind} answer needs a list of option indexes` };
    if (!list.every(inRange)) return { error: "an option index is out of range" };
    if (new Set(list).size !== list.length) return { error: "an option index repeats" };
    return { status: "answered", answer_json: list, answer_index: list[0], answer_text: raw.answer_text };
  }
  // form
  const values = raw.answer_json;
  if (!values || typeof values !== "object" || Array.isArray(values)) return { error: "form answer needs key=value pairs" };
  const fields = row.form?.fields ?? [];
  const left = fields.filter((f) => values[f.key] === undefined || values[f.key] === null);
  if (left.length) return { error: `form field${left.length === 1 ? "" : "s"} missing: ${left.map((f) => f.key).join(", ")}` };
  for (const f of fields) {
    const val = values[f.key];
    // Each value must match the field's declared type: the CLI coerces by
    // that type, and the web sends typed inputs; anything else is refused.
    if (f.type === "number" && !(typeof val === "number" && Number.isFinite(val))) return { error: `form field ${f.key} must be a number` };
    if (f.type === "bool" && typeof val !== "boolean") return { error: `form field ${f.key} must be true or false` };
    if (f.type === "text" && typeof val !== "string") return { error: `form field ${f.key} must be text` };
    if (f.type === "select" && (typeof val !== "string" || (f.options && !f.options.includes(val)))) {
      return { error: `form field ${f.key} must be one of: ${(f.options ?? []).join(", ")}` };
    }
  }
  return { status: "answered", answer_json: values, answer_text: raw.answer_text };
}

// A form's answer as an app sends it (the dispatch rail, sessionDecisions.resolve): every field must be answered, and
// one from an app that does not say each was chosen is marked with the fields it may have filled in by itself
// (shared/contracts/decisionForm). The asking session reads the mark with the answer.
type Patch = { status?: string; answer_index?: number; answer_text?: string; answer_json?: any };

/**
 * The mark an app's answer leaves on a form: the keys to confirm, or none. `error` refuses it, in words for the person:
 * a field left out, a value its field cannot hold, or possibly untouched fields on a run's card, which the run acts on
 * with no session reading the mark. Typed words answer a form whole, as they do any card.
 */
export function appFormAnswer(row: Pick<DecisionRow, "kind" | "form" | "options" | "workflow_run_id">, patch: Patch, chosen: boolean): { error: string } | { answer_unconfirmed?: string[] } {
  if (row.kind !== "form" || patch.status !== "answered") return {};
  if (patch.answer_json === undefined && patch.answer_index === undefined && patch.answer_text?.trim()) return { answer_unconfirmed: undefined };
  const fields = row.form?.fields;
  const left = unansweredFields(fields, patch.answer_json).filter((f) => patch.answer_json?.[f.key] === undefined || patch.answer_json[f.key] === null || patch.answer_json[f.key] === "");
  if (left.length) return { error: `Not answered: ${left.map((f) => f.label).join(", ")}` };
  const verdict = normalizeVerdict(row as DecisionRow, { status: "answered", answer_json: patch.answer_json, answer_text: patch.answer_text });
  if ("error" in verdict) return verdict;
  const keys = chosen ? [] : maybeUntouched(fields, patch.answer_json);
  if (keys.length && row.workflow_run_id) {
    return { error: `This version of the app can't tell whether you chose ${fieldLabels(fields, keys).join(", ")}. Update the app, or answer on the web.` };
  }
  return { answer_unconfirmed: keys.length ? keys : undefined };
}

/** The note a marked answer carries to the asking session, or null. */
const noteOf = (row: Pick<DecisionRow, "form" | "answer_json" | "answer_unconfirmed">): string | null =>
  row.answer_unconfirmed?.length ? unconfirmedNote(row.form?.fields, row.answer_unconfirmed, row.answer_json) : null;

/** The same on the note of a task waiting on the decision, whose worker may be another session. `named`: its readers may
 *  read the decision. */
export const waitNoteOf = (row: Pick<DecisionRow, "form" | "answer_unconfirmed">, named = true): string =>
  row.answer_unconfirmed?.length ? (named ? `not confirmed by the person: ${fieldLabels(row.form?.fields, row.answer_unconfirmed).join(", ")}` : "part of it is not confirmed by the person") : "";

/** An app's send of a decision's answer (formatDecisionAnswer) with the note under it; any other message as it came. */
export async function withUnconfirmedNote(ctx: { db: any }, conversationId: Id<"conversations">, content: string): Promise<string> {
  const said = parseDecisionAnswer(content);
  const id = said?.id ? ctx.db.normalizeId("session_decisions", said.id) : null;
  const row: DecisionRow | null = id ? await ctx.db.get(id) : null;
  if (!row || String(row.conversation_id) !== String(conversationId) || said!.answer !== decisionAnswerLabel(row, row)?.trim()) return content;
  const note = noteOf(row);
  return note ? `${content}\n\n${note}` : content;
}

/** The note as a message of its own, when the app's answer reached the session before the row it marks: the content to
 *  send, or null when the answer has not been sent yet (withUnconfirmedNote adds it then). */
export async function lateUnconfirmedNote(ctx: { db: any }, row: DecisionRow): Promise<string | null> {
  const note = noteOf(row);
  if (!note) return null;
  const label = decisionAnswerLabel(row, row)?.trim();
  const recent = await ctx.db.query("pending_messages").withIndex("by_conversation_created", (q: any) => q.eq("conversation_id", row.conversation_id)).order("desc").take(20);
  const sent = recent.some((m: Doc<"pending_messages">) => { const said = parseDecisionAnswer(m.content); return said?.id === String(row._id) && said.answer === label; });
  return sent ? `About the answer to ${row.short_id ?? "your question"}. ${note}` : null;
}
