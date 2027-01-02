// The rows a shepherd's wake rules read, whichever table holds them.
//
// A pull request the App serves is a `pull_requests` row. One a person's own machine reads is a
// `watched_pull_requests` row (docs/architecture/pull-requests.md S7). Both carry the shepherd's fields under the
// same names, so the rules (prWakeBatch, prWakeUnread, prWakeReasons, prWakePrompt, prOutstanding, prCardStatus)
// are written once and take a WakeRow: a snapshot to read, and a patch by id, which `ctx.db.get/patch` already do
// for an id of either table. What differs is only here: which rows a session shepherds, how to lay parts on a row,
// and what a briefing lists. A leaf: no Convex functions.

import type { Doc, Id } from "../_generated/dataModel";
import { withPrParts, type PrPart } from "./prParts";

type Pr = Doc<"pull_requests">;
type Watched = Doc<"watched_pull_requests">;

/** What every wake rule reads of a pull request: the fields both tables hold under the same names. */
export type WakeRow = Pick<
  Pr,
  | "repository" | "number" | "title" | "state" | "author_github_username" | "author_github_id" | "head_ref" | "base_ref" | "head_sha"
  | "draft" | "mergeable" | "mergeable_state" | "review_decision" | "checks" | "checks_state" | "behind_by" | "base_sha"
  | "requested_reviewers" | "task_ids" | "created_at" | "updated_at"
  | "shepherd_conversation_id" | "shepherd_enabled" | "shepherd_task_id" | "shepherd_state" | "shepherd_state_at"
  | "shepherd_last_wake_at" | "shepherd_unheard_at" | "shepherd_last_wake_reason" | "shepherd_last_wake_reasons" | "shepherd_wake_count" | "shepherd_pending_reasons"
  | "shepherd_wake_chain_until" | "shepherd_wakes" | "shepherd_wake_task_id" | "shepherd_noise_wakes"
> & { _id: Id<"pull_requests"> | Id<"watched_pull_requests">; team_id?: Id<"teams">; readers?: Array<{ login: string; id?: string }> };

export type WakeRowId = WakeRow["_id"];

/** A row of the person's own table: it names its owner's workspace and has no team. */
export const isWatched = (row: { workspace?: unknown } | null | undefined): row is Watched => typeof row?.workspace === "string";

/** Every pull request a session shepherds, of both kinds. */
export async function shepherdRowsOf(ctx: { db: any }, conversationId: Id<"conversations">): Promise<WakeRow[]> {
  const [apps, mine] = await Promise.all([
    ctx.db.query("pull_requests").withIndex("by_shepherd_conversation", (q: any) => q.eq("shepherd_conversation_id", conversationId)).collect(),
    ctx.db.query("watched_pull_requests").withIndex("by_shepherd_conversation", (q: any) => q.eq("shepherd_conversation_id", conversationId)).collect(),
  ]);
  return [...apps, ...mine];
}

/** The row with the parts a pull_requests row keeps aside laid on; a watched row holds all of its own. */
export async function withParts<T extends { _id: unknown; workspace?: unknown }>(ctx: { db: any }, row: T, parts?: readonly PrPart[]): Promise<T> {
  return isWatched(row as any) ? row : await withPrParts(ctx, row as any, parts) as T;
}

/** One row of either table with its parts, or null. */
export async function readWakeRow(ctx: { db: any }, id: WakeRowId, parts?: readonly PrPart[]): Promise<WakeRow | null> {
  const row = await ctx.db.get(id);
  return row ? await withParts(ctx, row, parts) : null;
}
