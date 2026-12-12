// "Only my top priorities" on the server (shared/contracts/priorityFocus):
// whether one session's alert to one person is held. Read by every gate that
// interrupts a person about a session: lib/sessionNotify (waits, permission
// asks, errors), notifications' hourly fold-up, lib/decisionPush (cards) and
// the blocked text (conversations.ts). Leaf: no function definitions, so the
// hot paths import it freely.

import type { Doc, Id } from "../_generated/dataModel";
import { focusOn, focusVerdict, type PriorityFocus } from "@codecast/shared/contracts/priorityFocus";
import { activeGroup, positionsOf, type GroupRead } from "./priorityGroup";
import { sessionSettingOf } from "./sessionWatch";

type Ctx = { db: any };
type FocusUser = Pick<Doc<"users">, "_id"> & { priority_focus?: PriorityFocus | Doc<"users">["priority_focus"] };
type FocusConv = Pick<Doc<"conversations">, "_id"> & {
  user_id?: Id<"users">;
  owner_user_id?: Id<"users">;
  priority_id?: Id<"priorities">;
  parent_conversation_id?: Id<"conversations">;
};

/** How far up a worker's parents the priority is looked for: a worker is never placed itself (lib/priorityLinks inheritLink), so this walk is how it reaches its parent's priority. */
const PARENT_HOPS = 3;

/** The priority a session serves: its own, else the nearest parent's. */
async function sessionPriorityId(ctx: Ctx, conv: FocusConv): Promise<Id<"priorities"> | null> {
  let at: FocusConv | null = conv;
  for (let hop = 0; at && hop <= PARENT_HOPS; hop++) {
    if (at.priority_id) return at.priority_id;
    at = at.parent_conversation_id ? await ctx.db.get(at.parent_conversation_id) : null;
  }
  return null;
}

export type OwnPriority = { ids: string[]; rank: number | null; short_id: string; title: string };

/**
 * The session's priority when it is one of `userId`'s own: its id, then the
 * ids it was reached through when it was merged into another, and its rank
 * among their active ones in its workspace (null when not active).
 */
export async function ownPriority(ctx: Ctx, userId: Id<"users">, conv: FocusConv, readGroup: GroupRead = activeGroup): Promise<OwnPriority | null> {
  const first = await sessionPriorityId(ctx, conv);
  if (!first) return null;
  const via: string[] = [];
  let p: Doc<"priorities"> | null = await ctx.db.get(first);
  for (let hop = 0; p?.status === "merged" && p.merged_into && hop < PARENT_HOPS; hop++) {
    via.push(String(p._id));
    p = await ctx.db.get(p.merged_into);
  }
  if (!p || String(p.user_id) !== String(userId)) return null;
  const rank = p.status === "active" ? positionsOf(await readGroup(ctx, userId, p.workspace)).get(String(p._id)) ?? null : null;
  return { ids: [String(p._id), ...via], rank, short_id: p.short_id, title: p.title };
}

/** Whether the person runs or owns the session. Focus governs only those: what another person's session sends them is addressed to them, and rings. */
export function ownSession(userId: Id<"users">, conv: FocusConv): boolean {
  return String(conv.user_id) === String(userId) || String(conv.owner_user_id ?? "") === String(userId);
}

export type FocusReason = "off" | "not_yours" | "session_setting" | "in_set" | "out_of_set" | "unfiled_rings" | "unfiled_held";

/** Why focus rings or holds one session's alert to one person: what `cast notify focus --why` prints. */
export async function focusExplain(ctx: Ctx, user: FocusUser, conv: FocusConv, readGroup?: GroupRead): Promise<{ held: boolean; reason: FocusReason; priority: OwnPriority | null }> {
  const focus = user.priority_focus as PriorityFocus | undefined;
  if (!focusOn(focus)) return { held: false, reason: "off", priority: null };
  if (!ownSession(user._id, conv)) return { held: false, reason: "not_yours", priority: null };
  const setting = await sessionSettingOf(ctx, user._id, conv._id);
  if (setting && setting.notify !== "muted") return { held: false, reason: "session_setting", priority: null };
  const mine = await ownPriority(ctx, user._id, conv, readGroup);
  const held = focusVerdict(focus, mine) === "hold";
  const reason: FocusReason = mine ? (held ? "out_of_set" : "in_set") : held ? "unfiled_held" : "unfiled_rings";
  return { held, reason, priority: mine };
}

/**
 * Whether focus holds this session's alert to this person: their focus is on,
 * the session is theirs (they run or own it), they have not set it to ring
 * (its own notify setting, "all" or "needs_input"), and it serves none of
 * their priorities in the focus set.
 */
export async function focusHolds(ctx: Ctx, user: FocusUser, conv: FocusConv | null | undefined, readGroup?: GroupRead): Promise<boolean> {
  if (!focusOn(user.priority_focus as PriorityFocus | undefined) || !conv) return false;
  return (await focusExplain(ctx, user, conv, readGroup)).held;
}
