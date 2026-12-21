// What a meeting bot does about the people in its meeting (meetingBots.ts):
// it tells the meeting's chat, once, that it is recording and for whom, and
// a bot the calendar sent leaves when another vendor's notetaker is already
// there.
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import { botForEvent, endCallOf, type MeetingBot } from "./meetingBots";
import { MEETING_BOT_FINAL, announcementText, isOtherNotetaker, sayAsBot, type MeetingBotStatus } from "./lib/recall";

// ── The recording notice ───────────────────────────────────────────────────

/** How many times, and how far apart, the recording notice is asked of
 *  Recall when a send fails (the bot only just came in). */
export const ANNOUNCE_ATTEMPTS = 3;
export const ANNOUNCE_RETRY_MS = 15_000;

export const announcementFor = internalQuery({
  args: { id: v.id("meeting_bots") },
  handler: async (ctx, args): Promise<{ bot: MeetingBot; text: string } | null> => {
    const bot = await ctx.db.get(args.id);
    if (!bot) return null;
    const sender = await ctx.db.get(bot.user_id);
    return { bot, text: announcementText(sender?.name) };
  },
});

/** The bot's recording notice in the meeting's chat (applyStatusEvent sends
 *  it once). Webex and GoTo give bots no chat, so there the bot's name in the
 *  participant list is the notice. */
export const announce = internalAction({
  args: { id: v.id("meeting_bots"), attempt: v.optional(v.number()) },
  handler: async (ctx, args): Promise<void> => {
    const found: { bot: MeetingBot; text: string } | null = await ctx.runQuery(internal.meetingBotsPresence.announcementFor, { id: args.id });
    const apiKey = process.env.RECALL_API_KEY;
    if (!found?.bot.bot_id || !apiKey || MEETING_BOT_FINAL.has(found.bot.status as MeetingBotStatus)) return;
    if (await sayAsBot(apiKey, found.bot, [found.text])) return;
    const attempt = (args.attempt ?? 0) + 1;
    if (attempt < ANNOUNCE_ATTEMPTS) await ctx.scheduler.runAfter(ANNOUNCE_RETRY_MS, internal.meetingBotsPresence.announce, { id: args.id, attempt });
  },
});

// ── Other notetakers ───────────────────────────────────────────────────────

/** How long after its call began a calendar bot still counts another
 *  notetaker as already there. Recall reports the people already in the
 *  meeting as joins the moment the bot starts recording; a notetaker that
 *  turns up later finds codecast's bot taking notes, and it stays. */
export const NOTETAKER_ALREADY_IN_MS = 3 * 60_000;

/** Someone joined the meeting, or was there when the bot came in. A bot the
 *  calendar sent leaves when another vendor's notetaker is already in: the
 *  meeting has its notes, and two bots bill twice. A bot a person sent by hand
 *  stays, since they sent it into the meeting they could see. */
export const applyParticipantJoin = internalMutation({
  args: {
    meet_id: v.optional(v.string()),
    bot_id: v.string(),
    participant: v.object({ id: v.union(v.number(), v.string()), name: v.optional(v.union(v.string(), v.null())) }),
  },
  handler: async (ctx, args): Promise<{ left: boolean }> => {
    const bot = await botForEvent(ctx, args.meet_id, args.bot_id);
    if (!bot) return { left: false };
    const now = Date.now();
    const t = bot.transcript_id ? await ctx.db.get(bot.transcript_id) : null;
    if (t?.status === "live") await ctx.db.patch(t._id, { last_beat: now });
    if (MEETING_BOT_FINAL.has(bot.status as MeetingBotStatus) || !bot.calendar_event_id) return { left: false };
    const name = (args.participant.name ?? "").trim();
    if (!isOtherNotetaker(name)) return { left: false };
    if (t && now - t.started_at > NOTETAKER_ALREADY_IN_MS) return { left: false };
    await ctx.db.patch(bot._id, {
      status: "ended",
      status_words: `Left because another notetaker (${name.slice(0, 80)}) was already in the meeting.`,
      updated_at: now,
    });
    await ctx.scheduler.runAfter(0, internal.meetingBots.removeBot, { bot_id: args.bot_id });
    await endCallOf(ctx, bot, now);
    return { left: true };
  },
});
