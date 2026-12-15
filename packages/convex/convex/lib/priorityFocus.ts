// "Only my top priorities" on the server (shared/contracts/priorityFocus):
// whether one session's alert to one person is held. Read by every gate that
// interrupts a person about a session: lib/sessionNotify (waits, permission
// asks, errors), notifications' hourly fold-up, lib/decisionPush (cards), the
// blocked text (conversations.ts), trigger runs (agentTasks) and the Lock
// Screen strip (liveActivity). Leaf: no function definitions, so the hot paths
// import it freely.

import type { Doc, Id } from "../_generated/dataModel";
import { focusLines, focusRings, focusTopFor } from "@codecast/shared/contracts/priorityFocus";
import { activeGroup, positionsOf, type GroupRead } from "./priorityGroup";
import { sessionSettingOf } from "./sessionWatch";
import { sessionVisibility } from "./prioritySessionVisibility";
import { priorityOfOwnSession } from "./prioritySessionRow";

type Ctx = { db: any };
type FocusUser = Pick<Doc<"users">, "_id" | "priority_focus">;
type FocusConv = Pick<Doc<"conversations">, "_id" | "user_id"> & Partial<Pick<Doc<"conversations">, "owner_user_id" | "priority_id" | "parent_conversation_id" | "team_id" | "is_private" | "team_visibility" | "started_at" | "is_workflow_primary" | "workflow_run_id">>;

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

export type OwnPriority = { workspace: string; rank: number | null; short_id: string; title: string };

/**
 * The session's priority when it is one of `userId`'s own, followed through
 * merges to the one it went into, with its workspace and its rank among their
 * active ones there (null when not active).
 */
export async function ownPriority(ctx: Ctx, userId: Id<"users">, conv: FocusConv, readGroup: GroupRead = activeGroup): Promise<OwnPriority | null> {
  const first = await sessionPriorityId(ctx, conv);
  if (!first) return null;
  let p: Doc<"priorities"> | null = await ctx.db.get(first);
  for (let hop = 0; p?.status === "merged" && p.merged_into && hop < PARENT_HOPS; hop++) p = await ctx.db.get(p.merged_into);
  if (!p || String(p.user_id) !== String(userId)) return null;
  const rank = p.status === "active" ? positionsOf(await readGroup(ctx, userId, p.workspace)).get(String(p._id)) ?? null : null;
  return { workspace: p.workspace, rank, short_id: p.short_id, title: p.title };
}

/** Whether the person runs or owns the session. Focus governs only those: what another person's session sends them is addressed to them, and rings. */
export function ownSession(userId: Id<"users">, conv: FocusConv): boolean {
  return String(conv.user_id) === String(userId) || String(conv.owner_user_id ?? "") === String(userId);
}

export type FocusReason = "off" | "not_yours" | "session_setting" | "priority_session" | "all" | "in_top" | "out_of_top" | "no_priority";

export type FocusVerdict = { held: boolean; reason: FocusReason; workspace: string | null; top: number | null; priority: OwnPriority | null };

/**
 * Why focus rings or holds one session's alert to one person: what `cast
 * notify focus --why` prints. The session's workspace is its priority's, else
 * the one it counts in (lib/prioritySessionVisibility), and that workspace's
 * line decides.
 */
export async function focusExplain(ctx: Ctx, user: FocusUser, conv: FocusConv, readGroup?: GroupRead): Promise<FocusVerdict> {
  const none = { workspace: null, top: null, priority: null };
  if (!focusLines(user.priority_focus).length) return { held: false, reason: "off", ...none };
  if (!ownSession(user._id, conv)) return { held: false, reason: "not_yours", ...none };
  const setting = await sessionSettingOf(ctx, user._id, conv._id);
  if (setting && setting.notify !== "muted") return { held: false, reason: "session_setting", ...none };
  // A priority's own session reaches its person whatever the priority's rank, so a low-ranked one can still argue for attention.
  if (await priorityOfOwnSession(ctx, conv)) return { held: false, reason: "priority_session", ...none };
  const priority = await ownPriority(ctx, user._id, conv, readGroup);
  const workspace = priority?.workspace ?? (await sessionVisibility(ctx).workspaceOf(conv as Doc<"conversations">));
  const top = focusTopFor(user.priority_focus, workspace);
  const held = !focusRings(top, priority?.rank ?? null);
  const reason: FocusReason = top == null ? "all" : !priority ? "no_priority" : held ? "out_of_top" : "in_top";
  return { held, reason, workspace, top, priority };
}

/**
 * Whether focus holds this session's alert to this person: the session is
 * theirs (they run or own it), they have not set it to ring (its own notify
 * setting, "all" or "needs_input"), it is not a priority's own session, its
 * workspace has a top N, and it serves none of their top N priorities there.
 */
export async function focusHolds(ctx: Ctx, user: FocusUser, conv: FocusConv | null | undefined, readGroup?: GroupRead): Promise<boolean> {
  if (!focusLines(user.priority_focus).length || !conv) return false;
  return (await focusExplain(ctx, user, conv, readGroup)).held;
}
