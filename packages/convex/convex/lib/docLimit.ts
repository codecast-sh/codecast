// A document limited to its owner (docLimits.ts). Access stays the one
// equality on `docs.workspace`: while limited it holds `user:<owner>`, and
// `docs.owner_limit` keeps what opening writes back. Writers read that field,
// and no access check may look at it. One reader does, lib/limitedDoc.ts, for
// what shows a document to people who may not be able to open it.
import type { Id } from "../_generated/dataModel";

export type OwnerLimit = { workspace: string; readers?: Id<"users">[] };
type LimitedRow = { user_id: unknown; workspace?: string; owner_limit?: OwnerLimit };

export const isLimitedToOwner = (row: { owner_limit?: unknown } | null | undefined): boolean => !!row?.owner_limit;

/** `row` with the key it opens with, for the rules that say which key a row should hold. */
export const asOpened = <T extends LimitedRow>(row: T): T => (row.owner_limit ? { ...row, workspace: row.owner_limit.workspace } : row);

/** The patch that gives `row` the workspace `key`, or null when it has it. A
 *  limited document stays limited: the key is kept for when it is opened. */
export function workspacePatch(row: LimitedRow, key: string): { workspace?: string; owner_limit?: OwnerLimit } | null {
  if (!row.owner_limit) return row.workspace === key ? null : { workspace: key };
  const own = `user:${String(row.user_id)}`;
  if (row.owner_limit.workspace === key && row.workspace === own) return null;
  return { ...(row.workspace === own ? {} : { workspace: own }), owner_limit: { ...row.owner_limit, workspace: key } };
}

/** May this document's title and goal be copied onto a plan? A limited one
 *  writes only onto a plan that is its owner's alone too. */
export function mayCopyToPlan(doc: LimitedRow | null | undefined, plan: { workspace?: string }): boolean {
  return !doc?.owner_limit || plan.workspace === doc.workspace;
}
