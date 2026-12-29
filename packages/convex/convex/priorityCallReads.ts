// Which calls the priority pass and the priority listener read for a person,
// and a call's lines with which are that person's own. Split from
// priorityPassInputs so both readers share one rule.

import type { Doc, Id } from "./_generated/dataModel";
import type { SessionVisibility } from "./lib/prioritySessionVisibility";
import { canReadCall } from "./lib/callReadAccess";
import { isRestricted } from "./chatAccess";
import { privateCallsAndFiling } from "./lib/prioritySessionGate";
import { parseRoomKey } from "@codecast/shared/contracts";

/** The lines of one call read for what the person said on it (an hour's call holds about a thousand). */
const CALL_SEGMENTS_READ = 3_000;

/**
 * Whether the whole team may read a call's record: not a private huddle, not
 * a people room, a channel room only for an open channel, a session room only
 * for a team-visible session, and a recording or meeting bot's call only once
 * its creator shared it with the team.
 */
async function teamWideCall(ctx: { db: any }, vis: SessionVisibility, t: Doc<"transcripts">): Promise<boolean> {
  if (t.private) return false;
  const room = parseRoomKey(t.room_key);
  if (!room) return false;
  if (room.kind === "rec" || room.kind === "meet") return !!t.rec_shared && !t.screen_recording;
  if (room.kind === "channel") {
    const channel: Doc<"chat_channels"> | null = await ctx.db.get(room.channelId as Id<"chat_channels">);
    return !!channel && !channel.archived_at && !isRestricted(channel);
  }
  if (room.kind === "session") {
    const conv: Doc<"conversations"> | null = await ctx.db.get(room.conversationId as Id<"conversations">);
    return !!conv && (await vis.listedTo(conv, t.team_id));
  }
  return false;
}

/**
 * A call's lines, in order (at most CALL_SEGMENTS_READ), and whether one is the
 * person's own: a diarized line carries a voice key, which is theirs only when
 * a person said so (source "person"), never on a voice match's guess.
 */
export async function callSegments(ctx: { db: any }, t: Doc<"transcripts">, me: string): Promise<{ segments: Doc<"transcript_segments">[]; isMine: (s: Pick<Doc<"transcript_segments">, "speaker_id">) => boolean }> {
  const segments: Doc<"transcript_segments">[] = await ctx.db
    .query("transcript_segments")
    .withIndex("by_transcript_seq", (q: any) => q.eq("transcript_id", t._id))
    .take(CALL_SEGMENTS_READ);
  const voiceOf = new Map<string, string>();
  for (const sp of t.speakers ?? []) if ((sp.source === "person" || sp.source === "track") && sp.user_id) voiceOf.set(sp.key, String(sp.user_id));
  return { segments, isMine: (s) => (voiceOf.get(s.speaker_id) ?? s.speaker_id) === me };
}

/** They were in the call: spoke, were filmed, or ran the scribe. */
const joinedCall = (t: Doc<"transcripts">, me: string): boolean =>
  (t.participants ?? []).some((p) => String(p.id) === me) || (t.recorded_people ?? []).some((id) => String(id) === me) || String(t.started_by) === me;

/** Whether the pass reads a call for the person: they were in it, the whole team may read it, and so may they. */
export async function passReadsCall(ctx: { db: any }, vis: SessionVisibility, userId: Id<"users">, t: Doc<"transcripts">): Promise<boolean> {
  return joinedCall(t, String(userId)) && (await teamWideCall(ctx, vis, t)) && (await canReadCall(ctx, userId, t));
}

/**
 * Whether the listener reads a call for the person: one the pass reads
 * (passReadsCall), and, for a person in the priority_sessions experiment
 * alone (lib/prioritySessionGate privateCallsAndFiling), every other call they
 * were in and may read, private ones (a DM huddle) included (Jason,
 * 2026-12-15). Its notes are private to the owner, but a priority it starts
 * or notes into is a team priority, which teammates can read once it is
 * written (lib/priorityAccess), so what was said on a private call with a
 * teammate can reach the team through it: accepted for those people, since
 * that is where its work belongs, and for nobody who did not opt in. One
 * person's own huddle is the exception: what it starts goes to their personal
 * workspace (fromCallWorkspace).
 */
export async function listenerReadsCall(ctx: { db: any }, vis: SessionVisibility, userId: Id<"users">, t: Doc<"transcripts">): Promise<boolean> {
  if (!joinedCall(t, String(userId)) || !(await canReadCall(ctx, userId, t))) return false;
  return (await teamWideCall(ctx, vis, t)) || (await privateCallsAndFiling(ctx, userId, `team:${t.team_id}`));
}

/** The person's listener run for a call, if it ran (one per call and person). */
export const listenerRun = (ctx: { db: any }, userId: Id<"users">, transcriptId: Id<"transcripts">): Promise<Doc<"priority_pass_runs"> | null> =>
  ctx.db.query("priority_pass_runs").withIndex("by_transcript_user", (q: any) => q.eq("transcript_id", transcriptId).eq("user_id", userId)).first();

/** A run (a pass or a listener's) still marked running this long after it started died (an action stops at 10 minutes). */
export const RESERVATION_TTL_MS = 15 * 60_000;

/** A listener run that has not shown up this long after the call's summary landed is not coming: the job failed or skipped. */
export const LISTEN_GRACE_MS = 30 * 60_000;

/**
 * When a call became the pass's to start priorities from, or null while the
 * listener has it: its run finished, is under way, or may still come. It is
 * the pass's once that run failed or was skipped, died (still running
 * RESERVATION_TTL_MS after it started), or never came LISTEN_GRACE_MS after
 * the summary landed. The pass reads such a call again from that moment
 * (priorityPassInputs callsIn): its cursor may have passed the summary while
 * the listener had it.
 */
export async function listenerFreed(ctx: { db: any }, userId: Id<"users">, t: Doc<"transcripts">, landed: number, now: number): Promise<number | null> {
  const run = await listenerRun(ctx, userId, t._id);
  if (run?.status === "ok") return null;
  const at = !run ? landed + LISTEN_GRACE_MS : run.status === "running" ? run.started_at + RESERVATION_TTL_MS : run.finished_at;
  return at <= now ? at : null;
}
