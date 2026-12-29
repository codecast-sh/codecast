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

/** What a page or dashboard shows in place of a sheet's cells. */
export const CLOSED_SHEET = "This sheet is limited to its owner";

/** The document a `sheet` query names: an id, or its page's address. */
export const sheetIdOf = (ctx: { db: any }, ref: unknown): Id<"docs"> | null =>
  typeof ref === "string" ? ctx.db.normalizeId("docs", ref.replace(/^.*\/docs\//, "").replace(/[/?#].*$/, "")) : null;

export function sheetOfQuery(ctx: { db: any }, reader: string, argsJson: string): Id<"docs"> | null {
  if (reader !== "sheet") return null;
  try {
    return sheetIdOf(ctx, JSON.parse(argsJson).doc);
  } catch {
    return null;
  }
}

/**
 * A stored query answer as `viewer` may have it: on a limited sheet the cells
 * go, those read before the limit too, and a fixed line stands in their place.
 * `page` is the published page it is served on: a decision's page that showed
 * the sheet when it was limited keeps the cells it had then (holdsItsCells).
 */
export async function withoutClosedCells<R extends { args_json: string; result_json?: string; error?: string; truncated?: boolean; attempted_at?: number }>(
  ctx: { db: any }, row: R, reader: string, viewer: DocViewer, page?: Id<"artifacts">,
): Promise<R> {
  const id = sheetOfQuery(ctx, reader, row.args_json);
  const doc: Doc<"docs"> | null = id ? await ctx.db.get(id) : null;
  if (!doc) return row;
  // Never due while it holds them. One published anew with another range has none to keep.
  if (page && doc.owner_limit?.pages?.includes(page) && (row.result_json || row.error)) return { ...row, attempted_at: Date.now() };
  if (await limitLeavesOpen(ctx, doc, viewer)) return row;
  return { ...row, result_json: undefined, truncated: undefined, error: CLOSED_SHEET };
}

/** Whether this answer stands still: on a decision's page that showed the sheet when it was limited, no newer cells are read until it is open again. */
export async function holdsItsCells(ctx: { db: any }, row: { reader: string; args_json: string; artifact_id: Id<"artifacts"> }): Promise<boolean> {
  const id = sheetOfQuery(ctx, row.reader, row.args_json);
  const doc: Doc<"docs"> | null = id ? await ctx.db.get(id) : null;
  return !!doc?.owner_limit?.pages?.includes(row.artifact_id);
}
