// Which calls the priority pass and the priority listener read for a person,
// and a call's lines with which are that person's own. Split from
// priorityPassInputs so both readers share these rules.

import type { Doc, Id } from "./_generated/dataModel";
import type { SessionVisibility } from "./lib/prioritySessionVisibility";
import { canReadCall } from "./transcripts";
import { isRestricted } from "./chatAccess";
import { parseRoomKey } from "@codecast/shared/contracts";
import { inRollout } from "./lib/prioritySessionGate";

/** The lines of one call read for what the person said on it (an hour's call holds about a thousand). */
const CALL_SEGMENTS_READ = 3_000;

/**
 * Whether the whole team may read a call's record: not a private huddle, not
 * a people room, a channel room only for an open channel, a session room only
 * for a team-visible session, and a recording or meeting bot's call only once
 * its creator shared it with the team.
 */
export async function teamWideCall(ctx: { db: any }, vis: SessionVisibility, t: Doc<"transcripts">): Promise<boolean> {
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
  for (const sp of t.speakers ?? []) if (sp.source === "person" && sp.user_id) voiceOf.set(sp.key, String(sp.user_id));
  return { segments, isMine: (s) => (voiceOf.get(s.speaker_id) ?? s.speaker_id) === me };
}

/** Whether the person was in a call: spoke, were filmed, or ran the scribe. */
function joinedCall(t: Doc<"transcripts">, userId: Id<"users">): boolean {
  const me = String(userId);
  return (t.participants ?? []).some((p) => String(p.id) === me) || (t.recorded_people ?? []).some((id) => String(id) === me) || String(t.started_by) === me;
}

/** Whether the pass reads a call for the person: they were in it, the whole team may read it, and so may they. */
export async function passReadsCall(ctx: { db: any }, vis: SessionVisibility, userId: Id<"users">, t: Doc<"transcripts">): Promise<boolean> {
  return joinedCall(t, userId) && (await teamWideCall(ctx, vis, t)) && (await canReadCall(ctx, userId, t));
}

/**
 * Whether the call listener reads a call for the person. In the priority-sessions rollout in the call's team: any call
 * they were in and may read, a DM call or a private huddle included, since what it starts from a call the team cannot
 * read is private (priorityListener applyListen) and its notes reach only a priority's session, which is its owner's.
 * Anyone else: the pass's rule (passReadsCall).
 */
export async function listenerReadsCall(ctx: { db: any }, vis: SessionVisibility, userId: Id<"users">, t: Doc<"transcripts">): Promise<boolean> {
  if (!t.team_id || !(await inRollout(ctx, userId, `team:${t.team_id}`))) return passReadsCall(ctx, vis, userId, t);
  return joinedCall(t, userId) && (await canReadCall(ctx, userId, t));
}
