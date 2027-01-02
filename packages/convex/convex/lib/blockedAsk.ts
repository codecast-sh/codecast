// What a blocked session asks of its person, and whether its alert still
// should go: the part its text (channels/textRail) and its phone push
// (pushRouter) share. Like decisionRing it has no pushRouter import, so the
// push flush can re-check a staged push without closing a cycle through
// lib/blockedPush.ts.
import { decisionPushOn } from "@codecast/shared/contracts";
import { askRepeatsCard } from "@codecast/shared/contracts/askRepeatsCard";
import type { Doc, Id } from "../_generated/dataModel";
import { blockedRowsOf } from "./blockedTold";
import { lineNoticesCard, queueRowWaits, ringsPhone } from "./decisionRing";
import { waitAudienceOf } from "./inboxOwners";
import { sessionNotifyLevel } from "./sessionWatch";

type Ctx = { db: any };

/**
 * The person a session's own pin speaks to now: its primary owner, else who
 * runs it, as long as its wait reaches them (waitAudienceOf), else the first
 * person it does reach.
 */
export async function blockedPersonOf(ctx: Ctx, conv: Doc<"conversations">): Promise<Id<"users"> | null> {
  const first = (conv.owner_user_id ?? conv.user_id) as Id<"users">;
  const audience = await waitAudienceOf(ctx, conv, { agentReachable: false });
  if (!audience || audience.people.some((id) => String(id) === String(first))) return first;
  return (audience.people[0] as Id<"users"> | undefined) ?? null;
}

/** Whether a staged alert still has its reader: the session is blocked, asks this person, and they have not muted it. */
export async function blockedAsksStill(ctx: Ctx, conv: Doc<"conversations"> | null, userId: Id<"users">): Promise<boolean> {
  if (!conv || conv.thread_state_status !== "blocked" || conv.inbox_killed_at) return false;
  if (String(await blockedPersonOf(ctx, conv)) !== String(userId)) return false;
  const user = await ctx.db.get(userId);
  return !!user && (await sessionNotifyLevel(ctx, user, conv)) !== "muted";
}

/** A decision that still asks something of this person, or null. */
export async function decisionStillWaits(ctx: Ctx, decisionId: Id<"session_decisions">, userId: Id<"users">): Promise<any | null> {
  const d = await ctx.db.get(decisionId);
  if (!d || !ringsPhone(d)) return null;
  const queued = await ctx.db.query("decision_inbox").withIndex("by_decision", (q: any) => q.eq("decision_id", d._id)).collect();
  return queued.some((r: any) => queueRowWaits(r, userId)) ? d : null;
}

/**
 * This session's own cards that ask this person what the blocked pin asks
 * (askRepeatsCard): `waiting` in their queue, and whether one is still
 * `reading`, with the readers who may yet pass it to them.
 */
export async function cardsForAsk(ctx: Ctx, conversationId: Id<"conversations">, ask: string, userId: Id<"users">): Promise<{ waiting: any[]; reading: boolean }> {
  const cards = async (status: string) =>
    (await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", status)).collect())
      .filter((d: any) => askRepeatsCard(ask, d));
  const waiting: any[] = [];
  for (const d of await cards("pending")) if (await decisionStillWaits(ctx, d._id, userId)) waiting.push(d);
  // The people it will ask are on the card, so one meant for somebody else holds nobody's alert.
  const mayPass = (d: any) =>
    ringsPhone({ ...d, status: "pending" }) &&
    (d.asked_user_ids ?? [d.user_id]).some((id: any) => String(id) === String(userId)) &&
    !(d.checks ?? []).some((c: any) => c.verdict !== "pass");
  return { waiting, reading: (await cards("checking")).some(mayPass) };
}

/** Whether one of this session's own cards already rings this person for the same ask, or may yet once read. */
export async function cardSpeaksFor(ctx: Ctx, conversationId: Id<"conversations">, ask: string, userId: Id<"users">): Promise<"yes" | "maybe" | "no"> {
  const { waiting, reading } = await cardsForAsk(ctx, conversationId, ask, userId);
  if (waiting.some((d) => !lineNoticesCard(d))) return "yes";
  return reading ? "maybe" : "no";
}

/**
 * A staged blocked push as the flush finds it. "drop": the session no longer
 * waits on this person, or its own card rings for the same ask, which is the one a person can
 * answer. "hold": that card is still with its readers.
 */
export async function blockedPushVerdict(ctx: Ctx, row: { user_id: Id<"users">; data?: any }, user: { notification_preferences?: any }): Promise<"send" | "hold" | "drop"> {
  const conv = row.data?.conversationId ? await ctx.db.get(row.data.conversationId) : null;
  if (!(await blockedAsksStill(ctx, conv, row.user_id))) return "drop";
  // Switched off since it was staged.
  if (!decisionPushOn(user.notification_preferences)) return "drop";
  const ask = (await blockedRowsOf(ctx, conv._id, row.user_id))[0]?.message;
  if (!ask) return "drop";
  const card = await cardSpeaksFor(ctx, conv._id, ask, row.user_id);
  return card === "yes" ? "drop" : card === "maybe" ? "hold" : "send";
}
