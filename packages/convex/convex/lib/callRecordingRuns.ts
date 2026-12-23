// A call recording's runs: the rules for moving a `call_recordings` row
// through its life, and the few database helpers the huddle lifecycle needs
// (calls.ts stops a recording when the room empties, transcripts.ts when the
// record ends, the heartbeat nudges it when a screen share starts, a deleted
// team's sweep purges a call's recordings).
//
// A RUN is one press of Record: a composite row (the room as people saw it)
// and a screen row per screen shared while it ran. A screen row names its run
// in `run_id`; a composite row is its own run. Stopping stops the whole run,
// deleting deletes the whole run, and a screen share that starts mid-run gets
// its own row in the same run.
//
// These helpers live here rather than in callRecordings.ts so calls.ts and
// transcripts.ts can reach them without importing callRecordings.ts, which
// imports transcripts.ts for the call record: the cycle stays out of the
// graph instead of being survived at load.
//
// The pure half (everything that takes rows and returns a verdict) is what
// callRecordingRuns.test.ts pins: which shares get a file, how LiveKit's view
// of an egress lands on a row without ever moving it backwards, how often the
// reconciler looks, and who may delete.

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import {
  isRecRoomKey,
  CALL_RECORDING_STATUSES,
  callParticipantKind,
  isRecordingActive,
  isRecordingFilming,
  shareIncludesVideo,
  type CallRecordingErrorKind,
  type CallRecordingStatus,
  type CallRecordingStopReason,
} from "@codecast/shared/contracts";
import { livekitConfigFromEnv, recordingFieldsFromEgress, type LivekitEgress, type LivekitParticipant, screenShareTracks } from "./livekitServer";
import { callRecordingCallPrefix, callRecordingsBucketFromEnv } from "./r2";
import { displayName } from "./displayNames";
import { namerFor } from "./personNaming";
import { postEvent } from "../callChat";
import { isTeamAdmin } from "../privacy";

type RecordingRow = Doc<"call_recordings">;

// ── Timing ────────────────────────────────────────────────────────────────

/** How often the reconciler looks while something is changing (an egress
 *  starting, a stop being written out, the room standing empty) and while a
 *  run simply records. A look is two small LiveKit requests, so the fast
 *  beat is cheap; the slow one is the steady state of a long call, so it is
 *  slow on purpose. What is latency sensitive is told sooner by other means:
 *  calls.heartbeat nudges a look when a teammate's share starts, and a
 *  teammate leaving goes through calls.leaveRoom. The slow beat bounds how
 *  late a share nobody nudged for (a guest's) gets its own file. */
export const RECORDING_POLL_FAST_MS = 3_000;
export const RECORDING_POLL_MS = 20_000;

/** How long after a stop the reconciler keeps its fast beat. The room is
 *  waiting for its "saved" line only in the first minute; past it, a save is
 *  a long upload (or a stop LiveKit ignored) and a look every
 *  RECORDING_POLL_MS is plenty. */
export const RECORDING_STOP_FAST_WINDOW_MS = 60_000;

/** The beat for a save still running past EGRESS_SAVE_TIMEOUT_MS: the long
 *  upload of a long run, which saveOverdue lets take hours. */
export const RECORDING_POLL_SLOW_MS = 60_000;

/** A row LiveKit never acknowledged: the action that asks for the egress died
 *  between the insert and the answer. Past this it is failed, not pending. */
export const EGRESS_ACCEPT_TIMEOUT_MS = 60_000;

/** A row LiveKit never acknowledged while LiveKit itself could not be asked
 *  (ListEgress failing too, so nothing can be adopted by its path). Past this
 *  it fails anyway: the room is not left showing a red mark, and guests held
 *  at the door, for a recording that does not exist. The sweep stops an
 *  egress that turns up later with no live row. */
export const EGRESS_UNREACHABLE_FAIL_MS = 3 * EGRESS_ACCEPT_TIMEOUT_MS;

/** A file we asked LiveKit to stop that is still not finished after this,
 *  and that LiveKit is not visibly finishing (saveOverdue): its upload is
 *  stuck. The bucket is asked whether the file landed anyway (it is then
 *  ready); otherwise the row fails, so a stuck save never holds the room's
 *  "saving" mark, or a later huddle's Record button, for good. An hour of
 *  call uploads in a few minutes; twenty is far past a slow one. */
export const EGRESS_SAVE_TIMEOUT_MS = 20 * 60_000;

/** How long a stop LiveKit IS visibly finishing (its egress "ending", the
 *  file begun) may take before it counts as stuck: at least this, or as long
 *  as the file filmed, whichever is longer. LiveKit uploads the MP4 after the
 *  stop, and a long run can be large (six hours of a 4K screen is tens of
 *  gigabytes), so the short timeout would fail a file that is still on its
 *  way, and the call would say it was lost when it was not. */
export const EGRESS_FINISHING_SAVE_TIMEOUT_MS = 2 * 60 * 60_000;

/** How long a refusal for spent recording minutes is remembered
 *  (noteRecordingOutage): presses meanwhile are refused before they tell the
 *  room anything, and the button says why. Past it the next press asks
 *  LiveKit again, and any egress LiveKit accepts clears it at once. Short,
 *  because the memory is cheap to rebuild (the first refused press after it
 *  lapses brings it back) and a long one would keep Record off long after
 *  somebody raised the plan. To clear it by hand at once, run
 *  `packages/convex/run.sh callRecordings:clearRecordingOutage` with the
 *  stored `since` (system_config key call_recording_outage, its updated_at). */
export const RECORDING_OUTAGE_TTL_MS = 10 * 60_000;

/** A file LiveKit acknowledged but never began writing. A healthy egress
 *  goes active in seconds; one that has not after this will not (a track
 *  composite asked for an MP4 and pictures together sat in "starting" for
 *  twelve minutes, 2026-10-02). It is failed and stopped, so the call says
 *  the file is missing and why instead of the row vanishing when the run
 *  ends with nothing written. */
export const EGRESS_BEGIN_TIMEOUT_MS = 120_000;

/** A row we asked LiveKit to stop that still is not finished after this is
 *  asked again; a stop request can be lost like any other. */
export const STOP_RETRY_MS = 30_000;

/** How long the room must stand empty of teammates on BOTH clocks before the
 *  run is stopped: LiveKit's participant list holds no keeper, and no seat
 *  lease is live (call_members). Either alone lies for a while: a teammate
 *  whose network dropped leaves LiveKit's list mid reconnect while their
 *  seat stays live, and a tab that died without leaving keeps its seat until
 *  the lease lapses (CALL_MEMBER_STALE_MS). Requiring both means a reconnect
 *  never cuts the video, and a dead tab still stops it within about this
 *  plus the lease. The last teammate leaving on purpose does not stop it at
 *  once either (calls.leaveRoom: a reload is a leave and a join); this is the
 *  stop, unless the huddle's record ends first. */
export const RECORDING_EMPTY_ROOM_STOP_MS = 30_000;

