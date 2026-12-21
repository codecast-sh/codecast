// Whether a conversation may hold one person's own mail and texts.
//
// Anything an agent reads lands in its transcript, so a person's mail, their
// iMessages, and the texts they send to codecast's own number may enter a
// conversation only when nobody but that person can read it (decision
// sd-5121, docs/proposals/personal-integrations.md). Every path that puts
// personal data into a conversation asks this first: the Linq inbound
// webhook before it delivers a text, and the mail and iMessage routes before
// they answer a session.
//
// The check covers every way someone else can read a conversation: the team
// (isConversationTeamVisible, which follows the owner's membership level and
// the session's own visibility), a share link, the public profile pin, a
// co-owner, and a team that owns the session as a whole. A blocked result
// names the first reason found, so the caller can tell the person what to
// change.

import type { Id } from "../_generated/dataModel";
import { isConversationTeamVisible } from "../privacy";

export type PersonalDataBlock =
  | "not_owner"
  | "team_visible"
  | "share_link"
  | "public_profile"
  | "co_owned"
  | "team_owned";

export type PersonalDataAccess = { ok: true } | { ok: false; reason: PersonalDataBlock };

type ConversationLike = {
  _id: Id<"conversations">;
  user_id: Id<"users">;
  is_private: boolean;
  team_id?: Id<"teams">;
  team_visibility?: string;
  started_at?: number;
  share_token?: string;
  profile_pinned_at?: number;
  team_owner_team_id?: Id<"teams">;
};

export async function personalDataAccess(
  ctx: { db: any },
  conversation: ConversationLike,
  ownerId: Id<"users">,
): Promise<PersonalDataAccess> {
  if (conversation.user_id !== ownerId) return { ok: false, reason: "not_owner" };
  if (await isConversationTeamVisible(ctx, conversation as any)) return { ok: false, reason: "team_visible" };
  if (conversation.share_token) return { ok: false, reason: "share_link" };
  if (conversation.profile_pinned_at) return { ok: false, reason: "public_profile" };

  const owners: Array<{ user_id: Id<"users"> }> = await ctx.db
    .query("session_owners")
    .withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversation._id))
    .collect();
  if (owners.some((row) => row.user_id !== ownerId)) return { ok: false, reason: "co_owned" };

  if (conversation.team_owner_team_id) return { ok: false, reason: "team_owned" };
  const teamOwner = await ctx.db
    .query("session_team_owners")
    .withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversation._id))
    .first();
  if (teamOwner) return { ok: false, reason: "team_owned" };

  return { ok: true };
}

// The words a person or an agent reads when a conversation is refused.
export const PERSONAL_DATA_BLOCK_WORDS: Record<PersonalDataBlock, string> = {
  not_owner: "This session belongs to someone else.",
  team_visible: "Your team can read this session.",
  share_link: "This session has a share link.",
  public_profile: "This session is pinned to your public profile.",
  co_owned: "Someone else co-owns this session.",
  team_owned: "A team owns this session.",
};
