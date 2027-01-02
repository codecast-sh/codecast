import { v } from "convex/values";
import { internalMutation } from "./functions";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { PRIVATE_LOCK } from "./privacy";

// What lib/followNewRunner.ts writes when a move would change what a session's
// team may read: the level it had, on the session itself.
export const setTeamReading = internalMutation({
  args: { conversation_id: v.id("conversations"), level: v.union(v.literal("full"), v.literal("summary"), v.literal("private")) },
  handler: async (ctx, { conversation_id, level }): Promise<void> => {
    const conversation = await ctx.db.get(conversation_id);
    if (conversation) await patchConversationVisibility(ctx, conversation, level === "private" ? PRIVATE_LOCK : { team_visibility: level });
  },
});
