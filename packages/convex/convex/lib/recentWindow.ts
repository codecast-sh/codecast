// The inbox scan's recent window (conversations scanInboxConversations): which
// unfiled rows may take a seat, the person's own rows read apart from the
// agents', and the cut once non-members have left.
import type { Id } from "../_generated/dataModel";
import { HISTORY_IMPORT_INBOX_MS, shouldShowInInbox } from "@codecast/shared/contracts";

/** The filter every recent read applies: live or completed, and not a stale
 *  history import (isStaleHistoryImport, as the replica's inWorkingSet reads it). */
export const recentEligible = (now: number) => (q: any) => q.and(
  q.or(q.eq(q.field("status"), "active"), q.eq(q.field("status"), "completed")),
  q.or(q.neq(q.field("history_import"), true), q.gte(q.field("updated_at"), now - HISTORY_IMPORT_INBOX_MS)),
);

/** The person's own unfiled rows, newest first. Under the owners model most of
 *  what runs on a busy account is an agent's (a role's runs, a lead's workers),
 *  and those rows leave the scan only after the shared recent window has given
 *  them its seats: with 200 of them fresher, a session waiting on the person
 *  was in no list at all. Read on their own, no agent's row can take their
 *  seat. A row another person owns is left out for the same reason; one the
 *  viewer owns by an owner row has the owned window. Rows off the model are
 *  all the runner's, whatever their role or parent, so the shared window
 *  serves those. */
export function ownPlainRows(ctx: { db: any }, userId: Id<"users">, isSubagent: false | undefined, at: { now: number; cutoff: number; take: number }): Promise<any[]> {
  return ctx.db
    .query("conversations")
    .withIndex("by_user_own_plain_updated", (q: any) => q
      .eq("user_id", userId)
      .eq("is_subagent", isSubagent)
      .eq("org_role_id", undefined)
      .eq("parent_conversation_id", undefined)
      .eq("inbox_pinned_at", undefined)
      .eq("inbox_dismissed_at", undefined)
      .eq("inbox_stashed_at", undefined)
      .eq("inbox_snoozed_until", undefined)
      .gte("updated_at", at.cutoff))
    .order("desc")
    .filter((q: any) => q.and(
      recentEligible(at.now)(q),
      q.eq(q.field("owner_user_id"), undefined),
      q.neq(q.field("role_started"), true),
    ))
    .take(at.take);
}

/** The two recent reads together can hold more than the window: the ids past
 *  its newest `cap` members, as the shared selection cuts it. `kept` names the
 *  rows that hold a seat of another kind. */
export function recentPastCap(read: any[], byId: ReadonlyMap<string, any>, cap: number, kept: (id: string) => boolean): string[] {
  return [...new Set(read.map((c) => String(c._id)))]
    .filter((id) => byId.has(id) && shouldShowInInbox(byId.get(id)) && !kept(id))
    .sort((a, b) => byId.get(b).updated_at - byId.get(a).updated_at)
    .slice(cap);
}
