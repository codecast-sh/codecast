import type { Doc } from "../_generated/dataModel";

// The fields the answer bubble and an open card drawn from a reference render:
// the question, the options with the chosen one, the agent's reasoning, and the
// time it is good until. Shared by the by-id and by-answer
// lookups so both return the identical shape. The Doc parameter type is what
// keeps the query return types (and so the web bubble) fully typed.
export function answerBubbleShape(row: Doc<"session_decisions">) {
  return {
    _id: row._id,
    short_id: row.short_id,
    conversation_id: row.conversation_id,
    question: row.question,
    context_md: row.context_md,
    kind: row.kind,
    category: row.category,
    options: row.options,
    form: row.form,
    report_slug: row.report_slug,
    card: row.card,
    // Every caller has checked the viewer may receive the row: a card's row reaches its person only (lib/priorityCardAccess).
    priority_card: row.priority_card,
    run: row.run,
    touch_id: row.touch_id,
    doc_id: row.doc_id,
    blocking: row.blocking,
    default_option: row.default_option,
    status: row.status,
    answer_index: row.answer_index,
    answer_text: row.answer_text,
    answer_json: row.answer_json,
    answer_unconfirmed: row.answer_unconfirmed,
    until: row.until ?? null,
    answered_by: row.answered_by,
    task_id: row.task_id,
    station: row.station,
    stack_id: row.stack_id,
    created_at: row.created_at,
    resolved_at: row.resolved_at,
  };
}
