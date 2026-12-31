// The children the inbox read draws on their parent's card under the owners
// model (conversations.ts enrichInboxSessionRow, computeInboxSessions, the
// crawl and byIds): which children a listed row reads, which of them ride the
// card, and the owner fields such a child row carries.
import type { Id } from "../_generated/dataModel";
import { ridesParentCard } from "@codecast/shared/contracts";
import { isAdoptedChild } from "../inboxFilters";
import { inboxOwnersOf } from "./inboxOwners";
import { isExpiredTemporary, teamReadLevelMemo } from "./access";
import { sessionOwnerRow } from "../sessionOwners";
import { mayBeTeamOwned } from "./viewerTriage";

// The children a listed row's read takes (newest by creation), and the cap on
// the adopted workers it reads past them. The web nest keeps the same set
// (store ownedChildrenOf).
const CHILDREN_HORIZON = 20;
const ADOPTED_CHILDREN_CAP = 50;

/** A listed row's children, newest first, up to the horizon. */
export async function newestChildren(ctx: { db: any }, parentId: Id<"conversations">): Promise<any[]> {
  return ctx.db
    .query("conversations")
    .withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", parentId))
    .order("desc")
    .take(CHILDREN_HORIZON);
}

// A row's children page, plus the sessions a person dragged under it
// (adopted_at): those are on its card however many newer children it has, so
// past a full page they are one more read. A read that never draws children on
// a card skips it (skipAdopted).
export async function withAdoptedChildren(ctx: any, parentId: Id<"conversations">, children: any[], skipAdopted: boolean): Promise<any[]> {
  if (skipAdopted || children.length < CHILDREN_HORIZON) return children;
  const adopted = await ctx.db
    .query("conversations")
    .withIndex("by_parent_adopted", (q: any) => q.eq("parent_conversation_id", parentId).gte("adopted_at", 0))
    .order("desc")
    .take(ADOPTED_CHILDREN_CAP);
  const seen = new Set(children.map((c: any) => c._id.toString()));
  return [...children, ...adopted.filter((c: any) => !seen.has(c._id.toString()))];
}

// A child drawn on its parent's card, in the slim child row: its parent still
// owns it (no role took it, nobody released it) and it is none of the viewer's
// own inbox rows. An owner seat or a wait escalated to the viewer makes it one,
// which the scan lists in the full row; released and role-owned children are
// seated by their own windows. Every feeder of the row (the inbox read, the
// crawl, byIds) asks this one rule, the shared ridesParentCard the web nest
// asks too, so the row is written and drawn one way whichever delivered it.
export function nestedOnParentCard(child: any, viewerId: Id<"users">, myOwnerRow: any | null): boolean {
  return ridesParentCard({ ...child, owners_model: true, implicit_owner: null, owned_by_me: !!myOwnerRow, owner_session_id: child.parent_conversation_id }, viewerId);
}

// The owners fields of such a child (inboxOwnerRowFields' shape), read off the
// child alone: its parent owns it, so it has no implicit owner and costs no
// owner read.
export function parentOwnedChildFields(child: any, parentId: Id<"conversations">): Record<string, unknown> {
  return {
    owners_model: true,
    implicit_owner: null,
    owner_session_id: parentId.toString(),
    role_started: child.role_started ?? null,
    owners_changed_at: child.owners_changed_at ?? null,
    pin_reopened_at: child.pin_reopened_at ?? null,
    parent_released_at: null,
    adopted_at: child.adopted_at ?? null,
    wait_up_at: child.wait_up_at ?? null,
    wait_up_count: child.wait_up_count ?? null,
    wait_up_person: child.wait_up_person?.toString() ?? null,
    needs_input_notified_key: child.needs_input_notified_key ?? null,
  };
}

