// Slack huddles a desktop recording belongs to (ct-94120, sd-7532).
//
// Slack's huddle message in a connected channel lands in `slack_huddles`
// (lib/slackHuddles.recordHuddleMessage, from the Slack event intake). When
// the desktop app offers to record a huddle and the person says yes, the
// recorder asks here for the huddle they are in, starts, and then announces
// the recording in the huddle's thread: "Codecast is recording this huddle
// for <name>." The recording keeps the huddle (transcripts.slack_huddle_id),
// and the teammates in the huddle while it records may read it
// (lib/slackHuddles.shareWithHuddle).
import { slackBotToken } from "./lib/sealedPlaces";
import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { isRecRoomKey } from "@codecast/shared/contracts";
import { publicPersonName } from "./lib/personLabel";
import { huddleNoticeText, shareWithHuddle } from "./lib/slackHuddles";
import { slackMayCarryContent, slackSend } from "./lib/slackSend";
import { teamPolicyOf } from "./lib/teamPolicyGuard";
import { siteUrl } from "./lib/siteUrl";

/** A huddle older than this with no end from Slack is taken as over. */
const HUDDLE_MAX_MS = 12 * 60 * 60_000;

/** The person's Slack identities: one per workspace their account maps to. */
async function slackIdsOf(ctx: any, userId: Id<"users">): Promise<Array<{ workspace_id: string; slack_user_id: string }>> {
  const rows: Doc<"slack_users">[] = await ctx.db
    .query("slack_users")
    .withIndex("by_codecast_user", (q: any) => q.eq("codecast_user_id", userId))
    .take(20);
  return rows.filter((r) => !r.deleted).map((r) => ({ workspace_id: r.workspace_id, slack_user_id: r.slack_user_id }));
}

/** The running huddle in a connected channel that this person is in now, newest first. */
export async function activeHuddleFor(ctx: any, userId: Id<"users">, now: number): Promise<Doc<"slack_huddles"> | null> {
  let best: Doc<"slack_huddles"> | null = null;
  for (const me of await slackIdsOf(ctx, userId)) {
    const recent: Doc<"slack_huddles">[] = await ctx.db
      .query("slack_huddles")
      .withIndex("by_workspace_seen", (q: any) => q.eq("workspace_id", me.workspace_id).gt("seen_at", now - HUDDLE_MAX_MS))
      .order("desc")
      .take(50);
    const mine = recent.find((h) => !h.ended_at && h.participants.includes(me.slack_user_id));
    if (mine && (!best || mine.seen_at > best.seen_at)) best = mine;
  }
  return best;
}

/** Whether codecast can tell a huddle in its own thread: a connected channel
 *  it posts in (not a DM, whose posts only the owner's token may make, not a
 *  paused link), for a team whose Slack posts may carry what was said. A
 *  regulated team's post is replaced with a bare link, which would not say a
 *  recording is running, so its huddles are asked about instead. */
async function tellableLink(ctx: any, huddle: Doc<"slack_huddles">): Promise<Doc<"slack_channel_links"> | null> {
  const link: Doc<"slack_channel_links"> | null = await ctx.db.get(huddle.link_id);
  if (!link || link.paused || link.kind === "dm") return null;
  return slackMayCarryContent((await teamPolicyOf(ctx, huddle.team_id))?.policy) ? link : null;
}

/** The huddle the desktop recorder is about to record, when codecast can see
 *  it and tell it: a connected channel, not ended, with this person in it. */
export const myActiveHuddle = query({
  args: {},
  handler: async (ctx): Promise<{ huddle_id: Id<"slack_huddles"> } | null> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const huddle = await activeHuddleFor(ctx, userId, Date.now());
    const link = huddle ? await tellableLink(ctx, huddle) : null;
    if (!huddle || !link) return null;
    return { huddle_id: huddle._id };
  },
});

/** Whether a recording's notice reached its huddle's thread: "pending" until
 *  Slack answers, then "posted" or "failed". Null for a recording that was
 *  never announced. Only for the person recording, who is the one to act. */
