// Which calls the priority pass and the priority listener read for a person,
// and a call's lines with which are that person's own. Split from
// priorityPassInputs so both readers share one rule.

import type { Doc, Id } from "./_generated/dataModel";
import type { SessionVisibility } from "./lib/prioritySessionVisibility";
import { canReadCall } from "./lib/callReadAccess";
import { isRestricted } from "./chatAccess";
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
 * Whether the listener reads a call for the person: every call they were in
 * and may read, private ones (a DM huddle) included (Jason, 2026-12-15). Its
 * notes and the priority's session are private to the owner, but a priority
 * it starts or notes into is a team priority, which teammates can read once
 * its session writes (lib/priorityAccess), so what was said on a private call
 * with a teammate can reach the team through it: accepted, since that is
 * where its work belongs. One person's own huddle is the exception: what it
 * starts goes to their personal workspace (fromCallWorkspace).
 */
export async function listenerReadsCall(ctx: { db: any }, userId: Id<"users">, t: Doc<"transcripts">): Promise<boolean> {
  return joinedCall(t, String(userId)) && (await canReadCall(ctx, userId, t));
}
