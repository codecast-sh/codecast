// Recovery after missed webhooks for meeting bots (meetingBots.ts). Recall's
// webhooks are the only thing that moves a bot along; this sweep reads back
// the bots that went quiet and applies what Recall says through the same
// path the status webhook takes.
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { applyStatusEvent, endCallOf, type MeetingBot } from "./meetingBots";
import {
  MEETING_BOT_FINAL,
  latestRecallEvent,
  recallCallEndedAt,
  recallFetch,
  statusFromRecallEvent,
  type MeetingBotStatus,
  type RecallBotSnapshot,
} from "./lib/recall";

// ── Recovery after missed webhooks ─────────────────────────────────────────
//
// Recall's webhooks are the only thing that moves a bot along. When they stop
// arriving (a deploy that removed their routes, an outage on either side) a
// bot's row stays where it was and its call never ends: in November rows
// froze at "recording" for weeks. The sweep reads each unfinished bot that
// has been quiet a while back from Recall and applies what Recall says, so a
// missed end still ends the call. Recall asks not to be polled, so a bot is
// read at most once a sweep interval and only after it has gone quiet.

/** A bot is read back only after its row has not moved for this long; a bot
 *  whose webhooks arrive is never read. */
export const SWEEP_QUIET_MS = 10 * 60_000;
/** A call whose bot Recall cannot account for (gone, or unreachable) ends
 *  once nothing has reached it for this long. Recall's own silence timeout
 *  takes a bot out after an hour of quiet, so two hours without a beat means
 *  the meeting is over whatever the bot's last word was. */
export const STALE_BEAT_MS = 2 * 60 * 60_000;
/** Bots read back in one pass; the rest wait for the next. */
const SWEEP_BATCH = 50;

const UNFINISHED: MeetingBotStatus[] = ["scheduled", "joining", "waiting_room", "in_call", "recording"];

/** The unfinished bots worth reading back now: quiet since the cutoff, with
 *  a Recall id, and not a scheduled bot whose time has not come. */
export const sweepCandidates = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, args): Promise<Array<{ id: Id<"meeting_bots">; bot_id: string }>> => {
    const cutoff = args.now - SWEEP_QUIET_MS;
    const out: Array<{ id: Id<"meeting_bots">; bot_id: string }> = [];
    for (const status of UNFINISHED) {
      // Filtered before the take, so bots not yet due or read this interval
      // never hold the batch's places from one that is.
      const rows: MeetingBot[] = await ctx.db
        .query("meeting_bots")
        .withIndex("by_status_updated", (q: any) => q.eq("status", status).lt("updated_at", cutoff))
        .filter((q: any) => q.and(
          q.neq(q.field("bot_id"), undefined),
          q.or(q.eq(q.field("checked_at"), undefined), q.lt(q.field("checked_at"), cutoff)),
          ...(status === "scheduled" ? [q.lte(q.field("join_at"), args.now)] : []),
        ))
        .take(SWEEP_BATCH - out.length);
      for (const b of rows) out.push({ id: b._id, bot_id: b.bot_id! });
      if (out.length >= SWEEP_BATCH) break;
    }
    return out;
  },
});

export const sweep = internalAction({
  args: {},
  handler: async (ctx): Promise<{ read: number }> => {
    const apiKey = process.env.RECALL_API_KEY;
    if (!apiKey) return { read: 0 };
    const now = Date.now();
    const rows: Array<{ id: Id<"meeting_bots">; bot_id: string }> = await ctx.runQuery(internal.meetingBotsSweep.sweepCandidates, { now });
    for (const r of rows) {
      const res = await recallFetch<RecallBotSnapshot>(apiKey, `/api/v1/bot/${r.bot_id}/`);
      await ctx.runMutation(internal.meetingBotsSweep.applyReadBack, {
        id: r.id,
        ...(res.ok
          ? { snapshot: { status_changes: (res.data.status_changes ?? []).map((c) => ({ code: c?.code ?? null, sub_code: c?.sub_code ?? null, created_at: c?.created_at ?? null })) } }
          : { missing: res.status === 404 }),
      });
    }
    return { read: rows.length };
  },
});

/** What reading one bot back from Recall found: its status changes, that
 *  Recall has no such bot, or neither (Recall did not answer). */
export const applyReadBack = internalMutation({
  args: {
    id: v.id("meeting_bots"),
    snapshot: v.optional(v.object({
      status_changes: v.array(v.object({
        code: v.union(v.string(), v.null()),
        sub_code: v.union(v.string(), v.null()),
        created_at: v.union(v.string(), v.null()),
      })),
    })),
    missing: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const bot = await ctx.db.get(args.id);
    if (!bot || MEETING_BOT_FINAL.has(bot.status as MeetingBotStatus)) return;
    const now = Date.now();
    await ctx.db.patch(bot._id, { checked_at: now });
    const latest = args.snapshot ? latestRecallEvent({ id: bot.bot_id ?? "", ...args.snapshot }) : null;
    const next = latest ? statusFromRecallEvent(latest.event) : null;
    if (latest && next && next !== bot.status) {
      // An end is dated when the call ended by Recall's record, not when the
      // sweep noticed, so a call missed for a week is a call of its length.
      const at = next === "ended" || next === "failed"
        ? recallCallEndedAt({ id: bot.bot_id ?? "", ...args.snapshot! }) ?? latest.at ?? now
        : latest.at ?? now;
      await applyStatusEvent(ctx, (await ctx.db.get(bot._id))!, { bot_id: bot.bot_id, event: latest.event, sub_code: latest.sub_code, at });
      return;
    }
    // Recall answered with the bot: where it is either matches the row or is
    // a status that moves nothing (a scheduled bot `ready` to join, a
    // breakout room). The row stays, and its webhooks carry it on.
    if (args.snapshot) return;
    // Recall has no such bot, or did not answer. Its call ends once nothing
    // has reached it for a while, at its last beat; the row ends with it. A
    // bot's join time counts as heard from: a calendar bot is booked a day
    // ahead, and one due minutes ago is not two hours silent.
    const t = bot.transcript_id ? await ctx.db.get(bot.transcript_id) : null;
    const lastHeard = Math.max(t?.last_beat ?? 0, bot.updated_at, bot.join_at ?? 0);
    if (!args.missing && now - lastHeard < STALE_BEAT_MS) return;
    await ctx.db.patch(bot._id, {
      status: "ended",
      status_words: args.missing ? "Recall no longer has this bot." : "Nothing was heard from the bot for two hours.",
      updated_at: now,
    });
    await endCallOf(ctx, bot, lastHeard);
    // Recall did not answer, so the bot may still be in the meeting and
    // billing; its webhooks now meet a finished row, so take it out.
    if (!args.missing && bot.bot_id) await ctx.scheduler.runAfter(0, internal.meetingBots.removeBot, { bot_id: bot.bot_id });
  },
});