// The row is one the inbox read sends as a child on its parent's card: a
// subagent child (enrichInboxSessionRow's test, adopted ones standing alone)
// under the owners model, whose parent is alive to own it, and
// nestedOnParentCard. The owner fields are the full row's own read, memoized,
// so asking costs nothing the full row would not.
export async function sentOnParentCard(ctx: any, conv: any, userId: Id<"users">, myOwnerRow: any | null): Promise<boolean> {
  if (!conv.parent_conversation_id || !(conv.is_subagent || !conv.parent_message_uuid) || isAdoptedChild(conv)) return false;
  if (!nestedOnParentCard(conv, userId, myOwnerRow)) return false;
  return !!(await inboxOwnersOf(ctx, conv))?.owner_session_id;
}

// Debug-only cost knobs for the temporary timing harness (debugTmp.ts): each
// flag skips one class of per-row reads so their cost can be measured from
// outside (Date.now() is frozen inside a query). Production callers pass only adopted.
export type InboxEnrichSkip = {
  children?: boolean;
  /** The adopted workers past a full children page: only a read that draws
   *  owned children on a card (the web's own inbox, its crawl) needs them. */
  adopted?: boolean;
  auq?: boolean;
  refs?: boolean;
};

/** Which of the sessions linked to a listed row (its children, a handoff) a
 *  viewer may be shown: the ones they run, the ones they own, and the ones a
 *  team of theirs is shown. Each passes on its own, never on the row's word. */
export function listingRule(
  ctx: { db: any },
  viewerId: Id<"users">,
  // The scan's own reads, where the caller has them.
  known: { ownerRowFor?: (conv: any) => Promise<any | null>; teamLevel?: ReturnType<typeof teamReadLevelMemo> } = {},
): (conv: any) => Promise<boolean> {
  const teamLevel = known.teamLevel ?? teamReadLevelMemo(ctx, viewerId);
  // No owner_user_id and no owning team means no owner rows at all (syncPrimaryOwnerCache).
  const ownerRowFor = known.ownerRowFor ?? (async (c: any) =>
    c.owner_user_id || mayBeTeamOwned(c) ? sessionOwnerRow(ctx, c._id, viewerId, c) : null);
  return async (c) => !isExpiredTemporary(c) && (
    String(c.user_id) === String(viewerId) || String(c.owner_user_id) === String(viewerId)
    || (await teamLevel(c)) !== "none" || !!(await ownerRowFor(c)));
}

const isPlanHandoff = (c: any) => c.parent_message_uuid === "plan-handoff" && !c.is_subagent;

/** The plan handoffs among `rows` by parent, newest first as newestChildren reads them. A session may repeat in `rows`. */
export function handoffsByParent(rows: any[]): Map<string, any[]> {
  const byParent = new Map<string, any[]>();
  for (const c of new Map(rows.map((r) => [String(r._id), r])).values()) {
    if (!c.parent_conversation_id || !isPlanHandoff(c)) continue;
    const pid = c.parent_conversation_id.toString();
    byParent.set(pid, [...(byParent.get(pid) ?? []), c]);
  }
  for (const handoffs of byParent.values()) handoffs.sort((a, b) => (b._creationTime ?? 0) - (a._creationTime ?? 0));
  return byParent;
}

/** The plan handoff a row points to: the first of `children` (newest first) its viewer may be shown. */
export async function listedHandoff(children: any[], listed: (conv: any) => Promise<boolean>): Promise<{ _id: string; title?: string } | undefined> {
  for (const c of children) {
    if (isPlanHandoff(c) && (await listed(c))) return { _id: c._id.toString(), title: c.title };
  }
  return undefined;
}

// An inbox row spells every absent optional as null, the spelling the
// sync-log cargo planner writes for an unset column (web lib/syncLogCargo
// planSessions). A key one feeder omits and another nulls replaces the whole
// row on every push of the other, so both row builders end here.
export function spellAbsentAsNull<T extends Record<string, any>>(row: T): T {
  for (const k of Object.keys(row)) if (row[k] === undefined) (row as any)[k] = null;
  return row;
}
