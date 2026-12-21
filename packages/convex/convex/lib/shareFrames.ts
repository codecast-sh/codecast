// What a live huddle's fed agents see of a screen share (callShareFeed.ts):
// the pacing rules, pure, so cadence, change detection and how a frame sits
// among the transcript lines are each one readable function with tests.
//
// A frame is the recording's live picture (callRecordingRuns.LIVE_FRAME_INTERVAL_S),
// so frames exist only while the room is filmed, the one capture the room was
// told about. Each frame costs the agent an image in its context, so a frame
// is kept only when the screen changed and then settled, at most
// SHARE_FRAME_MIN_GAP_MS apart and SHARE_FRAMES_PER_MIN a minute, and a
// delivery carries at most FRAMES_PER_DELIVERY of them.
import { formatTranscriptChunk, type TranscriptChunkSegment } from "@codecast/shared/contracts";
import { callRefId } from "@codecast/shared/entities";

/** How often the loop looks at the live picture while somebody shares. */
export const SHARE_LOOK_MS = 5_000;
/** The first look after a share starts: the room's picture shows the share
 *  a live frame or two after its track is published. */
export const SHARE_FIRST_LOOK_MS = 4_000;
/** A loop that has not looked for this long is gone: the next sharer's beat
 *  starts another. */
export const SHARE_LOOP_STALE_MS = 20_000;
/** The shortest gap between two kept frames. A share start is exempt. */
export const SHARE_FRAME_MIN_GAP_MS = 10_000;
/** The most frames kept in any minute, a share start's included. */
export const SHARE_FRAMES_PER_MIN = 4;
/** A screen that keeps moving (a video, a long scroll) is still kept this
 *  often, at the picture it shows then. */
export const SHARE_MOVING_KEEP_MS = 30_000;
/** A live picture larger than this is not kept. The room's 1080p JPEG is a
 *  few hundred KB; past this something is wrong with it. */
export const SHARE_FRAME_MAX_BYTES = 1_500_000;
/** The most pictures one delivery to an agent carries: the newest. */
export const FRAMES_PER_DELIVERY = 3;

/** The change test's picture: mean luma over a THUMB_W x THUMB_H grid. */
export const THUMB_W = 64;
export const THUMB_H = 36;
/** A cell counts as changed when its mean luma moved this much (of 255). */
export const CELL_DELTA = 12;
/** The screen changed when at least this share of cells did. A cursor or a
 *  blinking caret is a cell or two; a scroll, a new page or a tab switch is
 *  most of them. */
export const CHANGED_SHARE = 0.02;

/** The change test's picture of a decoded frame: the mean luma of each cell
 *  of a THUMB_W x THUMB_H grid. `channels` is 3 for RGB, 4 for RGBA. */
export function thumbnail(pixels: Uint8Array, width: number, height: number, channels: number): Uint8Array {
  const sums = new Float64Array(THUMB_W * THUMB_H);
  const counts = new Uint32Array(THUMB_W * THUMB_H);
  // Every second pixel each way: a quarter of the work, the same means.
  for (let y = 0; y < height; y += 2) {
    const cy = Math.min(THUMB_H - 1, Math.floor((y * THUMB_H) / height));
    for (let x = 0; x < width; x += 2) {
      const cx = Math.min(THUMB_W - 1, Math.floor((x * THUMB_W) / width));
      const i = (y * width + x) * channels;
      const cell = cy * THUMB_W + cx;
      sums[cell] += 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
      counts[cell]++;
    }
  }
  const out = new Uint8Array(THUMB_W * THUMB_H);
  for (let c = 0; c < out.length; c++) out[c] = counts[c] ? Math.round(sums[c] / counts[c]) : 0;
  return out;
}

/** The share of cells that moved more than CELL_DELTA between two
 *  thumbnails, 0 to 1. A missing or mismatched one counts as all changed. */
export function frameChange(a: Uint8Array | null | undefined, b: Uint8Array | null | undefined): number {
  if (!a || !b || a.length !== b.length || a.length === 0) return 1;
  let changed = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > CELL_DELTA) changed++;
  return changed / a.length;
}

export type FrameVerdict =
  | { keep: true; why: "start" | "changed" | "moving" }
  | { keep: false; why: "capped" | "same" | "settling" };

/** Whether the picture the loop just looked at becomes a frame the agents
 *  get. `startPending`: a share began (or an agent joined mid-share) and no
 *  frame has gone out since, so the next look keeps one unless the minute's
 *  cap is spent. Otherwise a frame is kept when the screen differs from the
 *  last kept frame and has settled (looks the same as the look before), so a
 *  scroll is caught where it stops rather than mid-blur; a screen that never
 *  settles is kept every SHARE_MOVING_KEEP_MS. */
export function frameVerdict(opts: {
  now: number;
  thumb: Uint8Array;
  /** The last kept frame's thumbnail. */
  lastKept: Uint8Array | null;
  /** The previous look's thumbnail. */
  lastLook: Uint8Array | null;
  /** When frames were kept, any order. */
  keptAt: readonly number[];
  startPending: boolean;
}): FrameVerdict {
  const { now, thumb, lastKept, lastLook, keptAt, startPending } = opts;
  const inMinute = keptAt.filter((t) => now - t < 60_000).length;
  if (inMinute >= SHARE_FRAMES_PER_MIN) return { keep: false, why: "capped" };
  if (startPending || !lastKept) return { keep: true, why: "start" };
  const lastKeptAt = keptAt.length ? Math.max(...keptAt) : 0;
  if (now - lastKeptAt < SHARE_FRAME_MIN_GAP_MS) return { keep: false, why: "capped" };
  if (frameChange(thumb, lastKept) < CHANGED_SHARE) return { keep: false, why: "same" };
  if (frameChange(thumb, lastLook) < CHANGED_SHARE) return { keep: true, why: "changed" };
  return now - lastKeptAt >= SHARE_MOVING_KEEP_MS ? { keep: true, why: "moving" } : { keep: false, why: "settling" };
}

