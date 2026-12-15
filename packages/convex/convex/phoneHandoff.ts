// Handoff to Device: a person picks a session on one screen and their phone
// opens it the next time Codecast comes to the front there (on a Mac, hand a
// session to the phone before a walk). An account has one phone (push_token
// lives on users), so it has at most one handoff waiting: users.phone_handoff.
// The phone claims it when it becomes active (mobile lib/phoneHandoff.ts),
// which clears it, so it opens once.

import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { mutation, type MutationCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { canAccessConversation } from "./lib/access";
import { getAuthenticatedUserId } from "./permissions";
import { distinctShortRef, findConversationByAnyRefWhere } from "./conversationSessionLookup";

// A handoff is for picking the session up soon. One left waiting longer than
// this (the phone stayed shut) is dropped rather than yanking a later launch
// somewhere stale.
export const PHONE_HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;

/** Stamps the session the caller's phone opens next. Refuses a session the caller cannot open. */
export async function handOffToPhone(ctx: MutationCtx, userId: Id<"users">, conversationId: Id<"conversations">): Promise<void> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation || !(await canAccessConversation(ctx, userId, conversation))) {
    throw new Error("No session found to hand off");
  }
  await ctx.db.patch(userId, { phone_handoff: { conversation_id: conversationId, at: Date.now() } });
}

// The phone, on becoming active: the session waiting for it, once.
export const claim = mutation({
  args: {},
  handler: async (ctx): Promise<{ conversation_id: Id<"conversations"> } | null> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const handoff = (await ctx.db.get(userId))?.phone_handoff;
    if (!handoff) return null;
    await ctx.db.patch(userId, { phone_handoff: undefined });
    if (Date.now() - handoff.at > PHONE_HANDOFF_TTL_MS) return null;
    const conversation = await ctx.db.get(handoff.conversation_id);
    if (!conversation || !(await canAccessConversation(ctx, userId, conversation))) return null;
    return { conversation_id: handoff.conversation_id };
  },
});

// `cast phone [session]`. body: { api_token, session }.
export const cliHandOff = mutation({
  args: { session: v.string(), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const conversation = await findConversationByAnyRefWhere(ctx, args.session, (c) => canAccessConversation(ctx, userId, c as any));
    if (!conversation) throw new Error(`No session found for "${args.session}"`);
    await handOffToPhone(ctx, userId, conversation._id as Id<"conversations">);
    return { short_id: await distinctShortRef(ctx, conversation), title: conversation.title ?? null };
  },
});