/** A room the last teammate left ON PURPOSE (calls.leaveRoom stamped its
 *  emptied_at) holds its recording this much longer before the empty-room
 *  count starts. A leave is often a reload, and a reload under load can take
 *  far more than RECORDING_EMPTY_ROOM_STOP_MS to sit back down; cutting the
 *  video then would break leaveRoom's promise that a reload comes back to
 *  its recording still running. A tab that died without leaving stamps
 *  nothing, so it still stops within RECORDING_EMPTY_ROOM_STOP_MS plus the
 *  seat lease. */
export const RECORDING_LEFT_ROOM_HOLD_MS = 90_000;

/** Has a room stood empty long enough to stop its recording? `emptySince` is
 *  the first look that found it empty on both clocks; `emptiedAt` the
 *  room's own stamp of its last deliberate leave, when that is inside the
 *  huddle's grace (older stamps are a different huddle's). */
export function emptyRoomStopDue(emptySince: number, now: number, emptiedAt?: number | null): boolean {
  const from = emptiedAt != null ? Math.max(emptySince, emptiedAt + RECORDING_LEFT_ROOM_HOLD_MS) : emptySince;
  return now - from >= RECORDING_EMPTY_ROOM_STOP_MS;
}

/** A run that is still recording after this was forgotten by everyone: stop
 *  it. LiveKit has its own ceiling (limit_reached), this is ours, well under
 *  it, so the reason a person reads is ours too. */
export const RECORDING_MAX_RUN_MS = 6 * 60 * 60 * 1000;

/** How far back a press can have left an egress nobody tracks (a row failed
 *  before LiveKit's answer, an answer lost). The sweep asks LiveKit for
 *  untracked egresses only when some press is this recent or some row is
 *  still live: an egress cannot outlive LiveKit's own ceiling, which sits
 *  well inside this, so a deployment nobody has recorded on in a day asks
 *  LiveKit nothing. */
export const RECORDING_ORPHAN_WINDOW_MS = 24 * 60 * 60 * 1000;

/** How often a recording's live frame (r2.callRecordingLiveFramePrefix) is
 *  rewritten while it records: "the screen right now" is at most this old. */
export const LIVE_FRAME_INTERVAL_S = 2;

/** A one off look at a run (a screen share just started) is skipped when the
 *  run was looked at or nudged this recently: a client flapping its `sharing`
 *  flag cannot queue LiveKit calls faster than this. */
export const RECORDING_NUDGE_MIN_GAP_MS = 2_000;

/** A run whose loop has not looked for this long has no loop: the sweep
 *  starts a new one (a loop looks at least every RECORDING_POLL_MS). */
export const RECORDING_LOOP_STALE_MS = 3 * 60_000;

/** Screen files one run may hold. A share toggled on and off makes a file
 *  each time; past this the run keeps the composite and stops adding. */
export const MAX_SCREEN_FILES_PER_RUN = 24;

// ── Runs ──────────────────────────────────────────────────────────────────

/** The run a row belongs to: a composite is its own run. */
export function runIdOf(row: { _id: string; run_id?: string | null }): string {
  return String(row.run_id ?? row._id);
}

/** The people in a room as LiveKit sees it: teammates and guests. LiveKit's
 *  recorder and agents (an agent's face, a server agent) are not anybody a
 *  recording is for, and a room holding only them is empty. */
export function peopleInRoom(participants: readonly LivekitParticipant[]): LivekitParticipant[] {
  return participants.filter(
    (p) =>
      p.identity &&
      p.kind !== "egress" &&
      p.kind !== "agent" &&
      !p.identity.startsWith("EG_") &&
      callParticipantKind(p.identity) !== "agent",
  );
}

/** The people whose presence keeps a recording going. A guest alone never
 *  keeps a huddle going (transcripts.huddleAlive: the admission dies with
 *  the huddle), so a room LiveKit shows holding only guests is as empty as
 *  the seat leases say it is (calls.leaveRoom stops the run when the last
 *  teammate leaves). One rule, both clocks: the seat lease when somebody
 *  leaves, LiveKit's room when a tab died without leaving. */
export function huddleKeepers(participants: readonly LivekitParticipant[]): LivekitParticipant[] {
  return peopleInRoom(participants).filter((p) => callParticipantKind(p.identity) === "person");
}

/** How many times one file is asked of LiveKit before its failure stands.
 *  LiveKit refuses for reasons that pass (no egress worker free this minute,
 *  a request that timed out, a 5xx, an egress that never began), and a share
 *  that lost its own file to one of them would otherwise keep only its small
 *  picture in the room's video for the rest of the run. */
export const START_RETRY_LIMIT = 3;

/** How long a screen file whose start failed waits before it is asked for
 *  again: the reconcile loop's own beat carries the retry. */
export const SCREEN_RETRY_GAP_MS = 30_000;

/** How long a room video refused for want of capacity waits before it is
 *  asked for again. Short, because every retry has to fit inside
 *  EGRESS_ACCEPT_TIMEOUT_MS of the press, and the room is meanwhile shown
 *  "starting" rather than told it failed. */
export const COMPOSITE_RETRY_GAP_MS = 10_000;

type ScreenRowView = {
  kind: string;
  track_sid?: string | null;
  status?: CallRecordingStatus;
  started_at?: number | null;
  stop_reason?: CallRecordingStopReason | null;
  error_kind?: CallRecordingErrorKind | null;
  start_attempts?: number | null;
  updated_at?: number;
};

/** May this failed screen file be asked of LiveKit again now? Only one that
 *  wrote nothing and failed on its own (no stop asked for), not for spent
 *  minutes (which every retry would meet), fewer than START_RETRY_LIMIT
 *  times, and not sooner than SCREEN_RETRY_GAP_MS after it failed. The row
 *  is reused (callRecordings.claimScreen), so a track keeps one row. */
export function screenStartRetryable(row: ScreenRowView, now: number): boolean {
  return (
    row.kind === "screen" &&
    row.status === "failed" &&
    row.started_at == null &&
    row.stop_reason === "failed" &&
    row.error_kind !== "minutes_spent" &&
    (row.start_attempts ?? 1) < START_RETRY_LIMIT &&
    now - (row.updated_at ?? now) >= SCREEN_RETRY_GAP_MS
  );
}

/** The shares in the room that should get a file and have none in this run
 *  yet, or whose file failed in a way worth trying again
 *  (screenStartRetryable). A share is a track: the same person sharing again
 *  publishes a new track and gets a new file. An agent's screen is never
 *  recorded on its own (agents share nothing a person did not already see in
 *  the composite). The cap counts rows, so a retry never takes a new
 *  share's place. */
export function screenSharesToRecord(
  participants: readonly LivekitParticipant[],
  runRows: ReadonlyArray<ScreenRowView>,
  now: number = Date.now(),
): Array<{ identity: string; name: string; trackSid: string; width?: number; height?: number }> {
  const screens = runRows.filter((r) => r.kind === "screen" && r.track_sid);
  const byTrack = new Map(screens.map((r) => [String(r.track_sid), r]));
  const room = screenShareTracks(peopleInRoom(participants));
  const retry = room.filter((t) => {
    const row = byTrack.get(t.trackSid);
    return row !== undefined && screenStartRetryable(row, now);
  });
  const fresh = room.filter((t) => !byTrack.has(t.trackSid));
  const room_left = Math.max(0, MAX_SCREEN_FILES_PER_RUN - byTrack.size);
  return [...retry, ...fresh.slice(0, room_left)];
}

