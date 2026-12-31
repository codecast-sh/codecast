// Who may point a call at a session or a Slack channel. A fed session hears the
// room and its replies are copied into the room's chat, so the person who
// points at it has to be able to write to it, now and for as long as the call
// runs.
import type { Id } from "../_generated/dataModel";
import { sessionRoomConversationId } from "@codecast/shared/contracts";
import { findConversationByAnyRefWhere } from "../conversationSessionLookup";
import { canSendProductMessage } from "../pendingMessages";
import { canAccessChannel } from "../chatAccess";
import { isTeamMember } from "../privacy";
import { slackBotToken } from "./sealedPlaces";

/** The session a route names, when `userId` may feed it, else null. A session room's own session is its home: the room's
 *  door already decided who is in it. */
export async function routableSession(ctx: any, userId: Id<"users">, roomKey: string, target: string): Promise<any | null> {
  const own = sessionRoomConversationId(roomKey);
  return await findConversationByAnyRefWhere(ctx, target, async (conv: any) =>
    (!!own && String(conv._id) === own) || (await canSendProductMessage(ctx, userId, conv)));
}

/** The bot token for a Slack channel a route names: a linked channel (anchor_channels) whose anchor belongs to the
 *  transcript's team, or to the person the route speaks for; its workspace installation holds the token. A private Slack
 *  channel mirrored here takes words only from someone who can open its room. */
export async function slackTokenForRoute(ctx: any, args: { channel: string; team_id: Id<"teams">; as_user: Id<"users"> }): Promise<string | null> {
  const rows = await ctx.db
    .query("anchor_channels")
    .withIndex("by_surface_channel", (q: any) =>
      q.eq("surface", "slack").eq("channel_key", args.channel),
    )
    .collect();
  for (const row of rows) {
    const anchor = await ctx.db.get(row.anchor_id);
    const theirs = !!anchor && (anchor.team_id ? String(anchor.team_id) === String(args.team_id) : String(anchor.scope_user_id) === String(args.as_user));
    if (!theirs || (anchor.team_id && !(await isTeamMember(ctx, args.as_user, anchor.team_id)))) continue;
    const mirror = await ctx.db
      .query("slack_channel_links")
      .withIndex("by_workspace_channel", (q: any) => q.eq("workspace_id", row.workspace_key).eq("slack_channel_id", args.channel))
      .first();
    if (mirror?.slack_channel_private && !(await canAccessChannel(ctx, args.as_user, await ctx.db.get(mirror.chat_channel_id)))) continue;
    const install = await ctx.db
      .query("slack_installations")
      .withIndex("by_workspace", (q: any) => q.eq("workspace_id", row.workspace_key))
      .first();
    if (install?.bot_token) return slackBotToken(install);
  }
  return null;
}
