// A person's own Slack token, held for one team's Slack workspace. It serves
// that team only while the person is on it: every reader asks here, and leaving
// the team ends it (lib/teamMembershipEnd.ts).
import { slackPersonToken } from "./sealedPlaces";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { isTeamMember } from "../privacy";

type ReadCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type Token = Doc<"slack_user_tokens">;
type Link = Doc<"slack_channel_links">;

/** On a direct message whose owner disconnected, or whose workspace is connected again before they turned theirs on again. Turning them on clears it (slackSync.setDmSync). */
export const DM_RECONNECT_ERROR = "Turn on your Slack direct messages again to carry on";

/** Whether the token's person is still on the team its Slack workspace belongs to. An install of one person's own has no team to leave. */
export async function tokenStands(ctx: ReadCtx, token: Token): Promise<boolean> {
  const install = await ctx.db.get(token.installation_id);
  return !!install && (!install.team_id || (await isTeamMember(ctx as any, token.user_id, install.team_id)));
}

/** The person's own Slack token for this installation, if they connected their account and are still on its team. */
export async function userTokenFor(ctx: ReadCtx, installationId: Id<"slack_installations">, userId: Id<"users">): Promise<Token | null> {
  const token = await ctx.db
    .query("slack_user_tokens")
    .withIndex("by_installation_user", (q: any) => q.eq("installation_id", installationId).eq("user_id", userId))
    .first();
  return token && (await tokenStands(ctx, token)) ? { ...token, token: slackPersonToken(token) } : null;
}

/** Among the users a user event was delivered for, one whose DMs are on. */
export async function dmOwnerFor(ctx: ReadCtx, workspace: string, authedUsers: string[]): Promise<Token | null> {
  if (authedUsers.length === 0) return null;
  const install = await ctx.db
    .query("slack_installations")
    .withIndex("by_workspace", (q: any) => q.eq("workspace_id", workspace))
    .first();
  if (!install) return null;
  const tokens = await ctx.db
    .query("slack_user_tokens")
    .withIndex("by_installation_user", (q: any) => q.eq("installation_id", install._id))
    .collect();
  for (const t of tokens) {
    if (t.dm_sync?.enabled && authedUsers.includes(t.slack_user_id) && (await tokenStands(ctx, t))) return t;
  }
  return null;
}

/** The token a direct message is read with: its owner's, only while it stands and they have their direct messages on. */
export async function dmLinkToken(ctx: ReadCtx, link: Pick<Link, "owner_user_id">, installationId: Id<"slack_installations">): Promise<Token | null> {
  const owner = link.owner_user_id ? await userTokenFor(ctx, installationId, link.owner_user_id) : null;
  return owner?.dm_sync?.enabled ? owner : null;
}

/** Whether a link may flow as it stands. A channel is read with the app's token, a direct message needs dmLinkToken, so without that it stays paused. */
export async function linkMayFlow(ctx: ReadCtx, link: Pick<Link, "kind" | "owner_user_id" | "installation_id">): Promise<boolean> {
  return link.kind !== "dm" || !!(await dmLinkToken(ctx, link, link.installation_id));
}

/** These people disconnected their Slack accounts: the direct messages they carried pause and say why, until they turn theirs on again or someone else takes them up. */
export async function pauseDmsOf(ctx: MutationCtx, installationId: Id<"slack_installations">, userIds: Id<"users">[]): Promise<void> {
  if (userIds.length === 0) return;
  const gone = new Set(userIds.map(String));
  const links = await ctx.db
    .query("slack_channel_links")
    .withIndex("by_installation", (q: any) => q.eq("installation_id", installationId))
    .collect();
  const now = Date.now();
  for (const link of links) {
    if (link.kind !== "dm" || link.paused || !gone.has(String(link.owner_user_id ?? ""))) continue;
    await ctx.db.patch(link._id, { paused: true, last_error: DM_RECONNECT_ERROR, last_error_at: now, updated_at: now });
  }
}

/**
 * A person with their direct messages on, whom Slack just showed to be in this
 * conversation, finds it linked already. While its owner still carries it, it
 * stays theirs and a pause ends. When they no longer do, it passes to this
 * person and their token.
 */