export const recordingNoticeState = query({
  args: { transcript_id: v.id("transcripts") },
  handler: async (ctx, args): Promise<"pending" | "posted" | "failed" | null> => {
    const userId = await getAuthUserId(ctx);
    const t = await ctx.db.get(args.transcript_id);
    if (!userId || !t || String(t.started_by) !== String(userId) || !t.slack_huddle_id) return null;
    const huddle = await ctx.db.get(t.slack_huddle_id);
    const note = (huddle?.notices ?? []).find((n) => String(n.transcript_id) === String(t._id));
    return note ? (note.ok ? "posted" : "failed") : "pending";
  },
});

/** Tie a recording to the huddle it records and post the notice in the
 *  huddle's thread. Once per recording: a retry posts nothing twice. */
export const announceRecording = mutation({
  args: { transcript_id: v.id("transcripts"), huddle_id: v.id("slack_huddles") },
  handler: async (ctx, args): Promise<{ posted: boolean }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const t = await ctx.db.get(args.transcript_id);
    if (!t || String(t.started_by) !== String(userId) || !isRecRoomKey(t.room_key)) throw new Error("Recording not found");
    if (t.slack_huddle_id) return { posted: false };
    const huddle = await ctx.db.get(args.huddle_id);
    const mine = await slackIdsOf(ctx, userId);
    if (!huddle || !mine.some((m) => m.workspace_id === huddle.workspace_id && huddle.participant_history.includes(m.slack_user_id))) {
      throw new Error("Not a huddle you are in");
    }
    await ctx.db.patch(t._id, { slack_huddle_id: huddle._id });
    await ctx.db.patch(huddle._id, { recordings: [...(huddle.recordings ?? []), t._id] });
    await shareWithHuddle(ctx, t._id, huddle.workspace_id, huddle.participants);
    const user = await ctx.db.get(userId);
    await ctx.scheduler.runAfter(0, internal.slackHuddles.postHuddleNotice, {
      huddle_id: huddle._id,
      text: huddleNoticeText(publicPersonName(user) ?? "a teammate"),
      transcript_id: t._id,
    });
    return { posted: true };
  },
});

export const noticeTarget = internalQuery({
  args: { huddle_id: v.id("slack_huddles") },
  handler: async (ctx, args) => {
    const huddle = await ctx.db.get(args.huddle_id);
    const link = huddle ? await tellableLink(ctx, huddle) : null;
    const install = link ? await ctx.db.get(link.installation_id) : null;
    if (!huddle || !link || !install) return null;
    return { channel: huddle.slack_channel_id, thread_ts: huddle.thread_ts, token: slackBotToken(install), team_id: install.team_id ?? link.team_id };
  },
});

/** Keep whether a recording's notice posted, for recordingNoticeState. */
export const noteNotice = internalMutation({
  args: { huddle_id: v.id("slack_huddles"), transcript_id: v.id("transcripts"), ok: v.boolean() },
  handler: async (ctx, args) => {
    const huddle = await ctx.db.get(args.huddle_id);
    if (!huddle) return;
    const rest = (huddle.notices ?? []).filter((n) => String(n.transcript_id) !== String(args.transcript_id));
    await ctx.db.patch(huddle._id, { notices: [...rest, { transcript_id: args.transcript_id, ok: args.ok }] });
  },
});

export const postHuddleNotice = internalAction({
  args: { huddle_id: v.id("slack_huddles"), text: v.string(), transcript_id: v.id("transcripts") },
  handler: async (ctx, args): Promise<void> => {
    const target: { channel: string; thread_ts: string; token: string; team_id: Id<"teams"> } | null = await ctx.runQuery(
      internal.slackHuddles.noticeTarget,
      { huddle_id: args.huddle_id },
    );
    const out = target
      ? await slackSend(ctx, { team_id: target.team_id, open_url: `${siteUrl()}/calls/${args.transcript_id}` }, target.token, "chat.postMessage", {
          channel: target.channel,
          thread_ts: target.thread_ts,
          text: args.text,
        })
      : { ok: false, error: "no_target" };
    if (!out.ok) console.error("[slackHuddles] recording notice not posted", out.error);
    await ctx.runMutation(internal.slackHuddles.noteNotice, { huddle_id: args.huddle_id, transcript_id: args.transcript_id, ok: out.ok });
  },
});