/** One thing the room saw on its shared screen, as the feed carries it. */
export type ShareEvent = {
  at: number;
  kind: "start" | "frame" | "stop";
  /** Who is (or was) sharing, as the room names them. */
  names: string;
  /** "unfilmed": the recording stopped mid-share, so the pictures stop. */
  reason?: "ended" | "unfilmed";
  storage_id?: string;
};

/** A moment of the call as `cast call snap` and the web cite it: `cl-42@12:34`,
 *  from the moment's ms since the call started. */
export function callMomentRef(shortId: string | null, atMsIntoCall: number): string | null {
  return shortId ? callRefId(shortId, null, atMsIntoCall) : null;
}

/** The events one delivery carries: every notice, and only the newest
 *  FRAMES_PER_DELIVERY frames (an older frame is a picture the screen no
 *  longer shows). Oldest first. */
export function eventsForDelivery(events: readonly ShareEvent[]): ShareEvent[] {
  const frames = events.filter((e) => e.kind === "frame" && e.storage_id);
  const keep = new Set(frames.slice(-FRAMES_PER_DELIVERY));
  return [...events].sort((a, b) => a.at - b.at).filter((e) => e.kind !== "frame" || keep.has(e));
}

function eventLine(e: ShareEvent, image: number | null, ref: string | null): string {
  if (e.kind === "start") return `[Screen] ${e.names} ${/,| and /.test(e.names) ? "are" : "is"} sharing a screen.`;
  if (e.kind === "stop") {
    return e.reason === "unfilmed"
      ? `[Screen] The recording stopped, so pictures of ${e.names}'s screen stop too.`
      : `[Screen] ${e.names} stopped sharing.`;
  }
  return `[Screen] ${e.names}'s screen${ref ? ` at ${ref}` : ""}: image ${image} attached below.`;
}

/**
 * A delivery's text and pictures: the transcript lines with each screen event
 * placed where it happened among them (by wall clock), and the storage ids of
 * the frames in the order their lines number them. With no events this is
 * exactly the plain chunk.
 */
export function chunkWithScreen(
  segments: ReadonlyArray<TranscriptChunkSegment & { ended_at: number }>,
  events: readonly ShareEvent[],
  call: { short_id: string | null; started_at: number },
): { text: string; images: string[] } {
  const picked = eventsForDelivery(events);
  if (picked.length === 0) return { text: formatTranscriptChunk([...segments]), images: [] };
  const parts: string[] = [];
  const images: string[] = [];
  let run: TranscriptChunkSegment[] = [];
  const flush = () => {
    if (run.length) parts.push(formatTranscriptChunk(run));
    run = [];
  };
  let i = 0;
  for (const s of segments) {
    while (i < picked.length && picked[i].at <= s.ended_at) {
      flush();
      parts.push(placeEvent(picked[i++], images, call));
    }
    run.push(s);
  }
  flush();
  while (i < picked.length) parts.push(placeEvent(picked[i++], images, call));
  return { text: parts.join("\n"), images };
}

function placeEvent(e: ShareEvent, images: string[], call: { short_id: string | null; started_at: number }): string {
  if (e.kind !== "frame" || !e.storage_id) return eventLine(e, null, null);
  images.push(e.storage_id);
  return eventLine(e, images.length, callMomentRef(call.short_id, e.at - call.started_at));
}

/** The names of whoever shares, as one phrase: "Cam", "Cam and Ana". */
export function sharerNames(names: readonly string[]): string {
  const u = [...new Set(names)].sort();
  return u.length <= 1 ? (u[0] ?? "Someone") : `${u.slice(0, -1).join(", ")} and ${u[u.length - 1]}`;
}

/**
 * One route's share of a delivery run (transcripts.deliverRoutes): the screen
 * events it has not had (only a session the share feed marked, frames_at
 * set), its chunk with them placed among its lines, the newest event's time
 * for its watermark, and what the pacing reads, where a screen event counts
 * as a wordless line said at its moment. A route with no events gets exactly
 * the plain chunk.
 */
export function routeScreen<S extends TranscriptChunkSegment & { ended_at: number }>(
  route: { kind: string; frames_at?: number },
  unsent: readonly S[],
  screen: readonly ShareEvent[],
  call: { short_id: string | null; started_at: number },
): { seen: ShareEvent[]; text: string; images: string[]; framesAt: number | undefined; paced: Array<{ text: string; ended_at: number }> } {
  const seen = route.kind === "session" && route.frames_at !== undefined ? screen.filter((e) => e.at > route.frames_at!) : [];
  const placed = chunkWithScreen(unsent, seen, call);
  return {
    seen,
    ...placed,
    framesAt: seen.length ? seen[seen.length - 1].at : undefined,
    paced: [...unsent, ...seen.map((e) => ({ text: "", ended_at: e.at }))],
  };
}
