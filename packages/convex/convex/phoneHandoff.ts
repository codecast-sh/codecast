// Handoff to Device: a person picks a session on one screen and their phone
// opens it the next time Codecast comes to the front there (on a Mac, hand a
// session to the phone before a walk). An account has one phone (push_token
// lives on users), so it has at most one handoff waiting: users.phone_handoff.
// The phone claims it when it becomes active (mobile lib/phoneHandoff.ts),
// which clears it, so it opens once.

import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { mutation, type MutationCtx } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { canAccessConversation } from "./lib/access";
import { getAuthenticatedUserId } from "./permissions";
import { distinctShortRef, findConversationByAnyRefWhere } from "./conversationSessionLookup";

// A handoff is for picking the session up soon. One left waiting longer than
// this (the phone stayed shut) is dropped rather than yanking a later launch
// somewhere stale.
export const PHONE_HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;

const NOT_FOUND = "No session found to hand off";

// The web's Handoff to Device (dispatch handOffToPhone).
export const handOff = mutation({
  args: { conversation_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const id = ctx.db.normalizeId("conversations", args.conversation_id);
    // A session still starting has a client-made id the server cannot name yet.
    if (!id) throw new Error("This session is still starting; hand it off once it has");
    const conversation = await ctx.db.get(id);
    if (!conversation || !(await canAccessConversation(ctx, userId, conversation))) throw new Error(NOT_FOUND);
    await stamp(ctx, userId, conversation);
  },
});

// `cast phone [session]`. body: { api_token, session }.
export const cliHandOff = mutation({
  args: { session: v.string(), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const conversation = await findConversationByAnyRefWhere(ctx, args.session, (c) => canAccessConversation(ctx, userId, c as Doc<"conversations">));
    if (!conversation) throw new Error(`No session found for "${args.session}"`);
    await stamp(ctx, userId, conversation as Doc<"conversations">);
    return { short_id: await distinctShortRef(ctx, conversation), title: (conversation.title as string | undefined) ?? null };
  },
});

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

async function stamp(ctx: MutationCtx, userId: Id<"users">, conversation: Doc<"conversations">) {
  await ctx.db.patch(userId, { phone_handoff: { conversation_id: conversation._id, at: Date.now() } });
}
