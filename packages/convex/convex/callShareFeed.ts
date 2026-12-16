// A live huddle's shared screen, shown to the agents the huddle feeds.
//
// The words of a huddle reach its fed sessions through the transcript's
// routes (transcripts.deliverRoutes). This adds what the room is looking at:
// while somebody shares a screen, a loop looks at the room's live picture
// every SHARE_LOOK_MS, keeps a frame when the screen changed and settled
// (lib/shareFrames.frameVerdict), stores it, and the next delivery to each
// fed agent carries it as an image, placed among the transcript lines it was
// said beside, with a line when a share starts and stops.
//
// Who may see it is decided as the recording decides it:
//   - Only a filmed room: the picture is the recording's live frame
//     (call_recordings.live_frame_key), so there are frames only while the
//     room shows "recording", which everyone in it, guests included, is told.
//     No recording, no loop and no picture.
//   - Only to the agents the call already feeds live: session routes in
//     "live" mode on the live transcript, which hear its words. Scribe keeps
//     the board from the words alone; an "after" route gets the record at the
//     end, not a running view. A hosted assistant reads text only (its
//     sends refuse images), so it keeps hearing the words and gets no frames.
//
// The loop is kept alive by the people sharing: every heartbeat of a sharing
// member or guest (calls.heartbeat, callGuests) asks kickShareFeed, which
// starts a loop when the room has none, so a recording pressed mid-share or
// an agent added mid-share is picked up within one beat.
import { v } from "convex/values";
import { decode as decodeJpeg } from "jpeg-js";
import { internalAction, internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { isHostedAgentType } from "@codecast/shared/contracts";
import { liveTranscriptFor } from "./callChat";
import { findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { liveMembers } from "./callRooms";
import { admittedGuests } from "./callGuests";
import { liveRoomRun } from "./lib/callRecordingRuns";
import { callRecordingGetUrl } from "./lib/r2";
import {
  SHARE_FIRST_LOOK_MS,
  SHARE_FRAME_MAX_BYTES,
  SHARE_LOOK_MS,
  SHARE_LOOP_STALE_MS,
  frameVerdict,
  sharerNames,
  thumbnail,
} from "./lib/shareFrames";

type Feed = Doc<"call_share_feeds">;
type Transcript = Doc<"transcripts">;

async function feedFor(ctx: any, roomKey: string): Promise<Feed | null> {
  return await ctx.db
    .query("call_share_feeds")
    .withIndex("by_room", (q: any) => q.eq("room_key", roomKey))
    .first();
}

/** The routes a share's frames go to: the call's live session feeds, Scribe
 *  aside (see the header). */
export function screenRoutes(t: Pick<Transcript, "routes">): Transcript["routes"] {
  return t.routes.filter((r) => r.kind === "session" && r.mode === "live" && r.role !== "scribe");
}

/** The room's picture source, when the room is filmed now: the recording run
 *  whose live frame LiveKit is rewriting. */
async function filmedRun(ctx: any, roomKey: string): Promise<Doc<"call_recordings"> | null> {
  const run = await liveRoomRun(ctx, roomKey);
  return run && run.status === "recording" && run.live_frame_key ? run : null;
}

/** Whether a fed session can take a picture: not a hosted assistant, whose
 *  sends refuse images (pendingMessages HOSTED_IMAGE_REFUSAL), so a frame in
 *  its chunk would fail the words with it. */
async function readsImages(ctx: any, target: string): Promise<boolean> {
  const conv = await findConversationByAnyRefWhere(ctx, target, () => true);
  return !!conv && !isHostedAgentType(conv.agent_type);
}

/** Who is sharing a screen in the room now, by name: teammates seated with
 *  `sharing` on, and admitted guests whose page says it is sharing. */
async function sharersIn(ctx: any, roomKey: string, now: number): Promise<string[]> {
  const members = liveMembers(
    await ctx.db.query("call_members").withIndex("by_room", (q: any) => q.eq("room_key", roomKey)).collect(),
    now,
  ) as Doc<"call_members">[];
  const guests = await admittedGuests(ctx, roomKey, now);
  return [...new Set([...members.filter((m) => m.sharing).map((m) => m.user_name), ...guests.filter((g) => g.sharing).map((g) => g.name)])].sort();
}

/**
 * Start the room's share loop unless one is running. Called on every beat of
 * somebody sharing, so it answers cheaply: a running loop, a room nobody
 * films, or a call that feeds no agent cost one or two indexed reads.
 */
export async function kickShareFeed(ctx: any, roomKey: string): Promise<void> {
  const now = Date.now();
  const feed = await feedFor(ctx, roomKey);
  if (feed?.looping && now - feed.looked_at < SHARE_LOOP_STALE_MS) return;
  if (!(await filmedRun(ctx, roomKey))) return;
  const t: Transcript | null = await liveTranscriptFor(ctx, roomKey);
  if (!t || screenRoutes(t).length === 0) return;
  const gen = (feed?.gen ?? 0) + 1;
  if (feed) {
    await ctx.db.patch(feed._id, {
      gen,
      looping: true,
      looked_at: now,
      ...(String(feed.transcript_id) === String(t._id)
        ? {}
        : { transcript_id: t._id, sharing: [], start_pending: undefined, kept_thumb: undefined, kept_at: undefined, no_frames: undefined }),
    });
  } else {
    await ctx.db.insert("call_share_feeds", { room_key: roomKey, transcript_id: t._id, gen, looping: true, looked_at: now, sharing: [] });
  }
  await ctx.scheduler.runAfter(SHARE_FIRST_LOOK_MS, internal.callShareFeed.look, { room_key: roomKey, gen });
}

export type LookPlan = {
  transcript_id: Id<"transcripts">;
  run_id: Id<"call_recordings">;
  live_frame_key: string;
  names: string;
  start_pending: boolean;
  kept_thumb: ArrayBuffer | null;
  kept_at: number[];
};

/**
 * One look's bookkeeping, in one transaction: re-ask the gate (live call,
 * filmed room, an agent fed), say who started or stopped sharing, give every
 * fed agent that has none a watermark so it is owed what comes next, and
 * answer whether to look at the picture. Null ends the loop.
 */
export const beginShareLook = internalMutation({
  args: { room_key: v.string(), gen: v.number() },
  handler: async (ctx, args): Promise<LookPlan | null> => {
    const feed = await feedFor(ctx, args.room_key);
    if (!feed || feed.gen !== args.gen || !feed.looping) return null;
    const now = Date.now();
    const t: Transcript | null = await liveTranscriptFor(ctx, args.room_key);
    const sameCall = !!t && String(t._id) === String(feed.transcript_id);
    const run = await filmedRun(ctx, args.room_key);
    const routes = t ? screenRoutes(t) : [];
    const anyoneSharing = await sharersIn(ctx, args.room_key, now);
    const shown = sameCall && run && routes.length ? anyoneSharing : [];
    const started = shown.filter((n) => !feed.sharing.includes(n));
    // Said only to agents still fed: with none left there is nobody to tell.
    const stopped = sameCall && routes.length ? feed.sharing.filter((n) => !shown.includes(n)) : [];

    // Every agent fed now is owed the screen from this moment: one joining
    // mid-share gets a frame at the next look, not the share's history.
    let startPending = !!feed.start_pending || started.length > 0;
    // Sessions already found unable to take a picture: asked once per call.
    const noFrames = sameCall ? [...(feed.no_frames ?? [])] : [];
    if (t && sameCall && shown.length) {
      const fresh: string[] = [];
      for (const r of routes) {
        if (r.frames_at !== undefined || noFrames.includes(r.target)) continue;
        if (await readsImages(ctx, r.target)) fresh.push(r.target);
        else noFrames.push(r.target);
      }
      if (fresh.length) {
        startPending = true;
        await ctx.db.patch(t._id, {
          routes: t.routes.map((r) => (r.kind === "session" && fresh.includes(r.target) && r.frames_at === undefined ? { ...r, frames_at: now - 1 } : r)),
        });
      }
    }
    let told = false;
    if (sameCall && stopped.length) {
      // Still sharing but no longer filmed: the pictures stop, not the share.
      const unfilmed = run ? [] : stopped.filter((n) => anyoneSharing.includes(n));
      const ended = stopped.filter((n) => !unfilmed.includes(n));
      for (const [names, reason] of [[ended, "ended"], [unfilmed, "unfilmed"]] as const) {
        if (!names.length) continue;
        await ctx.db.insert("call_share_frames", { transcript_id: feed.transcript_id, at: now, kind: "stop", names: sharerNames(names), reason });
        told = true;
      }
    }
    if (started.length) {
      await ctx.db.insert("call_share_frames", { transcript_id: t!._id, ...(run ? { run_id: run._id } : {}), at: now, kind: "start", names: sharerNames(started) });
      told = true;
    }
    const looping = shown.length > 0;
    await ctx.db.patch(feed._id, {
      sharing: shown,
      looked_at: now,
      no_frames: noFrames.length ? noFrames : undefined,
      looping,
      start_pending: looping && startPending ? true : undefined,
      ...(looping ? {} : { kept_thumb: undefined, kept_at: undefined }),
    });
    if (told) {
      await ctx.scheduler.runAfter(0, internal.transcripts.deliverRoutes, { transcript_id: feed.transcript_id, include_after_routes: false, reason: "flush" });
    }
    if (!looping || !run || !t) return null;
    return {
      transcript_id: t._id,
      run_id: run._id,
      live_frame_key: run.live_frame_key!,
      names: sharerNames(shown),
      start_pending: startPending,
      kept_thumb: feed.kept_thumb ?? null,
      kept_at: feed.kept_at ?? [],
    };
  },
});

/** A frame the look kept: its event, the cap's clock, and a delivery run so
 *  the agents get it at their next chance (sessionDeliveryVerdict paces it).
 *  A loop that was replaced meanwhile drops the picture it stored. */
export const keepShareFrame = internalMutation({
  args: {
    room_key: v.string(),
    gen: v.number(),
    transcript_id: v.id("transcripts"),
    run_id: v.id("call_recordings"),
    storage_id: v.id("_storage"),
    at: v.number(),
    names: v.string(),
    width: v.number(),
    height: v.number(),
    bytes: v.number(),
    thumb: v.bytes(),
  },
  handler: async (ctx, args): Promise<boolean> => {
    const feed = await feedFor(ctx, args.room_key);
    if (!feed || feed.gen !== args.gen || !feed.looping || String(feed.transcript_id) !== String(args.transcript_id)) {
      await ctx.storage.delete(args.storage_id);
      return false;
    }
    await ctx.db.insert("call_share_frames", {
      transcript_id: args.transcript_id,
      run_id: args.run_id,
      at: args.at,
      kind: "frame",
      names: args.names,
      storage_id: args.storage_id,
      width: args.width,
      height: args.height,
      bytes: args.bytes,
    });
    await ctx.db.patch(feed._id, {
      kept_thumb: args.thumb,
      kept_at: [...(feed.kept_at ?? []).filter((t) => args.at - t < 60_000), args.at],
      start_pending: undefined,
    });
    await ctx.scheduler.runAfter(0, internal.transcripts.deliverRoutes, { transcript_id: args.transcript_id, include_after_routes: false, reason: "flush" });
    return true;
  },
});

/** Read the room's live picture: its bytes, or null when LiveKit has not
 *  written one yet, the bucket is not set up, or it is not a sane JPEG. */
async function livePicture(key: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const signed = await callRecordingGetUrl(key, "fresh");
  if (!signed) return null;
  const res = await fetch(signed.url);
  if (!res.ok) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > SHARE_FRAME_MAX_BYTES || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  return bytes;
}

/** One beat of the loop: the bookkeeping, a look at the picture, maybe a
 *  kept frame, and the next beat. `prev` is the last look's change-test
 *  picture, carried here rather than written every beat. */
export const look = internalAction({
  args: { room_key: v.string(), gen: v.number(), prev: v.optional(v.bytes()) },
  handler: async (ctx, args): Promise<void> => {
    const plan: LookPlan | null = await ctx.runMutation(internal.callShareFeed.beginShareLook, { room_key: args.room_key, gen: args.gen });
    if (!plan) return;
    let prev: ArrayBuffer | undefined = args.prev;
    try {
      const bytes = await livePicture(plan.live_frame_key);
      if (bytes) {
        // RGB into a typed array (the runtime has no Buffer), and bounded well
        // inside an action's memory: the room's picture is 1080p, 6 MB decoded.
        const img = decodeJpeg(bytes, { useTArray: true, formatAsRGBA: false, maxResolutionInMP: 10, maxMemoryUsageInMB: 40 });
        const thumb = thumbnail(img.data, img.width, img.height, 3);
        const now = Date.now();
        const verdict = frameVerdict({
          now,
          thumb,
          lastKept: plan.kept_thumb ? new Uint8Array(plan.kept_thumb) : null,
          lastLook: args.prev ? new Uint8Array(args.prev) : null,
          keptAt: plan.kept_at,
          startPending: plan.start_pending,
        });
        if (verdict.keep) {
          const storageId = await ctx.storage.store(new Blob([bytes], { type: "image/jpeg" }));
          await ctx.runMutation(internal.callShareFeed.keepShareFrame, {
            room_key: args.room_key,
            gen: args.gen,
            transcript_id: plan.transcript_id,
            run_id: plan.run_id,
            storage_id: storageId,
            at: now,
            names: plan.names,
            width: img.width,
            height: img.height,
            bytes: bytes.length,
            thumb: thumb.buffer.slice(0) as ArrayBuffer,
          });
        }
        prev = thumb.buffer.slice(0) as ArrayBuffer;
      }
    } catch (err) {
      // A picture that could not be read is skipped; the next beat looks again.
      console.warn(`[callShareFeed] look failed for ${args.room_key}:`, String(err).slice(0, 200));
    }
    await ctx.scheduler.runAfter(SHARE_LOOK_MS, internal.callShareFeed.look, { room_key: args.room_key, gen: args.gen, ...(prev ? { prev } : {}) });
  },
});