/** When the reconciler should look again, or null when the run is done: the
 *  soonest any active file needs a look. Fast only where speed shows: a file
 *  starting, and the first minute of a stop, while the room waits for its
 *  "saved" line. A start parked on its retry waits exactly for the retry. A
 *  save that runs longer slows down, and one past EGRESS_SAVE_TIMEOUT_MS (a
 *  long upload saveOverdue still allows) slows again, since each look costs a
 *  mutation and two LiveKit requests and a slow save can last hours. */
export function nextPollDelayMs(
  rows: ReadonlyArray<Pick<RecordingRow, "status" | "updated_at"> & Partial<Pick<RecordingRow, "retry_after" | "stop_requested_at">>>,
  now: number,
): number | null {
  const active = rows.filter((r) => isRecordingActive(r.status));
  if (active.length === 0) return null;
  return Math.min(
    ...active.map((r) => {
      if (r.status === "recording") return RECORDING_POLL_MS;
      if (r.status === "starting") return r.retry_after === undefined ? RECORDING_POLL_FAST_MS : Math.max(RECORDING_POLL_FAST_MS, r.retry_after - now);
      const since = now - stopRequestedAt(r);
      if (since < RECORDING_STOP_FAST_WINDOW_MS) return RECORDING_POLL_FAST_MS;
      return since < EGRESS_SAVE_TIMEOUT_MS ? RECORDING_POLL_MS : RECORDING_POLL_SLOW_MS;
    }),
  );
}

/** Bits a screen file spends per pixel of each frame. Screen content is
 *  small high-contrast text, and a keyframe every second re-encodes all of
 *  it each second: at a flat bitrate a 4K share gets a third of the bits per
 *  pixel a 1080p one does, and its glyphs ring and smear. */
export const SCREEN_BITS_PER_PIXEL = 0.1;
/** The floor is LiveKit's own default (4500 kbps), which a 1080p share is
 *  written at today, so no share is written worse than before. The ceiling
 *  keeps an hour of a 4K share near 5 GB. */
export const SCREEN_BITRATE_KBPS = { min: 4500, max: 12000 } as const;

/** The encoding a screen file is written with. Transcoded to H.264 MP4 at
 *  the share's own size rather than copied as published: a published share
 *  is usually VP8, which LiveKit writes to WebM, and WebM from a live track
 *  carries no seek index, so every frame grab would read the file from the
 *  start and Safari would not play it at all. Keyframes every second make a
 *  grab land on the exact moment; 15fps is what a screen share sends. Sizes
 *  are kept even (H.264 wants it) and capped at 4K. The bitrate follows the
 *  pixel count (SCREEN_BITS_PER_PIXEL), rounded to 100 kbps and held inside
 *  SCREEN_BITRATE_KBPS, so a Retina or 4K share keeps its text legible. */
export function screenEncoding(
  track: { width?: number; height?: number },
): { width: number; height: number; framerate: number; key_frame_interval: number; video_bitrate: number } | null {
  if (!track.width || !track.height) return null;
  const scale = Math.min(1, 3840 / track.width, 2160 / track.height);
  const even = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
  const width = even(track.width);
  const height = even(track.height);
  const framerate = 15;
  const kbps = Math.round((width * height * framerate * SCREEN_BITS_PER_PIXEL) / 1000 / 100) * 100;
  const video_bitrate = Math.min(SCREEN_BITRATE_KBPS.max, Math.max(SCREEN_BITRATE_KBPS.min, kbps));
  return { width, height, framerate, key_frame_interval: 1, video_bitrate };
}

// ── LiveKit's view onto a row ─────────────────────────────────────────────

/** A failure as a row stores it: the words people read, and the kind the
 *  loop decides by (CALL_RECORDING_ERROR_KINDS). Every writer of a row's
 *  `error` that classifies one hands both. */
export type RecordingFailure = { error: string; kind?: CallRecordingErrorKind };

/** What the room reads when LiveKit refuses or ends a recording because the
 *  project's recording minutes for the billing period are spent. */
export const RECORDING_MINUTES_SPENT_MESSAGE =
  "Recording is unavailable: the LiveKit plan behind this server has used its recording minutes for the month.";

/** What a file refused for want of egress capacity reads once its retries are
 *  used up. Its sibling above is the refusal that does not pass. */
export const EGRESS_BUSY_MESSAGE = "LiveKit has no recording capacity free right now. Try again in a minute.";

/** Is this LiveKit's "recording minutes used up" in its own words? One test
 *  for both places LiveKit says it: a refused start (the Twirp error's
 *  message) and an egress it ended mid run (the egress's error). LiveKit's
 *  refusal reads "egress minutes exceeded"; the words on an egress ended by
 *  the quota have not been seen yet, so "quota" is matched as well. */
export function isMinutesSpentText(text: string | null | undefined): boolean {
  return /minutes exceeded|quota/i.test(text ?? "");
}

/** LiveKit's error, said so a person knows what happened and can act on it.
 *  LiveKit's raw text never reaches a reader: an upload failure quotes the
 *  S3 client, with the bucket's endpoint, the object's path and request ids
 *  in it, which is infrastructure detail and not copy. The caller logs the
 *  raw text beside the row it belongs to (applyEgress). */
export function plainEgressError(raw: string | undefined | null): Required<RecordingFailure> {
  const text = (raw ?? "").trim();
  const livekit = (error: string) => ({ error, kind: "livekit" as const });
  if (/start signal not received/i.test(text)) return livekit("The recording never began: nobody in the room was sending audio or video yet.");
  if (!text) return livekit("LiveKit stopped the recording without saying why.");
  if (isMinutesSpentText(text)) return { error: RECORDING_MINUTES_SPENT_MESSAGE, kind: "minutes_spent" };
  if (/upload|s3|PutObject|AccessDenied|cloudflarestorage|bucket/i.test(text)) return { error: "The video could not be saved to storage.", kind: "server" };
  if (/limit|max(imum)? duration/i.test(text)) return livekit("The recording stopped at LiveKit's time limit.");
  return livekit("LiveKit stopped the recording unexpectedly.");
}

/** A row's error as a reader sees it. Rows written before plainEgressError
 *  existed can still hold LiveKit's own text ("LiveKit: " and the S3
 *  client's message, with the bucket's endpoint and request ids), so any
 *  stored text that quotes LiveKit or carries a URL is said again in plain
 *  words on the way out, and no endpoint ever reaches a page or the CLI. */
