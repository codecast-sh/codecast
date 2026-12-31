// The words of a huddle nobody transcribed while it ran, read out of its
// video after it ends.
//
// A huddle is transcribed live, by the server's worker (callScribe) or by
// somebody's client. When both fail the call ends with no lines, though Record
// may have saved everything that was said. endTranscript asks claimRecording
// at that moment, and only then, and only for files recorded since this pass
// exists (words_readable), so an older call is never picked up, even one that
// a sweep or a rejoin ends late. A claimed call holds back its end (transcripts.closeCall: the routes, the
// summary, and with it the digest, the tasks and the call_ended triggers)
// until this pass is through, so all of that happens once, with the words.
//
//   next    waits until every file of the call is saved, then hands the next
//           piece of sound to `read`. When none is left it closes the call.
//   read    cuts the piece out of the video (lib/mp4Audio: the transcriber
//           takes 25 MB at most) and transcribes it.
//   save    writes the piece's lines and moves the place in the same
//           transaction, so a piece is never written twice.
//   failed  a piece that did not come through is tried again, then the pass
//           gives up and says why on the call (transcribe_error).
//
// `turn` fences the steps: each one carries the turn it was scheduled with and
// does nothing once the pass has moved on.
import { isRecordingActive, isRoomlessKey, TRANSCRIBE_MAX_BYTES } from "@codecast/shared/contracts";
import { v } from "convex/values";
import { internalAction, internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { readRoomState } from "./callRooms";
import { teammateName } from "./lib/callRecordingRuns";
import { Mp4AudioError, readAudioPiece, urlByteSource, urlSize } from "./lib/mp4Audio";
import { callRecordingGetUrl } from "./lib/r2";
import { RECORDING_SPEAKER, transcribeAudio } from "./lib/recordingTranscription";
import { vendorRefusalFromDb } from "./lib/vendorGuard";
import { closeCall, writeSegments } from "./transcripts";

/** How much sound one request reads: small enough to come back well inside an
 *  action's ten minutes, and far under the transcriber's 25 MB. */
export const PIECE_MS = 10 * 60_000;
export const SAVE_POLL_MS = 20_000;
/** A file still not saved this long after the call is not coming: the
 *  recording's own timeouts have failed it by then. */
export const SAVE_WAIT_MS = 8 * 60 * 60_000;
/** An action is cut off at ten minutes, so one not heard from by now died. */
export const READ_LEASE_MS = 11 * 60_000;
export const READ_TRIES = 3;
const RETRY_MS = 60_000;

const videosOf = async (ctx: MutationCtx, id: Id<"transcripts">) =>
  (await ctx.db.query("call_recordings").withIndex("by_transcript", (q) => q.eq("transcript_id", id)).collect())
    .filter((r) => r.kind === "composite");

/**
 * An ended huddle's claim on this pass; false when the call has nothing to
 * read. The call is over (status "ended"), and only a live call takes lines
 * from a scribe or the worker, so the words this reads can meet no others.
 *
 * Somebody switching transcription off, even for a moment, rules the whole
 * call out: switching it back on leaves transcribe_off_at. The room's row is
 * cleared only when the next huddle there starts, and that join ends this one
 * first (calls.joinRoom).
 */
export async function claimRecording(ctx: MutationCtx, t: Doc<"transcripts">): Promise<boolean> {
  if (isRoomlessKey(t.room_key) || t.last_seq > 0 || !process.env.OPENAI_API_KEY) return false;
  const room = await readRoomState(ctx, t.room_key);
  if (room?.transcribe_off || room?.transcribe_off_at) return false;
  const videos = await videosOf(ctx, t._id);
  if (!videos.every((r) => r.words_readable) || !videos.some((r) => r.status !== "failed")) return false;
  if (await vendorRefusalFromDb(ctx, { workspace: `team:${t.team_id}` }, "openai")) return false;
  await ctx.db.patch(t._id, { transcribe_status: "pending", recorded_words: { turn: 0, tries: 0, frame: 0, seq: t.last_seq } });
  await ctx.scheduler.runAfter(0, internal.recordedWords.next, { transcript_id: t._id, turn: 0 });
  return true;
}

const step = { transcript_id: v.id("transcripts"), turn: v.number() };

/** The call and its pass, while the pass is still on this turn. */
async function current(ctx: MutationCtx, args: { transcript_id: Id<"transcripts">; turn: number }) {
  const t = await ctx.db.get(args.transcript_id);
  return t?.recorded_words?.turn === args.turn ? { t, pass: t.recorded_words } : null;
}

/** The pass is over: say how it went, and let the call end. */
async function finish(ctx: MutationCtx, t: Doc<"transcripts">, error?: string): Promise<void> {
  await ctx.db.patch(t._id, {
    recorded_words: undefined,
    transcribe_status: error ? "failed" : "done",
    transcribe_error: error,
  });
  await closeCall(ctx, t._id);
}

export const next = internalMutation({
  args: step,
  handler: async (ctx, args): Promise<void> => {
    const at = await current(ctx, args);
    if (!at) return;
    const { t, pass } = at;
    const videos = (await videosOf(ctx, t._id)).sort((a, b) => a.requested_at - b.requested_at);
    if (videos.some((r) => isRecordingActive(r.status))) {
      if (Date.now() - (t.ended_at ?? t.started_at) > SAVE_WAIT_MS) return finish(ctx, t, "The recording never finished saving.");
      await ctx.scheduler.runAfter(SAVE_POLL_MS, internal.recordedWords.next, args);
      return;
    }
    const ready = videos.filter((r) => r.status === "ready" && r.started_at !== undefined);
    if (videos.length && !ready.length) return finish(ctx, t, "The recording could not be saved.");
    const video = ready.find((r) => r.requested_at > (pass.read_through ?? 0));
    if (!video) return finish(ctx, t);
    await ctx.scheduler.runAfter(0, internal.recordedWords.read, {
      ...args,
      key: video.r2_key,
      frame: pass.frame,
      offset: video.started_at! - t.started_at,
      requested_at: video.requested_at,
    });
    await ctx.scheduler.runAfter(READ_LEASE_MS, internal.recordedWords.failed, { ...args, error: "Transcription timed out.", final: false });
  },
});

export const read = internalAction({
  args: { ...step, key: v.string(), frame: v.number(), offset: v.number(), requested_at: v.number() },
  handler: async (ctx, { transcript_id, turn, key, frame, offset, requested_at }): Promise<void> => {
    try {
      const signed = await callRecordingGetUrl(key, "fresh");
      const size = signed && (await urlSize(signed.url));
      if (!size) throw new Error("The video could not be read.");
      const piece = await readAudioPiece(urlByteSource(signed.url, size), frame, { maxMs: PIECE_MS, maxBytes: TRANSCRIBE_MAX_BYTES });
      const heard = piece?.bytes.length
        ? await transcribeAudio(
            { ctx, scope: { row: { table: "transcripts", id: transcript_id } } },
            new Blob([piece.bytes as Uint8Array<ArrayBuffer>], { type: "audio/mp4" }),
            "call.m4a",
            piece.durationMs,
            undefined,
            { speechOnly: true },
          )
        : [];
      await ctx.runMutation(internal.recordedWords.save, {
        transcript_id,
        turn,
        // The transcriber writes words over silence. Only a line with sound
        // under it is one somebody said.
        lines: heard.flatMap((l) => {
          const said = piece!.heard(l.t0, l.t1);
          return said ? [{ text: l.text, t0: Math.max(0, offset + said.t0), t1: Math.max(0, offset + said.t1) }] : [];
        }),
        frame: piece?.next ?? null,
        requested_at,
      });
    } catch (err) {
      console.error("[recordedWords] piece failed", transcript_id, String(err).slice(0, 300));
      await ctx.runMutation(internal.recordedWords.failed, {
        transcript_id,
        turn,
        error: String(err instanceof Error ? err.message : err).slice(0, 300),
        // The same file reads the same way next time.
        final: err instanceof Mp4AudioError,
      });
    }
  },
});

export const save = internalMutation({
  args: {
    ...step,
    lines: v.array(v.object({ text: v.string(), t0: v.number(), t1: v.number() })),
    /** Where the next piece of this file starts; null when it is read through. */
    frame: v.union(v.number(), v.null()),
    requested_at: v.number(),
  },
  handler: async (ctx, args): Promise<void> => {
    const at = await current(ctx, args);
    if (!at) return;
    const { t, pass } = at;
    // Lines this pass did not write: the call has its words, leave them be.
    if (t.last_seq !== pass.seq) return finish(ctx, t);
    const alone = await onlyVoice(ctx, t);
    const speaker = alone ?? VOICES_ON_ONE_TRACK;
    const seq = args.lines.length
      ? await writeSegments(ctx, t, args.lines.map((l) => ({ ...l, speaker_id: speaker.id, speaker_name: speaker.name })), { trackParticipants: !!alone })
      : t.last_seq;
    const turn = args.turn + 1;
    await ctx.db.patch(t._id, {
      recorded_words: {
        turn,
        tries: 0,
        seq,
        frame: args.frame ?? 0,
        read_through: args.frame === null ? args.requested_at : pass.read_through,
      },
    });
    await ctx.scheduler.runAfter(0, internal.recordedWords.next, { transcript_id: t._id, turn });
  },
});

export const failed = internalMutation({
  args: { ...step, error: v.string(), final: v.boolean() },
  handler: async (ctx, args): Promise<void> => {
    const at = await current(ctx, args);
    if (!at) return;
    const { t, pass } = at;
    const tries = pass.tries + 1;
    if (args.final || tries >= READ_TRIES) return finish(ctx, t, args.error);
    const turn = args.turn + 1;
    await ctx.db.patch(t._id, { recorded_words: { ...pass, turn, tries } });
    await ctx.scheduler.runAfter(RETRY_MS * tries, internal.recordedWords.next, { transcript_id: t._id, turn });
  },
});

/** The video holds everybody on one track, and the transcriber does not tell
 *  voices apart. The lines say so rather than guess a name, and the summary
 *  reads them as it does a one microphone recording's (callSummaryKind). */
export const VOICES_ON_ONE_TRACK = { id: RECORDING_SPEAKER.id, name: "Unidentified speaker" };

/** The one person a call's video can have heard: nobody else was filmed, no
 *  guest came in and no agent was in the room to talk back. */
async function onlyVoice(ctx: MutationCtx, t: Doc<"transcripts">): Promise<{ id: string; name: string } | null> {
  const people = t.recorded_people ?? [];
  if (people.length !== 1 || t.routes.some((r) => r.kind === "session")) return null;
  const guest = await ctx.db.query("call_guest_attendance").withIndex("by_transcript", (q) => q.eq("transcript_id", t._id)).first();
  return guest ? null : { id: String(people[0]), name: await teammateName(ctx, people[0]) };
}
