// What a surface that shows a document through something else may show of one
// that is limited to its owner. A decision has readers of its own
// (userMayRead), and being asked is enough to read the document attached to it.
// A limited document is the exception: it opens for whoever may open the
// document itself (canAccessDoc), and everybody else sees fixed words in place
// of its title and text. So every read names who is asking.
// lib/limitedDoc.guard.test.ts fails on a module that gets the row itself.
import type { Doc, Id } from "../_generated/dataModel";
import { CLOSED_DECISION_DOC } from "@codecast/shared/contracts/changeCard";
import { canAccessDoc } from "./access";
import { isLimitedToOwner } from "./docLimit";

/** `null` is nobody in particular: a page anyone may open, a result others read. */
export type DocViewer = Id<"users"> | null;

/** Whether a limit leaves `doc` readable to `viewer`. The workspace key can't
 *  say so: a personal document and a limited one both carry `user:<owner>`, and
 *  the first has always been shown through what it hangs on. So this looks at
 *  the limit itself, and only takes away: on a limited document canAccessDoc
 *  decides; any other is the caller's own question, as ever. */
export async function limitLeavesOpen(ctx: { db: any }, doc: Doc<"docs">, viewer: DocViewer): Promise<boolean> {
  return !isLimitedToOwner(doc) || (!!viewer && (await canAccessDoc(ctx, viewer, doc)));
}

type DecisionDocRead = { state: "none" } | { state: "closed"; id: Id<"docs"> } | { state: "open"; doc: Doc<"docs"> };
type Attached = { doc_id?: Id<"docs"> };

export async function readDecisionDoc(ctx: { db: any }, decision: Attached, viewer: DocViewer): Promise<DecisionDocRead> {
  const doc: Doc<"docs"> | null = decision.doc_id ? await ctx.db.get(decision.doc_id) : null;
  if (!doc) return { state: "none" };
  return (await limitLeavesOpen(ctx, doc, viewer)) ? { state: "open", doc } : { state: "closed", id: doc._id };
}

/** The document as a decision's surfaces show it, in one shape: a client that knows nothing of limits draws the fixed words. */
export async function shownDecisionDoc(ctx: { db: any }, decision: Attached & { created_at?: number }, viewer: DocViewer) {
  const read = await readDecisionDoc(ctx, decision, viewer);
  if (read.state === "none") return null;
  if (read.state === "closed") return { _id: read.id, title: CLOSED_DECISION_DOC, content: CLOSED_DECISION_DOC, updated_at: decision.created_at ?? 0 };
  const { _id, title, content, updated_at } = read.doc;
  return { _id, title, content, updated_at };
}