export function plainStoredError(stored: string | undefined | null): string | null {
  if (!stored) return null;
  if (!/^LiveKit:\s|cloudflarestorage|https?:\/\//i.test(stored)) return stored;
  return plainEgressError(stored.replace(/^LiveKit:\s*/i, "")).error;
}

/** What to write to a row given LiveKit's latest view of its egress.
 *
 *  `drop` is a run stopped on purpose before LiveKit wrote a frame of it (the
 *  press was undone, the room emptied before anyone published): there is
 *  nothing to keep and nothing went wrong, so the row goes rather than
 *  sitting in the call as a failure. Only then: a file that ever began (we
 *  saw its time 0, or LiveKit reports one) and then failed is a recording
 *  that was lost, an upload that failed after an hour of call, and stays as
 *  a failure that says so, whatever LiveKit reports about its length.
 *
 *  A row never moves backwards. Once we asked for a stop it reads "stopping"
 *  until LiveKit says the file is finished, whatever an earlier poll in
 *  flight reports; a finished row only gains fields it lacked. */
export function egressPatch(
  row: Pick<RecordingRow, "kind" | "status" | "r2_key" | "started_at" | "ended_at" | "duration_ms" | "size_bytes" | "stop_reason" | "error">,
  egress: LivekitEgress,
  /** Why a room video that finished without anyone asking stopped, as the
   *  caller read it in the same look (selfEndReason): this stays pure. */
  endedBecause?: CallRecordingStopReason,
): { drop: true } | { drop: false; patch: Partial<RecordingRow> } {
  const f = recordingFieldsFromEgress(egress);
  const patch: Partial<RecordingRow> = {};
  const set = <K extends keyof RecordingRow>(k: K, value: RecordingRow[K] | undefined) => {
    if (value !== undefined && row[k as keyof typeof row] !== value) patch[k] = value;
  };
  if (row.status === "failed") return { drop: false, patch };
  if (row.status === "ready") {
    if (f.status === "ready") {
      if (row.duration_ms === undefined) set("duration_ms", f.duration_ms);
      if (row.size_bytes === undefined) set("size_bytes", f.size_bytes);
      if (row.ended_at === undefined) set("ended_at", f.ended_at);
    }
    return { drop: false, patch };
  }
  if (f.status === "failed" && row.stop_reason && row.stop_reason !== "failed" && wroteNothing(row, f)) {
    return { drop: true };
  }
  const status: CallRecordingStatus =
    row.status === "stopping" && isRecordingFilming(f.status) ? "stopping" : f.status;
  set("status", status);
  set("r2_key", f.r2_key);
  set("started_at", f.started_at);
  set("ended_at", f.ended_at);
  set("duration_ms", f.duration_ms);
  set("size_bytes", f.size_bytes);
  if (status === "failed") {
    const failure = plainEgressError(f.error ?? egress.error);
    set("error", failure.error);
    set("error_kind", failure.kind);
    if (!row.stop_reason) set("stop_reason", "failed");
  } else if (status === "ready" && !row.stop_reason) {
    // Finished without anyone asking: LiveKit's ceiling, a share that
    // ended, or LiveKit closing the room's file (most often because the
    // media room emptied before codecast's own stop got there). The caller
    // says which it saw (endedBecause); with nothing seen it is "ended".
    set("stop_reason", egress.status === "limit_reached" ? "limit" : row.kind === "screen" ? "share_ended" : (endedBecause ?? "ended"));
  }
  return { drop: false, patch };
}

/** Whether this look would write a room video as finished by itself: the
 *  one case egressPatch needs a cause for (selfEndReason). */
export function endsByItself(row: Pick<RecordingRow, "kind" | "status" | "stop_reason">, egress: LivekitEgress): boolean {
  return (
    row.kind === "composite" &&
    !row.stop_reason &&
    isRecordingActive(row.status) &&
    egress.status !== "limit_reached" &&
    recordingFieldsFromEgress(egress).status === "ready"
  );
}

/** Why a room video LiveKit closed on its own stopped, from what the room
 *  looks like as it closes: the huddle over (no live call record), no
 *  teammate's seat held (LiveKit closes an emptied room's video before our
 *  own empty room stop is due), or neither, which only LiveKit knows. */
export function selfEndReason(room: { huddle_live: boolean; held: boolean }): CallRecordingStopReason {
  if (!room.huddle_live) return "huddle_ended";
  if (!room.held) return "room_empty";
  return "ended";
}

/** Whether LiveKit's view of an egress would change its row at all: what
 *  the reconciler asks before spending a mutation on it. A run that simply
 *  keeps recording answers no on every look. */
export function egressMovesRow(row: Parameters<typeof egressPatch>[0], egress: LivekitEgress): boolean {
  const result = egressPatch(row, egress);
  return result.drop || Object.keys(result.patch).length > 0;
}

/** Did an egress end without writing a frame? We never saw it record (a
 *  look while it ran stamps the row's started_at), and LiveKit's file says
 *  so: no length, no bytes, and an end at its start (an abort before the
 *  first frame reports started_at and ended_at as the same instant). Any one
 *  of those being otherwise means something was filmed and then lost. */
function wroteNothing(
  row: Pick<RecordingRow, "started_at">,
  f: { started_at?: number; ended_at?: number; duration_ms?: number; size_bytes?: number },
): boolean {
  if (row.started_at !== undefined) return false;
  if ((f.duration_ms ?? 0) > 0 || (f.size_bytes ?? 0) > 0) return false;
  return f.started_at === undefined || f.ended_at === undefined || f.ended_at <= f.started_at;
}

// ── Who may delete ────────────────────────────────────────────────────────

/** A run may be deleted by whoever pressed Record, and by an admin of the
 *  call's team (the people who may reshape what everyone else sees,
 *  privacy.isTeamAdmin). Never by the call record's started_by: in a huddle
 *  that is the scribe's seat, which moves to whichever client adopts it.
 *  Nothing may be deleted while any file of the run is still being written
 *  (its MP4 lands after the stop and would outlive its row). Reading the
 *  call is checked separately and first. */
export function mayDeleteRun(
  userId: string,
  runRows: ReadonlyArray<{ kind: string; started_by: string; status: CallRecordingStatus }>,
  isTeamAdmin: boolean,
): { ok: true } | { ok: false; reason: "not_yours" | "still_recording" } {
  const head = runRows.find((r) => r.kind === "composite") ?? runRows[0];
  if (!head || (String(head.started_by) !== String(userId) && !isTeamAdmin)) return { ok: false, reason: "not_yours" };
  if (runRows.some((r) => isRecordingActive(r.status))) return { ok: false, reason: "still_recording" };
  return { ok: true };
}

/** May this person put the call's video on its public link? Publishing reaches
 *  further than deleting (the whole internet rather than the room's
 *  audience), so it takes at least the same authority over every room video
 *  it would publish: whoever pressed Record for each of them, or an admin of
 *  the call's team. Reading the call is checked separately and first, and
 *  taking the video OFF the link needs only that: anyone who may read the
 *  call may make it less public. */
export function mayShareVideo(userId: string, composites: ReadonlyArray<{ started_by: string }>, isTeamAdmin: boolean): boolean {
  return isTeamAdmin || composites.every((c) => String(c.started_by) === String(userId));
}

/** Was this person in the call: a voice in it (`participants`, who the
 *  scribe heard), a face one of its recordings showed (`recorded_people`), or
 *  the record's `started_by` (a recording's maker; in a huddle the scribe's
 *  seat, always somebody sitting in the room). The people a call's words
 *  belong to, as against everyone who may read them. */
export function wasInCall(
  userId: string,
  call: Pick<Doc<"transcripts">, "participants" | "recorded_people" | "started_by">,
): boolean {
  const me = String(userId);
  return (
    String(call.started_by) === me ||
    (call.participants ?? []).some((p) => String(p.id) === me) ||
    (call.recorded_people ?? []).some((id) => String(id) === me)
  );
}

/** May this person open the call's record to anyone (its public link)? Reading
 *  a call is wider than having been in it: a channel huddle is readable by
 *  every channel member, and a teammate may open the session it fed. Putting
 *  every word on the open web, guests' words included, is for the people who
 *  sat through it, or an admin of its team, the same admin who may publish
 *  its video (mayShareVideo). Reading the call is checked separately and
 *  first, and closing the link needs only that: anyone who may read the call
 *  may make it less public. */
export async function mayPublishCall(
  ctx: any,
  userId: Id<"users">,
  call: Pick<Doc<"transcripts">, "room_key" | "participants" | "recorded_people" | "started_by" | "team_id">,
): Promise<boolean> {
  // A desktop recording's recorded_people are the teammates it identified (its
  // huddle, a voice match). They may read it (sd-7532), not publish it.
  const mine = isRecRoomKey(call.room_key) ? String(call.started_by) === String(userId) : wasInCall(String(userId), call);
  return mine || (await isTeamAdmin(ctx, userId, call.team_id));
}

/** Whether the call's team was deleted (and may yet be restored). Every
 *  member lost the call in the app at the delete, so nothing public serves
 *  it either: not its words, not its video. A restore brings each link back
 *  as it was. */
export async function callTeamRetired(ctx: any, call: Pick<Doc<"transcripts">, "team_id">): Promise<boolean> {
  return !!call.team_id && !!(await ctx.db.get(call.team_id))?.deleted_at;
}

/** May this person put one picture from this file on a public link (`cast
 *  call snap --share`)? A picture of a face or a screen reaches as far as the
 *  video on the link does, so it takes the same authority over the file's run
 *  (mayShareVideo: its presser, or a team admin), with one more door: a
 *  screen's own sharer may publish a picture of their own screen. Every
 *  other reader of the call cites the moment instead, which only the call's
 *  readers can open. A run with no room file (none was ever made) is judged
 *  by the rows it has, never by an empty list, which every() would pass. */
export function mayShareFrame(
  userId: string,
  file: { kind: string; participant_identity?: string | null },
  runRows: ReadonlyArray<{ kind: string; started_by: string }>,
  isTeamAdmin: boolean,
): boolean {
  if (file.kind === "screen" && !!file.participant_identity && String(file.participant_identity) === String(userId)) return true;
  const heads = runRows.filter((r) => r.kind === "composite");
  const judged = heads.length ? heads : runRows;
  return judged.length > 0 && mayShareVideo(userId, judged, isTeamAdmin);
}

/** The room videos a call's public link shows: every finished one pressed for
 *  before the moment somebody chose to include the video
 *  (`share_video_through`). A run recorded after that choice is a new
 *  recording nobody chose to publish, so it waits for a fresh choice. A link
 *  shared before the cutoff existed shows what it always showed. */
export function sharedVideoRuns<R extends { kind: string; status: string; started_at?: number | null; requested_at: number }>(
  rows: readonly R[],
  through: number | null | undefined,
): { shared: R[]; later: R[] } {
  const done = rows.filter((r) => r.kind === "composite" && r.status === "ready" && r.started_at != null);
  if (through == null) return { shared: done, later: [] };
  // Strictly before: a press landing in the very millisecond of the choice
  // is not something anybody saw when they made it.
  return { shared: done.filter((r) => r.requested_at < through), later: done.filter((r) => r.requested_at >= through) };
}

// ── Database helpers ──────────────────────────────────────────────────────

// The statuses as index keys: a status is read row by row through by_status
// and by_room_status, so the shared predicates pick which ones to walk.
export const ACTIVE_STATUSES: CallRecordingStatus[] = CALL_RECORDING_STATUSES.filter(isRecordingActive);
export const FILMING_STATUSES: CallRecordingStatus[] = CALL_RECORDING_STATUSES.filter(isRecordingFilming);

/** Every file of the room LiveKit is still working on. */
export async function activeRoomRecordings(ctx: any, roomKey: string): Promise<RecordingRow[]> {
  const out: RecordingRow[] = [];
  for (const status of ACTIVE_STATUSES) {
    out.push(
      ...(await ctx.db
        .query("call_recordings")
        .withIndex("by_room_status", (q: any) => q.eq("room_key", roomKey).eq("status", status))
        .collect()),
    );
  }
  return out;
}

/** The run the room is recording right now: its composite, still starting or
 *  recording. A run being stopped is no longer "recording" to the room. */
export async function liveRoomRun(ctx: any, roomKey: string): Promise<RecordingRow | null> {
  // The further along first: a run already recording wins over a stray
  // press still starting.
  for (const status of [...FILMING_STATUSES].reverse()) {
    // A room has a handful of rows in any one status; read them, keep the run.
    const rows: RecordingRow[] = await ctx.db
      .query("call_recordings")
      .withIndex("by_room_status", (q: any) => q.eq("room_key", roomKey).eq("status", status))
      .collect();
    const row = rows.find((r) => r.kind === "composite");
    if (row) return row;
  }
  return null;
}

/** Is the room being recorded? The one bit the room's people, guests and
 *  late joiners included, are always told. */
export async function isRoomRecording(ctx: any, roomKey: string): Promise<boolean> {
  return (await liveRoomRun(ctx, roomKey)) !== null;
}

/** Recording needs two things this deployment may lack: LiveKit's server
 *  credentials and the private bucket. Said before a press does anything. */
export function recordingConfigured(): boolean {
  return livekitConfigFromEnv() !== null && callRecordingsBucketFromEnv() !== null;
}

// ── A LiveKit plan out of recording minutes ───────────────────────────────
//
// LiveKit refuses every egress once the project's recording minutes for the
// billing period are spent, and keeps refusing until someone raises the plan.
// Finding that out by pressing is the worst way: each press inserts a run,
// tells the room "X started recording" (guests hear the chime and read the
// notice), and a second later tells it "Recording failed". So the first such
// refusal is remembered here (one system_config row), and until it lapses
// (RECORDING_OUTAGE_TTL_MS) or LiveKit accepts an egress again, a press is
// refused before it tells the room anything, and the room's Record button
// says why instead of offering itself.

const RECORDING_OUTAGE_KEY = "call_recording_outage";

/** The remembered outage: what a person is told, and since when. */
export async function recordingOutage(ctx: any): Promise<{ reason: string; since: number } | null> {
  const row = await ctx.db
    .query("system_config")
    .withIndex("by_key", (q: any) => q.eq("key", RECORDING_OUTAGE_KEY))
    .first();
  return row ? { reason: row.value, since: row.updated_at } : null;
}

/** Remember that LiveKit refused for spent minutes. The stamp lifts itself
 *  after RECORDING_OUTAGE_TTL_MS (a scheduled clear, so no reader needs a
 *  clock), and the next press probes LiveKit again. */
export async function noteRecordingOutage(ctx: any, reason: string): Promise<void> {
  if (await recordingOutage(ctx)) return;
  const now = Date.now();
  await ctx.db.insert("system_config", { key: RECORDING_OUTAGE_KEY, value: reason, updated_at: now });
  await ctx.scheduler.runAfter(RECORDING_OUTAGE_TTL_MS, internal.callRecordings.clearRecordingOutage, { since: now });
}

/** Forget the outage: LiveKit accepted an egress, or the stamp from `since`
 *  lapsed (a newer stamp is left alone). */
export async function forgetRecordingOutage(ctx: any, since?: number): Promise<void> {
  const row = await ctx.db
    .query("system_config")
    .withIndex("by_key", (q: any) => q.eq("key", RECORDING_OUTAGE_KEY))
    .first();
  if (row && (since === undefined || row.updated_at === since)) await ctx.db.delete(row._id);
}

export async function teammateName(ctx: any, userId: Id<"users"> | string, readerId?: Id<"users">): Promise<string> {
  const id = ctx.db.normalizeId("users", String(userId));
  const user = id ? await ctx.db.get(id) : null;
  // Named to the reader a screen has: an address only for a teammate who shows it. Stored text and a caller with no reader name for nobody.
  return readerId ? namerFor(ctx, readerId).name(user) : displayName(user);
}

/** Who pressed Record for a file, as the team sees them: the name the run
 *  kept, read from their users row only for a row written before it kept
 *  one. A query that names the presser this way does not re-run whenever
 *  that row moves (a daemon heartbeat, every message they send). */
export async function runStarterName(ctx: any, row: Pick<RecordingRow, "started_by" | "started_by_name">, readerId?: Id<"users">): Promise<string> {
  return row.started_by_name ?? (await teammateName(ctx, row.started_by, readerId));
}

/** Whether a run's video goes out with its call's public link: the link
 *  carries video, and the run was pressed for before the choice's cutoff
 *  (sharedVideoRuns holds the same cutoff for finished files). */
export function runVideoShared(
  call: Pick<Doc<"transcripts">, "share_token" | "share_video_token" | "share_video_through">,
  run: Pick<RecordingRow, "requested_at">,
): boolean {
  return shareIncludesVideo(call) && (call.share_video_through == null || run.requested_at < call.share_video_through);
}

/** Restamp `video_shared` on the call's running room videos after its link
 *  or its video choice changed (callRecordings.setCallShareVideo,
 *  publicShare.claimShareToken): the live notice reads the run row, never
 *  the call record. Only a row whose answer moved is written. */
export async function restampRunShare(
  ctx: any,
  call: Pick<Doc<"transcripts">, "_id" | "share_token" | "share_video_token" | "share_video_through">,
): Promise<void> {
  const rows: RecordingRow[] = await ctx.db
    .query("call_recordings")
    .withIndex("by_transcript", (q: any) => q.eq("transcript_id", call._id))
    .collect();
  for (const r of rows) {
    if (r.kind !== "composite" || !isRecordingActive(r.status)) continue;
    const shared = runVideoShared(call, r);
    if (!!r.video_shared !== shared) await ctx.db.patch(r._id, { video_shared: shared });
  }
}

/** What the room's teammates are told about recording right now, or null
 *  when it is not recording. Nothing in it moves with the clock: it changes
 *  when a run starts, when LiveKit's first frame lands (started_at, once),
 *  and when it stops, so a room full of subscribers is re-pushed three times
 *  a run. An elapsed counter is the client's arithmetic on started_at. This
 *  names a teammate as the team does; a guest is told through callGuests'
 *  own notice, which carries no names and no ids. Here, beside the runs,
 *  because the live room list carries it (calls.getLiveRooms): the room's
 *  recording has one feed on the client, and one home in its store.
 *
 *  It reads the room's runs alone, never the call record nor the presser's
 *  users row: writeSegments moves the record on every transcript line, and
 *  the daemon's heartbeat and every message the presser sends move their
 *  users row, and every query carrying this (the live room list in every
 *  teammate's window, each guest's notice) would re-run with them. What it
 *  needs from either rides on the run row (call_short_id, video_shared,
 *  started_by_name through runStarterName). */
export async function roomRecordingState(ctx: any, roomKey: string) {
  // A run being stopped is no longer recording the room, and LiveKit is
  // still finishing its file: a client may say "saving".
  const run =
    (await liveRoomRun(ctx, roomKey)) ??
    (await activeRoomRecordings(ctx, roomKey)).find((r) => r.kind === "composite" && r.status === "stopping");
  if (!run) return null;
  return {
    status: run.status as "starting" | "recording" | "stopping",
    run_id: run._id,
    transcript_id: run.transcript_id,
    call_short_id: run.call_short_id ?? null,
    started_by: { id: String(run.started_by), name: await runStarterName(ctx, run) },
    requested_at: run.requested_at,
    // The file's time 0: when the room began to be filmed, not the press.
    started_at: run.started_at ?? null,
    // When somebody (or something) asked a stopping run to stop: a new
    // press is accepted RECORDING_RESTART_COOLDOWN_MS after it, however long
    // LiveKit's upload takes, and the button counts from the same moment.
    stop_requested_at: run.stop_requested_at ?? null,
    // This run's video will be on the call's public link once it lands
    // (sharedVideoRuns): the room is told, since a guest's face then goes
    // further than the team.
    video_shared: !!run.video_shared,
  };
}

/** Is the room being filmed, given its roomRecordingState? The one bit a
 *  member's REC mark (calls.getLiveRooms) and a guest's notice
 *  (callGuests.roomNotice) both carry, so the two cannot disagree about a
 *  status: a run being stopped is still LiveKit's work, no longer filming. */
export function roomFilming(run: { status: CallRecordingStatus } | null | undefined): boolean {
  return !!run && isRecordingFilming(run.status);
}

/** When a stopping run was asked to stop: its stamp, or for a row written
 *  before the stamp existed, its last write. */
export function stopRequestedAt(row: Pick<RecordingRow, "stop_requested_at" | "updated_at">): number {
  return row.stop_requested_at ?? row.updated_at;
}

/** Has a stopped file been saving too long to keep waiting for? `egress` is
 *  LiveKit's view of it: null when LiveKit does not know it, undefined when
 *  LiveKit could not be asked this look. A file LiveKit is visibly finishing
 *  (ending, with a time 0) gets EGRESS_FINISHING_SAVE_TIMEOUT_MS or its own
 *  length; so does one LiveKit cannot be asked about, since a blip says
 *  nothing about the upload. One LiveKit forgot, never began, or still shows
 *  as starting or active (the stop was ignored) is stuck past
 *  EGRESS_SAVE_TIMEOUT_MS. */
export function saveOverdue(
  row: Pick<RecordingRow, "status" | "started_at" | "stop_requested_at" | "updated_at">,
  egress: LivekitEgress | null | undefined,
  now: number,
): boolean {
  if (row.status !== "stopping") return false;
  const stopAt = stopRequestedAt(row);
  if (now - stopAt <= EGRESS_SAVE_TIMEOUT_MS) return false;
  const began = row.started_at ?? (egress ? recordingFieldsFromEgress(egress).started_at : undefined);
  const finishing = began !== undefined && (egress === undefined || egress?.status === "ending");
  if (!finishing) return true;
  return now - stopAt > Math.max(EGRESS_FINISHING_SAVE_TIMEOUT_MS, stopAt - began);
}

/** A file failed after somebody or something stopped it, once it had begun
 *  filming: its upload may still land after the row gave up (saveOverdue's
 *  ceiling passed, or LiveKit forgot the egress). The bucket sweep looks for
 *  such files and settles any that landed as ready. A file that failed while
 *  filming carries stop_reason "failed" and is not one. */
export function mayLandLate(row: Pick<RecordingRow, "status" | "started_at" | "stop_reason">): boolean {
  return row.status === "failed" && row.started_at !== undefined && !!row.stop_reason && row.stop_reason !== "failed";
}

/**
 * Stop what the room is recording: every file still being written, of every
 * run (there is one, but a leftover from a lost stop goes too), or of one run
 * (`runId`: the loop ending its own run never touches a newer press). The
 * rows flip to "stopping" here, so the room sees it on this round trip; the
 * egresses are stopped by an action right after, and the reconciler writes
 * the finished files.
 *
 * `stoppedBy` is a LiveKit identity (a user id or a `guest:` one), since
 * anyone in the room may stop. The room is always told, whoever or whatever
 * stopped it (announceRecordEnd): `announceAs` is the teammate who pressed
 * Stop, `guestName` the guest who did, and a stop nobody pressed (the room
 * emptied, the run hit its limit) says why instead. `transcriptId` narrows
 * it to one call's files, for the record ending.
 */
export async function stopRoomRecording(
  ctx: any,
  roomKey: string,
  opts: {
    reason: CallRecordingStopReason;
    stoppedBy?: string;
    announceAs?: Id<"users">;
    guestName?: string;
    transcriptId?: Id<"transcripts">;
    runId?: string;
  },
): Promise<{ stopped: number }> {
  const rows = (await activeRoomRecordings(ctx, roomKey)).filter(
    (r) =>
      (!opts.transcriptId || String(r.transcript_id) === String(opts.transcriptId)) &&
      (!opts.runId || runIdOf(r) === String(opts.runId)),
  );
  const now = Date.now();
  const toStop = rows.filter((r) => r.status !== "stopping");
  for (const r of toStop) {
    await ctx.db.patch(r._id, {
      status: "stopping",
      stop_reason: r.stop_reason ?? opts.reason,
      ...(opts.stoppedBy && !r.stopped_by ? { stopped_by: opts.stoppedBy } : {}),
      // Its own stamp, not updated_at, which every later write from
      // LiveKit's side moves: the restart cooldown and the save timeout
      // both count from the stop.
      stop_requested_at: now,
      updated_at: now,
    });
  }
  if (toStop.length === 0) return { stopped: 0 };
  await ctx.scheduler.runAfter(0, internal.callRecordings.stopEgresses, { ids: toStop.map((r) => r._id) });
  for (const composite of toStop.filter((r) => r.kind === "composite")) {
    await announceRecordEnd(ctx, composite, { reason: opts.reason, by: opts.announceAs, guestName: opts.guestName });
  }
  return { stopped: toStop.length };
}

/** Stop every run a team is recording: the team was deleted, and nothing may
 *  go on filming a room whose people just lost it (teams.retireTeam). Read
 *  off the reconciler's worklist (by_status), which holds only the handful
 *  of rows LiveKit is still working on anywhere. */
export async function stopTeamRecordings(ctx: any, teamId: Id<"teams">, reason: CallRecordingStopReason = "ended"): Promise<number> {
  const rooms = new Set<string>();
  for (const status of FILMING_STATUSES) {
    const rows: RecordingRow[] = await ctx.db
      .query("call_recordings")
      .withIndex("by_status", (q: any) => q.eq("status", status))
      .collect();
    for (const r of rows) if (String(r.team_id) === String(teamId)) rooms.add(r.room_key);
  }
  let stopped = 0;
  for (const room of rooms) stopped += (await stopRoomRecording(ctx, room, { reason })).stopped;
  return stopped;
}

/** What a run filmed, on its call's clock: from the first file's time 0 to
 *  the last file's end. The room's video when it has a start (what a reader
 *  watched), else every file. Null when nothing began filming. */
export function filmedSpan(
  runRows: ReadonlyArray<Pick<RecordingRow, "kind" | "started_at" | "ended_at" | "duration_ms">>,
  callStartedAt: number,
): { from_ms: number; to_ms: number } | null {
  const begun = runRows.filter((r) => r.started_at != null);
  const pick = begun.some((r) => r.kind === "composite") ? begun.filter((r) => r.kind === "composite") : begun;
  if (!pick.length) return null;
  const from = Math.min(...pick.map((r) => r.started_at!));
  const to = Math.max(...pick.map((r) => r.ended_at ?? r.started_at! + (r.duration_ms ?? 0)));
  return { from_ms: Math.max(0, from - callStartedAt), to_ms: Math.max(0, to - callStartedAt) };
}

/** Tell the room a run is no longer filming it, once, at the moment its
 *  composite leaves "starting"/"recording" however that happens: a press
 *  (by a teammate, `by`, or a guest, `guestName`), the room emptying, the
 *  six hour limit, LiveKit ending or failing it. The line is owned by the
 *  presser when nobody signed in did it, and `event_reason` says what
 *  happened, so the thread never reads "X started recording" with no end.
 *  `detail` is a failure's plain words.
 *
 *  `lost` is the one later word about a run whose stop was already told: its
 *  video was being saved when the save failed. Everyone who read "the video
 *  is saving" would otherwise never learn it is gone, so it is its own line
 *  (record_lost), never folded into the stop the room already read. */
export async function announceRecordEnd(
  ctx: any,
  run: Pick<RecordingRow, "_id" | "run_id" | "room_key" | "team_id" | "started_by" | "transcript_id">,
  opts: { reason: CallRecordingStopReason; by?: Id<"users">; guestName?: string; detail?: string; lost?: boolean },
): Promise<void> {
  await postEvent(ctx, {
    room_key: run.room_key,
    team_id: run.team_id,
    user_id: opts.by ?? run.started_by,
    event: opts.lost ? "record_lost" : "record_off",
    transcript_id: run.transcript_id,
    run_id: runIdOf(run),
    reason: opts.reason,
    ...(opts.guestName ? { guest_name: opts.guestName } : {}),
    ...(opts.detail ? { detail: opts.detail } : {}),
  });
}

/** Everyone the room's video shows may watch it: canReadCall admits a
 *  call's `recorded_people` the way it admits its speakers. Noted when a run
 *  starts (whoever is seated) and whenever a person takes a seat while one
 *  runs (calls.joinRoom). A no op when nothing is recording or the person is
 *  already listed, so a seat costs one indexed read. */
export async function noteRecordedPeople(ctx: any, roomKey: string, userIds: ReadonlyArray<Id<"users">>, run?: RecordingRow | null): Promise<void> {
  const live = run === undefined ? await liveRoomRun(ctx, roomKey) : run;
  if (!live || userIds.length === 0) return;
  const call = await ctx.db.get(live.transcript_id);
  if (!call) return;
  const have = new Set((call.recorded_people ?? []).map(String));
  const add: Id<"users">[] = [];
  for (const u of userIds) {
    if (have.has(String(u))) continue;
    have.add(String(u));
    add.push(u);
  }
  if (add.length) await ctx.db.patch(call._id, { recorded_people: [...(call.recorded_people ?? []), ...add] });
}

/** How many of a call's files hold (or are about to hold) video: every row
 *  that has not failed. A row may only reach it through the call's own
 *  rows, never a guess at the press: a refused start, a failed file and a
 *  deleted run all take their count back. Written onto the call record
 *  (`video_runs`) so callFilmed answers off the row, and only when it
 *  changes, so a reconciler's beat that moves a file from recording to
 *  stopping never re-runs the call list. Every writer of a file's status or
 *  existence calls it after its write. */
export async function syncCallVideo(ctx: any, transcriptId: Id<"transcripts">): Promise<void> {
  const call = await ctx.db.get(transcriptId);
  if (!call) return;
  // A call holds a handful of runs, each a composite plus at most
  // MAX_SCREEN_FILES_PER_RUN screens: the same read every call view makes.
  const rows: RecordingRow[] = await ctx.db
    .query("call_recordings")
    .withIndex("by_transcript", (q: any) => q.eq("transcript_id", transcriptId))
    .collect();
  const n = rows.filter((r) => r.status !== "failed").length;
  if ((call.video_runs ?? 0) !== n) await ctx.db.patch(transcriptId, { video_runs: n || undefined });
}

/** A screen share just started in the room: if it is being recorded, look for
 *  the new track now rather than at the next slow beat. The share's track is
 *  published a moment after the client says it is sharing, hence the delay;
 *  the reconciler's own beat is the backstop if this look is early. */
export async function nudgeRecordingForShare(ctx: any, roomKey: string): Promise<void> {
  const run = await liveRoomRun(ctx, roomKey);
  if (!run) return;
  const loop = await recordingLoop(ctx, run._id);
  const now = Date.now();
  if (loop && now - Math.max(loop.looked_at, loop.nudged_at ?? 0) < RECORDING_NUDGE_MIN_GAP_MS) return;
  if (loop) await ctx.db.patch(loop._id, { nudged_at: now });
  await ctx.scheduler.runAfter(2_000, internal.callRecordings.reconcileRun, { run_id: run._id, once: true });
}

/** Remove every recording of one call: its rows, each run's loop, the
 *  frames shared from its files, and everything under the call's prefix in the bucket (files, live frames and
 *  LiveKit's manifests alike). Answers null, touching nothing, while any file
 *  of the call is still being written. */
export async function purgeCallRecordings(ctx: any, transcriptId: Id<"transcripts">): Promise<number | null> {
  const rows: RecordingRow[] = await ctx.db
    .query("call_recordings")
    .withIndex("by_transcript", (q: any) => q.eq("transcript_id", transcriptId))
    .collect();
  // A call nobody recorded has nothing in the bucket (a deleted run took its
  // prefix with it), so it costs no listing.
  if (rows.length === 0) return 0;
  if (rows.some((r) => isRecordingActive(r.status))) return null;
  for (const runId of new Set(rows.map(runIdOf))) {
    const loop = await recordingLoop(ctx, runId as Id<"call_recordings">);
    if (loop) await ctx.db.delete(loop._id);
  }
  for (const r of rows) {
    await deleteFrameShares(ctx, r._id);
    await ctx.db.delete(r._id);
  }
  // The whole call's prefix rather than each row's keys, so a file that
  // landed after its row failed goes too.
  await ctx.scheduler.runAfter(0, internal.callRecordings.deleteObjects, { keys: [], prefixes: [callRecordingCallPrefix(transcriptId)], attempt: 0 });
  await syncCallVideo(ctx, transcriptId);
  return rows.length;
}

/** The public images shared from one file (`cast call snap --share`), gone
 *  with it: the storage object and its row. Every path that removes a file
 *  takes them (a person deleting the run, a deleted team's purge), since a
 *  shared frame is a picture of the call readable by anyone holding its URL,
 *  and once its file's row is gone nothing could find it again. An object
 *  already gone (deleted by hand) is not a reason to keep the recording. */
export async function deleteFrameShares(ctx: any, recordingId: Id<"call_recordings">): Promise<void> {
  const shares = await ctx.db
    .query("call_frame_shares")
    .withIndex("by_recording", (q: any) => q.eq("recording_id", recordingId))
    .collect();
  for (const share of shares) await deleteFrameShare(ctx, share);
}

/** Every public image shared from one call, gone (a deleted team's calls: a
 *  storage URL cannot be gated, so a picture that must stop serving is
 *  deleted rather than hidden). */
export async function deleteCallFrameShares(ctx: any, transcriptId: Id<"transcripts">): Promise<number> {
  const shares = await ctx.db
    .query("call_frame_shares")
    .withIndex("by_transcript", (q: any) => q.eq("transcript_id", transcriptId))
    .collect();
  for (const share of shares) await deleteFrameShare(ctx, share);
  return shares.length;
}

/** One shared picture gone: its public object, then its row. */
export async function deleteFrameShare(ctx: any, share: { _id: Id<"call_frame_shares">; storage_id: Id<"_storage"> }): Promise<void> {
  await ctx.storage.delete(share.storage_id).catch(() => {});
  await ctx.db.delete(share._id);
}

/** A run's loop bookkeeping (call_recording_loops), kept off the rows every
 *  reader subscribes to. */
export async function recordingLoop(ctx: any, runId: Id<"call_recordings">): Promise<Doc<"call_recording_loops"> | null> {
  return await ctx.db
    .query("call_recording_loops")
    .withIndex("by_run", (q: any) => q.eq("run_id", runId))
    .first();
}

/** How long after a huddle starts its default recording is first tried
 *  (callRecordings.autoRecordHuddle), and how often and how many times it
 *  looks again while LiveKit's room has nobody in it yet: the seat is written
 *  before the client connects its media, and LiveKit cannot film a room that
 *  does not exist. */
export const AUTO_RECORD_DELAY_MS = 4_000;
export const AUTO_RECORD_RETRY_MS = 5_000;
export const AUTO_RECORD_ATTEMPTS = 12;

/** Does this team record every new huddle (teams.record_huddles)? */
export async function teamRecordsHuddles(ctx: any, teamId: Id<"teams">): Promise<boolean> {
  return !!(await ctx.db.get(teamId))?.record_huddles;
}
