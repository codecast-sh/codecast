// A form's answer as an app sends it (the dispatch rail, sessionDecisions.resolve): every field must be answered, and
// one from an app that does not say each was chosen is marked with the fields it may have filled in by itself
// (shared/contracts/decisionForm). The asking session reads the mark with the answer.
import { decisionAnswerLabel, parseDecisionAnswer } from "@codecast/shared/contracts";
import { fieldLabels, maybeUntouched, unansweredFields, unconfirmedNote } from "@codecast/shared/contracts/decisionForm";
import type { Doc, Id } from "../_generated/dataModel";
import { normalizeVerdict } from "./decisionVerdict";

type Row = Doc<"session_decisions">;
type Patch = { status?: string; answer_index?: number; answer_text?: string; answer_json?: any };

/**
 * The mark an app's answer leaves on a form: the keys to confirm, or none. `error` refuses it, in words for the person:
 * a field left out, a value its field cannot hold, or possibly untouched fields on a run's card, which the run acts on
 * with no session reading the mark. Typed words answer a form whole, as they do any card.
 */
export function appFormAnswer(row: Pick<Row, "kind" | "form" | "options" | "workflow_run_id">, patch: Patch, chosen: boolean): { error: string } | { answer_unconfirmed?: string[] } {
  if (row.kind !== "form" || patch.status !== "answered") return {};
  if (patch.answer_json === undefined && patch.answer_index === undefined && patch.answer_text?.trim()) return { answer_unconfirmed: undefined };
  const fields = row.form?.fields;
  const left = unansweredFields(fields, patch.answer_json).filter((f) => patch.answer_json?.[f.key] === undefined || patch.answer_json[f.key] === null || patch.answer_json[f.key] === "");
  if (left.length) return { error: `Not answered: ${left.map((f) => f.label).join(", ")}` };
  const verdict = normalizeVerdict(row as Row, { status: "answered", answer_json: patch.answer_json, answer_text: patch.answer_text });
  if ("error" in verdict) return verdict;
  const keys = chosen ? [] : maybeUntouched(fields, patch.answer_json);
  if (keys.length && row.workflow_run_id) {
    return { error: `This version of the app can't tell whether you chose ${fieldLabels(fields, keys).join(", ")}. Update the app, or answer on the web.` };
  }
  return { answer_unconfirmed: keys.length ? keys : undefined };
}

/** The note a marked answer carries to the asking session, or null. */
const noteOf = (row: Pick<Row, "form" | "answer_json" | "answer_unconfirmed">): string | null =>
  row.answer_unconfirmed?.length ? unconfirmedNote(row.form?.fields, row.answer_unconfirmed, row.answer_json) : null;

/** The same on the note of a task waiting on the decision, whose worker may be another session. `named`: its readers may
 *  read the decision. */
export const waitNoteOf = (row: Pick<Row, "form" | "answer_unconfirmed">, named = true): string =>
  row.answer_unconfirmed?.length ? (named ? `not confirmed by the person: ${fieldLabels(row.form?.fields, row.answer_unconfirmed).join(", ")}` : "part of it is not confirmed by the person") : "";

/** An app's send of a decision's answer (formatDecisionAnswer) with the note under it; any other message as it came. */
export async function withUnconfirmedNote(ctx: { db: any }, conversationId: Id<"conversations">, content: string): Promise<string> {
  const said = parseDecisionAnswer(content);
  const id = said?.id ? ctx.db.normalizeId("session_decisions", said.id) : null;
  const row: Row | null = id ? await ctx.db.get(id) : null;
  if (!row || String(row.conversation_id) !== String(conversationId) || said!.answer !== decisionAnswerLabel(row, row)?.trim()) return content;
  const note = noteOf(row);
  return note ? `${content}\n\n${note}` : content;
}

/** The note as a message of its own, when the app's answer reached the session before the row it marks: the content to
 *  send, or null when the answer has not been sent yet (withUnconfirmedNote adds it then). */
export async function lateUnconfirmedNote(ctx: { db: any }, row: Row): Promise<string | null> {
  const note = noteOf(row);
  if (!note) return null;
  const label = decisionAnswerLabel(row, row)?.trim();
  const recent = await ctx.db.query("pending_messages").withIndex("by_conversation_created", (q: any) => q.eq("conversation_id", row.conversation_id)).order("desc").take(20);
  const sent = recent.some((m: Doc<"pending_messages">) => { const said = parseDecisionAnswer(m.content); return said?.id === String(row._id) && said.answer === label; });
  return sent ? `About the answer to ${row.short_id ?? "your question"}. ${note}` : null;
}
