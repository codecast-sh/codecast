// Starting a recording run in a huddle: the composite row, the room told in
// its thread, and the run's loop (callRecordings.ts drives the loop from
// there). Two doors reach it: a press (callRecordings.startRecording) and,
// for a team that records every huddle (teams.record_huddles), the huddle
// starting (autoRecordHuddle, scheduled by calls.joinRoom).

import { v } from "convex/values";
import { internalAction, internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { recordingCooling } from "@codecast/shared/contracts";
import { isRoomTranscribeOff, liveMembers } from "./callRooms";
import { liveTranscriptFor, postEvent } from "./callChat";
import { reserveScribe } from "./callScribe";
import { beginCallRecord } from "./transcripts";
import { nextShortId } from "./counters";
import { callRecordingKey, callRecordingLiveFramePrefix, liveFrameKey } from "./lib/r2";
import { listParticipants, livekitConfigFromEnv } from "./lib/livekitServer";
import {
  activeRoomRecordings,
  AUTO_RECORD_ATTEMPTS,
  AUTO_RECORD_RETRY_MS,
  noteRecordedPeople,
  peopleInRoom,
  RECORDING_OUTAGE_TTL_MS,
  RECORDING_POLL_FAST_MS,
  recordingConfigured,
  recordingOutage,
  runVideoShared,
  stopRequestedAt,
  syncCallVideo,
  teammateName,
  teamRecordsHuddles,
} from "./lib/callRecordingRuns";

/** Why a new run cannot start in this room right now, or null. LiveKit
 *  refused for spent minutes a moment ago (lib/callRecordingRuns
 *  recordingOutage): refused before the room is told anything, so nobody
 *  hears a chime for nothing. A run that just stopped is still saving. */
export async function recordingRefusal(ctx: any, roomKey: string, now: number): Promise<string | null> {
  const outage = await recordingOutage(ctx);
  if (outage && now - outage.since < RECORDING_OUTAGE_TTL_MS) return outage.reason;
  const justStopped = (await activeRoomRecordings(ctx, roomKey)).some(
    (r) => r.kind === "composite" && recordingCooling(r.status, stopRequestedAt(r), now),
  );
  if (justStopped) return "Recording just stopped and is still saving. Try again in a few seconds.";
  return null;
}

/** Start a run in a room nothing is recording: the composite row, the room
 *  told in its thread, and the run's loop. `userId` is who the run is filed
 *  under (the presser, or the huddle's starter when the team records by
 *  default, with `reason: "default"` on the thread line). */
export async function beginRoomRun(
  ctx: any,
  args: { roomKey: string; teamId: Id<"teams">; userId: Id<"users">; now: number; reason?: "default" },
): Promise<{ recording_id: Id<"call_recordings">; transcript_id: Id<"transcripts"> }> {
  const { roomKey, userId, now } = args;
  const record: Doc<"transcripts"> =
    (await liveTranscriptFor(ctx, roomKey)) ??
    (await ctx.db.get(
      await beginCallRecord(ctx, {
        roomKey,
        teamId: args.teamId,
        userId,
        routes: [],
        announce: false,
        // Filming a room that switched transcription off must not feed
        // (and so summon) its session's agent: the route waits for
        // transcription to come back on (transcripts.ensureOwnRoute).
        ownRoute: !(await isRoomTranscribeOff(ctx, roomKey)),
        // The presser owns the record but is no scribe: on a phone they
        // never will be, and holding the seat would leave every other
        // client observing a transcript nobody writes.
        scribeOpen: true,
      }),
    ))!;
  if (record.scribe_open) await reserveScribe(ctx, roomKey, args.teamId, userId);
  // The live notice names the call by its short id and reads it off the
  // run, never the record (roomRecordingState): a record older than short
  // ids gets its own now, by the same counter every new record takes.
  let shortId = record.short_id;
  if (!shortId) {
    shortId = await nextShortId(ctx.db, "cl");
    await ctx.db.patch(record._id, { short_id: shortId });
  }
  const file = { transcriptId: String(record._id), kind: "composite" as const, requestedAt: now };
  const id = await ctx.db.insert("call_recordings", {
    transcript_id: record._id,
    room_key: roomKey,
    team_id: record.team_id,
    kind: "composite",
    status: "starting",
    r2_key: callRecordingKey(file),
    live_frame_key: liveFrameKey(callRecordingLiveFramePrefix(file)),
    started_by: userId,
    started_by_name: await teammateName(ctx, userId),
    words_readable: true,
    requested_at: now,
    call_short_id: shortId,
    call_started_at: record.started_at,
    video_shared: runVideoShared(record, { requested_at: now }),
    updated_at: now,
  });
  await syncCallVideo(ctx, record._id);
  // Everyone seated now is in the video, so everyone seated now may watch
  // the call: all of it (canReadCall's recorded_people door), every run and
  // the transcript, not only the stretch they sat through.
  const seated = liveMembers<Doc<"call_members">>(
    await ctx.db
      .query("call_members")
      .withIndex("by_room", (q: any) => q.eq("room_key", roomKey))
      .collect(),
    now,
  );
  await noteRecordedPeople(ctx, roomKey, [userId, ...seated.map((m) => m.user_id)], await ctx.db.get(id));
  await postEvent(ctx, { room_key: roomKey, team_id: record.team_id, user_id: userId, event: "record_on", run_id: String(id), ...(args.reason ? { reason: args.reason } : {}) });
  // The loop starts with the press, not with LiveKit's answer: whatever
  // happens to startRun (it dies, it hangs), the run is looked at within
  // seconds and a start nobody acknowledged is found or failed.
  await ctx.db.insert("call_recording_loops", { run_id: id, gen: 1, looked_at: now });
  await ctx.scheduler.runAfter(0, internal.callRecordings.startRun, { run_id: id });
  await ctx.scheduler.runAfter(RECORDING_POLL_FAST_MS, internal.callRecordings.reconcileRun, { run_id: id, gen: 1 });
  return { recording_id: id, transcript_id: record._id };
}

// ── Recording by default ──────────────────────────────────────────────────

/** A new huddle of a team that records by default (calls.joinRoom schedules
 *  this when the first seat starts one). Waits until LiveKit's room has
 *  somebody in it, then starts the run once (autoStartRecording). */
export const autoRecordHuddle = internalAction({
  args: { room_key: v.string(), team_id: v.id("teams"), since: v.number(), attempt: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const cfg = livekitConfigFromEnv();
    if (!cfg) return;
    let present = 0;
    try {
      present = peopleInRoom(await listParticipants(cfg, args.room_key)).length;
    } catch (err) {
      console.warn(`[callRecordings] default recording could not ask LiveKit about ${args.room_key}:`, err);
    }
    const attempt = args.attempt ?? 1;
    if (present === 0) {
      if (attempt < AUTO_RECORD_ATTEMPTS) {
        await ctx.scheduler.runAfter(AUTO_RECORD_RETRY_MS, internal.callRecordingStart.autoRecordHuddle, { ...args, attempt: attempt + 1 });
      }
      return;
    }
    await ctx.runMutation(internal.callRecordingStart.autoStartRecording, { room_key: args.room_key, team_id: args.team_id, since: args.since });
  },
});

/** Start the default run, unless the huddle no longer wants one: the team
 *  switched it off, nobody is seated, or any run of this room began since the
 *  huddle did (somebody pressed Record, or pressed Stop on a run that already
 *  started; a stop is never undone). Filed under the huddle's first seat. */
export const autoStartRecording = internalMutation({
  args: { room_key: v.string(), team_id: v.id("teams"), since: v.number() },
  handler: async (ctx, args): Promise<{ started: boolean; why?: string }> => {
    if (!recordingConfigured()) return { started: false, why: "not configured" };
    if (!(await teamRecordsHuddles(ctx, args.team_id))) return { started: false, why: "team off" };
    const now = Date.now();
    const seated = liveMembers(
      await ctx.db
        .query("call_members")
        .withIndex("by_room", (q) => q.eq("room_key", args.room_key))
        .collect(),
      now,
    ).sort((a, b) => a.joined_at - b.joined_at);
    const starter = seated[0];
    if (!starter) return { started: false, why: "empty" };
    const since = await ctx.db
      .query("call_recordings")
      .withIndex("by_room_status", (q) => q.eq("room_key", args.room_key))
      .filter((q) => q.gte(q.field("requested_at"), args.since))
      .first();
    if (since) return { started: false, why: "already recorded" };
    if (await recordingRefusal(ctx, args.room_key, now)) return { started: false, why: "refused" };
    await beginRoomRun(ctx, { roomKey: args.room_key, teamId: args.team_id, userId: starter.user_id, now, reason: "default" });
    return { started: true };
  },
});
