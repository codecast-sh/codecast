import type { SessionDecisionItem } from "../../store/inboxStore";

/** What the Decisions list's search box matches in the rows the store holds: the card's id and session, and its words
 *  (question, answer, options, context), the same words the server's search reads (convex lib/decisionParkWake). */
export const decisionSearchText = (d: SessionDecisionItem) =>
  [d.short_id ?? "", d.question, d.session_title ?? "", d.answer_text ?? "", ...d.options.flatMap((o) => [o.label, o.description ?? ""]), d.context_md ?? ""].join(" ");

/** Whether a row matches typed words as the list's own search box does. */
export const matchesDecisionSearch = (d: SessionDecisionItem, typed: string) => decisionSearchText(d).toLowerCase().includes(typed.trim().toLowerCase());