export async function takeUpDmLink(ctx: MutationCtx, link: Link, token: Token): Promise<boolean> {
  if (!token.dm_sync?.enabled) return false;
  const flowing = { paused: false, last_error: undefined, last_error_at: undefined, updated_at: Date.now() };
  if (await linkMayFlow(ctx, link)) {
    if (link.paused) await ctx.db.patch(link._id, flowing);
    return false;
  }
  if (String(token.installation_id) !== String(link.installation_id) || !(await tokenStands(ctx, token))) return false;
  await ctx.db.patch(link._id, { owner_user_id: token.user_id, ...flowing });
  // Someone who left the team and came back lost their seat in the room with the membership.
  const seat = await ctx.db.query("chat_channel_members").withIndex("by_channel_user", (q: any) => q.eq("channel_id", link.chat_channel_id).eq("user_id", token.user_id)).first();
  if (!seat) await ctx.db.insert("chat_channel_members", { channel_id: link.chat_channel_id, user_id: token.user_id, added_by: token.user_id, added_at: Date.now() });
  return true;
}

const teamLinks = (ctx: { db: any }, teamId: Id<"teams">): Promise<Link[]> =>
  ctx.db.query("slack_channel_links").withIndex("by_team", (q: any) => q.eq("team_id", teamId)).collect();

/** The whole team goes: its direct messages stop mirroring. */
export async function pauseTeamDms(ctx: { db: any }, teamId: Id<"teams">): Promise<void> {
  for (const link of await teamLinks(ctx, teamId)) {
    if (link.kind === "dm" && !link.paused) await ctx.db.patch(link._id, { paused: true, updated_at: Date.now() });
  }
}

/**
 * A person left the team: their Slack tokens for its workspaces are forgotten
 * here and revoked at Slack, and their direct messages stop mirroring. The rooms
 * and their lines stay, as when they switch the mirror off themselves. Those who
 * stay in the same conversation and have their own direct messages on are asked
 * to carry it on (slackSync.takeUpDms). When the whole team goes nobody is
 * asked, and its direct messages pause together (pauseTeamDms).
 */
export async function endSlackAccess(ctx: { db: any; scheduler: any }, userId: Id<"users">, teamId: Id<"teams">, opts: { teamDeleted?: boolean } = {}): Promise<void> {
  const installs: Doc<"slack_installations">[] = await ctx.db
    .query("slack_installations")
    .withIndex("by_team", (q: any) => q.eq("team_id", teamId))
    .collect();
  for (const install of installs) {
    const tokens: Token[] = await ctx.db
      .query("slack_user_tokens")
      .withIndex("by_installation_user", (q: any) => q.eq("installation_id", install._id).eq("user_id", userId))
      .collect();
    for (const token of tokens) {
      await ctx.db.delete(token._id);
      await ctx.scheduler.runAfter(0, internal.slack.revokeUserToken, { token: slackPersonToken(token) });
    }
  }
  // One transaction ends every membership of a deleted team: its links are not read once per person.
  if (installs.length === 0 || opts.teamDeleted) return;
  const links = await teamLinks(ctx, teamId);
  const ended = links.filter((link) => link.kind === "dm" && !link.paused && String(link.owner_user_id ?? "") === String(userId));
  const heirs = new Map<string, { token: Token; channels: string[] }>();
  const tokens = new Map<string, Token | null>();
  for (const link of ended) {
    await ctx.db.patch(link._id, { paused: true, updated_at: Date.now() });
    const seats = await ctx.db.query("chat_channel_members").withIndex("by_channel", (q: any) => q.eq("channel_id", link.chat_channel_id)).collect();
    for (const seat of seats) {
      if (String(seat.user_id) === String(userId)) continue;
      const key = `${link.installation_id}/${seat.user_id}`;
      if (!tokens.has(key)) tokens.set(key, await userTokenFor(ctx, link.installation_id, seat.user_id));
      const token = tokens.get(key);
      if (!token?.dm_sync?.enabled) continue;
      const heir = heirs.get(String(token._id)) ?? { token, channels: [] };
      heir.channels.push(link.slack_channel_id);
      heirs.set(String(token._id), heir);
    }
  }
  for (const { token, channels } of heirs.values()) {
    await ctx.scheduler.runAfter(0, internal.slackSync.takeUpDms, { token_id: token._id, slack_channel_ids: channels });
  }
}
