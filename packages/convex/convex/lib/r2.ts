// Cloudflare R2 buckets this deployment writes to, and presigned URLs into
// them. R2 speaks S3 with region "auto", so signing is the shared SigV4
// presigner (awsSigV4.presignUrl); this module only knows which bucket is
// which and how a URL into it is minted.
//
// Two buckets, kept apart on purpose:
//   media            codecast-media, behind the public media.codecast.sh
//                    domain: published pages' video, addressed by content hash
//                    so a URL is only known to someone who has the page.
//   call recordings  codecast-call-recordings, with no public domain at all.
//                    A huddle's video is read only through a short-lived URL
//                    minted after the same access check the call page runs,
//                    and its credentials can touch nothing else.
//
// Retention differs on purpose. Replays are working material and expire by a
// lifecycle rule on their prefix. Moment bodies expire the same way when
// their source keeps them 30 days, and stay when it keeps them (the rules
// live on the bucket: replays/ and moments-30d/ expire after 30 days,
// moments/ has none). Call recordings get none: a recording is the meeting
// kept, and an age based rule would take a call away from the people it
// belongs to without anyone choosing that. A recording leaves the bucket when
// a person deletes its run (the presser or a team admin), or when its team is
// deleted (callRecordings.purgeTeamRecordings, TEAM_RECORDINGS_PURGE_GRACE_MS
// after the delete, so an operator's restoreTeam inside it stays whole).
// Either way the frames shared from its files (`cast call snap --share`,
// public images in Convex storage) go with it; a deleted team's go at the
// delete itself, since a public URL cannot wait behind a check, so shared
// frames do not survive a restore. Account deletion leaves recordings
// alone for the same reason it leaves the call records: a call belongs to
// its team, not to whoever was in it.

import { fnv1a32, type CallRecordingKind } from "@codecast/shared/contracts";
import { presignUrl } from "./awsSigV4";

export type R2Bucket = {
  endpoint: string; // https://<account>.r2.cloudflarestorage.com
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
};

/** The SigV4 region every bucket is signed for. R2 takes "auto"; another
 *  S3 store (AWS S3, Garage, MinIO) names its own in R2_REGION. */
export function r2Region(): string {
  return process.env.R2_REGION || "auto";
}

/** codecast-media, or null when media hosting is not configured. */
export function mediaBucketFromEnv(): (R2Bucket & { publicBase: string }) | null {
  const endpoint = process.env.R2_ENDPOINT, accessKeyId = process.env.R2_ACCESS_KEY_ID, secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  if (!endpoint || !accessKeyId || !secretAccessKey) return null;
  return { endpoint, accessKeyId, secretAccessKey, bucket: process.env.R2_BUCKET || "codecast-media", publicBase: (process.env.MEDIA_PUBLIC_BASE || "https://media.codecast.sh").replace(/\/$/, "") };
}

/** The private call recordings bucket, or null when recording is not
 *  configured. Shares the account endpoint with media and nothing else: its
 *  own token, scoped to this bucket alone. */
export function callRecordingsBucketFromEnv(): R2Bucket | null {
  const endpoint = process.env.R2_ENDPOINT;
  const bucket = process.env.CALL_REC_R2_BUCKET;
  const accessKeyId = process.env.CALL_REC_R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.CALL_REC_R2_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return { endpoint, accessKeyId, secretAccessKey, bucket };
}

/** The private session replays bucket (codecast-replays, external-data.md
 *  X5), or null when replays are not configured. Like call recordings: the
 *  account endpoint, and a token scoped to this bucket alone. Lifecycle
 *  rules expire REPLAYS_ROOT and MOMENTS_30D_ROOT after 30 days. */
export function replaysBucketFromEnv(): R2Bucket | null {
  const endpoint = process.env.R2_ENDPOINT;
  const bucket = process.env.REPLAYS_R2_BUCKET || "codecast-replays";
  const accessKeyId = process.env.REPLAYS_R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.REPLAYS_R2_SECRET_ACCESS_KEY;
  if (!endpoint || !accessKeyId || !secretAccessKey) return null;
  return { endpoint, accessKeyId, secretAccessKey, bucket };
}

/** Where every replay chunk lives in its bucket. */
export const REPLAYS_ROOT = "replays/";
/** Moment bodies a source keeps: no lifecycle rule covers this prefix. */
export const MOMENTS_KEPT_ROOT = "moments/";
/** Moment bodies a source keeps 30 days: the bucket's lifecycle rule deletes them. */
export const MOMENTS_30D_ROOT = "moments-30d/";

/** One chunk's key: content addressed under its source and recording, the
 *  sequence number zero padded so a recording's chunks list in order.
 *  `replay` is the source's own replay id, already reduced to safe path
 *  characters by safeReplayPathSegment. */
export function replayChunkKey(opts: { sourceId: string; replay: string; seq: number; sha256: string }): string {
  return `${REPLAYS_ROOT}${opts.sourceId}/${opts.replay}/${String(opts.seq).padStart(4, "0")}-${opts.sha256}.json.gz`;
}

/** A source's replay id as one path segment: anything outside [A-Za-z0-9_-]
 *  becomes "_", so an id can never climb out of its source's prefix. When
 *  that (or the length cap) changed the id, "~" and a hash of the raw id
 *  follow, so "a/b" and "a_b" stay two recordings; "~" never survives the
 *  replacement, so a suffixed segment cannot equal an untouched one. */
export function safeReplayPathSegment(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
  if (safe === id && safe) return safe;
  return `${safe || "_"}~${fnv1a32(id).toString(16).padStart(8, "0")}`;
}

/** The sequence number and sha256 a chunk key names, or null for a key outside the layout. */
export function parseReplayChunkKey(key: string): { seq: number; sha256: string } | null {
  const m = key.match(/^replays\/[^/]+\/[^/]+\/(\d{4,})-([0-9a-f]{64})\.json\.gz$/);
  return m ? { seq: Number(m[1]), sha256: m[2] } : null;
}

/** One chunk of a recording's DOM capture (raw rrweb events, for the player):
 *  beside its semantic chunks, under `dom/`, content addressed the same way
 *  and expired by the same lifecycle rule. */
export function replayDomChunkKey(opts: { sourceId: string; replay: string; seq: number; sha256: string }): string {
  return `${REPLAYS_ROOT}${opts.sourceId}/${opts.replay}/dom/${String(opts.seq).padStart(4, "0")}-${opts.sha256}.json.gz`;
}

/** One stylesheet a DOM capture names (contracts/replayPlayer REPLAY_STYLE_LIMITS): content addressed
 *  under its source and the UTC day it was stored, so recordings made that day share one copy and
 *  none outlives the bucket's 30 day rule while a recording that names it is still kept. The
 *  `~styles` segment can never be a recording's (safeReplayPathSegment puts "~" only after a
 *  non-empty prefix). */
export function replayStyleKey(opts: { sourceId: string; day: string; sha256: string }): string {
  return `${REPLAYS_ROOT}${opts.sourceId}/~styles/${opts.day}/${opts.sha256}.css.gz`;
}

/** The sequence number and sha256 a DOM chunk key names, or null for a key outside that layout. */
export function parseReplayDomChunkKey(key: string): { seq: number; sha256: string } | null {
  const m = key.match(/^replays\/[^/]+\/[^/]+\/dom\/(\d{4,})-([0-9a-f]{64})\.json\.gz$/);
  return m ? { seq: Number(m[1]), sha256: m[2] } : null;
}

/** A presigned URL for one request on one object, or on the bucket itself
 *  when `key` is empty (a listing), with any query `params` signed in. */
export function r2Presign(
  b: R2Bucket,
  method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE",
  key: string,
  expiresSeconds: number,
  now?: Date,
  params?: Record<string, string>,
  /** Headers the request must carry as signed (awsSigV4.presignUrl). */
  headers?: Record<string, string>,
): Promise<string> {
  const object = key.replace(/^\/+/, "");
  return presignUrl({
    method,
    endpoint: b.endpoint,
    path: object ? `/${b.bucket}/${object}` : `/${b.bucket}`,
    region: r2Region(),
    service: "s3",
    accessKeyId: b.accessKeyId,
    secretAccessKey: b.secretAccessKey,
    expiresSeconds,
    now,
    ...(params ? { params } : {}),
    ...(headers ? { headers } : {}),
  });
}

// A presigned URL is a function of the moment it was signed, so a query that
// signed with Date.now() would hand back a new URL on every run and re-push
// every subscriber each time anything else on the page changed (and the
// browser would refetch a video it already has, since the URL is its cache
// key). So reads sign at the start of a fixed window instead: every run inside
// one window produces the same bytes. A URL is good for two windows, so one
// handed out at the very end of its window still has a full window to live.
//
// That is also how late a revocation lands: a URL is a bearer link, the same
// for every reader in its window, so somebody removed from the team (or a
// share link turned off) can keep using one they already hold for up to two
// windows. Readers that do not need a stable URL (the CLI's frame grab) sign
// fresh and short instead: r2FreshGetUrl. A share page's video redirect signs
// stable on a short window of its own, so a player that re-asks while
// scrubbing is sent to the same object URL.
// The window is the caller's (call recordings sign on the shared
// CALL_RECORDING_URL_WINDOW_MS, the one their pages refresh on), so the two
// never drift apart.

/** The signing moment and lifetime for a URL that stays byte-identical
 *  within `windowMs`, and lives at least `windowMs` after any use of it. */
export function stableSigningWindow(nowMs: number, windowMs: number): { signedAt: Date; expiresSeconds: number; expiresAt: number } {
  const start = Math.floor(nowMs / windowMs) * windowMs;
  return { signedAt: new Date(start), expiresSeconds: Math.round((2 * windowMs) / 1000), expiresAt: start + 2 * windowMs };
}

/** A GET URL for a private object, stable within its window. `expiresAt` is
 *  when it stops working, for clients that must refresh before then. */
export async function r2StableGetUrl(
  b: R2Bucket,
  key: string,
  nowMs: number,
  windowMs: number,
  params?: Record<string, string>,
): Promise<{ url: string; expiresAt: number }> {
  const w = stableSigningWindow(nowMs, windowMs);
  return { url: await r2Presign(b, "GET", key, w.expiresSeconds, w.signedAt, params), expiresAt: w.expiresAt };
}

/** What every read of a private recording is signed with: R2 answers the
 *  GET with these response headers (S3's response-* overrides). LiveKit
 *  uploads a file with no Cache-Control, so without this a browser may keep
 *  ranges of a private call in its disk cache, to be found there after the
 *  run is deleted or the viewer has left the team. The override is part of
 *  the signature, so a stable URL stays byte identical within its window.
 *  Never for the media bucket, whose public video is meant to be cached.
 *  Private to this file: a recording is read only through
 *  callRecordingSigner, so no reader can forget it. */
const PRIVATE_OBJECT_GET_PARAMS: Readonly<Record<string, string>> = { "response-cache-control": "private, no-store" };

/** A GET URL signed now, for a reader that uses it at once and never needs
 *  the same bytes twice: one ffmpeg seek. Short, so it is
 *  useless soon after the access check that minted it. */
export const FRESH_URL_SECONDS = 10 * 60;
export async function r2FreshGetUrl(
  b: R2Bucket,
  key: string,
  nowMs: number = Date.now(),
  params?: Record<string, string>,
): Promise<{ url: string; expiresAt: number }> {
  return { url: await r2Presign(b, "GET", key, FRESH_URL_SECONDS, new Date(nowMs), params), expiresAt: nowMs + FRESH_URL_SECONDS * 1000 };
}

/** When a recording's read URL is signed: `stable` within a window (a
 *  reactive query, whose answer must not change every second), or `fresh`
 *  now and short (a reader that uses it at once: one seek, one redirect). */
export type CallRecordingSignWhen = { stable: { at: number; windowMs: number } } | "fresh";
export type CallRecordingSigner = (key: string) => Promise<{ url: string; expiresAt: number }>;

/** The one way to read a call recording: the recordings bucket, signed with
 *  PRIVATE_OBJECT_GET_PARAMS. Null when the bucket is not configured, so a
 *  caller signing many keys resolves it once. The caller has already passed
 *  the access check (canReadCall, or the public share token rule). */
export function callRecordingSigner(when: CallRecordingSignWhen): CallRecordingSigner | null {
  const b = callRecordingsBucketFromEnv();
  if (!b) return null;
  return (key) => {
    const params = recordingGetParams(key);
    return when === "fresh"
      ? r2FreshGetUrl(b, key, Date.now(), params)
      : r2StableGetUrl(b, key, when.stable.at, when.stable.windowMs, params);
  };
}

/** A recording file is always served as `video/mp4`, whatever type its
 *  upload carried: a phone's screen recording arrives labelled
 *  `video/quicktime`, which Chrome will not play though the bytes are the
 *  same MP4 family (H.264 and AAC). Live frames (JPEG) keep their own type. */
export function recordingGetParams(key: string): Record<string, string> {
  return key.endsWith(".mp4") ? { ...PRIVATE_OBJECT_GET_PARAMS, "response-content-type": "video/mp4" } : PRIVATE_OBJECT_GET_PARAMS;
}

/** One recording object's read URL (callRecordingSigner), or null when the
 *  bucket is not configured. */
export async function callRecordingGetUrl(key: string, when: CallRecordingSignWhen): Promise<{ url: string; expiresAt: number } | null> {
  const sign = callRecordingSigner(when);
  return sign ? sign(key) : null;
}

/** Every key under `prefix` (S3 ListObjectsV2, followed page by page). A
 *  list is a GET on the bucket, which the recordings token's object read
 *  covers. Throws on a refused or unreadable answer: a caller deleting by
 *  prefix must know it did not see everything. */
export async function r2ListKeys(b: R2Bucket, prefix: string, maxKeys = 10_000): Promise<string[]> {
  return (await r2ListObjects(b, prefix, maxKeys)).map((o) => o.key);
}

/** r2ListKeys with each object's last write (ms; NaN when the listing did
 *  not say), for a sweep that must leave alone what was written moments ago. */
export async function r2ListObjects(b: R2Bucket, prefix: string, maxKeys = 10_000): Promise<Array<{ key: string; lastModified: number }>> {
  const keys: Array<{ key: string; lastModified: number }> = [];
  let token: string | null = null;
  do {
    const params: Record<string, string> = { "list-type": "2", prefix, ...(token ? { "continuation-token": token } : {}) };
    const url = await r2Presign(b, "GET", "", 300, undefined, params);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`R2 list of ${prefix} answered ${res.status}`);
    const xml = await res.text();
    for (const c of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = c[1].match(/<Key>([^<]*)<\/Key>/);
      const modified = c[1].match(/<LastModified>([^<]*)<\/LastModified>/);
      if (key) keys.push({ key: xmlText(key[1]), lastModified: modified ? Date.parse(modified[1]) : NaN });
    }
    const next = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/) : null;
    token = next ? xmlText(next[1]) : null;
  } while (token && keys.length < maxKeys);
  return keys;
}

const xmlText = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Where one run of a call's recording lives: every file of one press, and
 *  anything LiveKit wrote for it, sits under this prefix. Deleting a run
 *  deletes the prefix, so nothing written under a name nobody recorded (a
 *  late upload, a partial file, a live frame) outlives it. The trailing dash
 *  keeps one press's prefix from matching another's longer timestamp. */
export function callRecordingRunPrefix(opts: { transcriptId: string; requestedAt: number }): string {
  return `${callRecordingCallPrefix(opts.transcriptId)}${opts.requestedAt}-`;
}

/** Where every call recording lives in its bucket: what tells an egress
 *  writing a call's files from anything else the LiveKit project runs. */
export const CALL_RECORDINGS_ROOT = "calls/";

/** How long a deleted team's recordings wait before they leave the bucket.
 *  deleteTeam is a tombstone an operator can lift (teams.restoreTeam); a
 *  restore inside this window brings the team back with its meetings, and
 *  after it the video is gone for good. Here rather than beside the sweep so
 *  teams.ts can schedule it without importing the recording module. */
export const TEAM_RECORDINGS_PURGE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** Everything a call ever wrote to the bucket: every run's files and live
 *  frames, and the manifests LiveKit leaves beside them. Removing a whole
 *  call (its team deleted) deletes this prefix. The trailing slash keeps one
 *  call's prefix from matching a longer id. */
export function callRecordingCallPrefix(transcriptId: string): string {
  return `${CALL_RECORDINGS_ROOT}${transcriptId}/`;
}

/** The run prefix a file's key sits under, or null for a key outside the
 *  layout (never guessed: a prefix too short would delete other runs). */
export function callRecordingRunPrefixOfKey(key: string): string | null {
  const m = key.match(/^calls\/[^/]+\/\d+-/);
  return m ? m[0] : null;
}

/** The manifest LiveKit writes beside every file an egress uploads: a JSON
 *  of the room, its participants and the file, named by the egress, in the
 *  file's own folder (`calls/<call>/EG_x.json`). It sits outside the run
 *  prefix, so a run's delete names it explicitly; null for a key outside the
 *  layout or a row LiveKit never gave an id. */
export function callRecordingManifestKey(fileKey: string, egressId: string | null | undefined): string | null {
  if (!egressId || !/^EG_[A-Za-z0-9]+$/.test(egressId)) return null;
  const m = fileKey.match(/^calls\/[^/]+\//);
  return m ? `${m[0]}${egressId}.json` : null;
}

/** One file of a run: its call, its kind, the press that started the run,
 *  and for a screen file the shared track it records. */
export type CallRecordingFileRef = { transcriptId: string; kind: CallRecordingKind; requestedAt: number; trackSid?: string };

/** Where a call recording's file goes in the recordings bucket: under its
 *  call, named by the press that started its run so a call's files list in
 *  run order and a run's files sit together. Both kinds are MP4: a screen is
 *  transcoded to H.264 at its own size (callRecordingRuns.screenEncoding says
 *  why), never copied as published. The row's r2_key is still rewritten to
 *  the name LiveKit reports, which is the one source of truth. */
export function callRecordingKey(opts: CallRecordingFileRef): string {
  return `${callRecordingFileStem(opts)}.mp4`;
}

/** The live frame of a file while it records: one JPEG LiveKit overwrites
 *  every few seconds (callRecordingRuns.LIVE_FRAME_INTERVAL_S), beside the
 *  file and under the same run prefix. It is what "the screen right now"
 *  reads, since the MP4 only reaches the bucket when its egress ends. LiveKit
 *  adds the `.jpeg` to the prefix it is given. */
export function callRecordingLiveFramePrefix(opts: CallRecordingFileRef): string {
  return `${callRecordingFileStem(opts)}-live`;
}
export const liveFrameKey = (prefix: string) => `${prefix}.jpeg`;

function callRecordingFileStem(opts: CallRecordingFileRef): string {
  const base = callRecordingRunPrefix(opts);
  if (opts.kind === "composite") return `${base}composite`;
  return `${base}screen-${(opts.trackSid ?? "track").replace(/[^A-Za-z0-9_-]/g, "")}`;
}

/** How much of a copied file one upload part carries: above S3's 5 MB floor
 *  for every part but the last, small enough that an action holds one at a
 *  time comfortably. */
export const R2_COPY_PART_BYTES = 8 * 1024 * 1024;

const xmlField = (xml: string, name: string): string | null => xml.match(new RegExp(`<${name}>([^<]+)</${name}>`))?.[1] ?? null;

/** Copy a file another service hosts (a URL that answers Range requests)
 *  into the bucket under `key`, one part at a time, so a meeting's video of
 *  hundreds of megabytes never sits whole in an action's memory. A failure
 *  part way aborts the upload, leaving nothing behind. Returns the size. */
export async function r2CopyFromUrl(
  b: R2Bucket,
  key: string,
  sourceUrl: string,
  opts: { contentType?: string; partBytes?: number } = {},
): Promise<{ bytes: number }> {
  const partBytes = opts.partBytes ?? R2_COPY_PART_BYTES;
  const probe = await fetch(sourceUrl, { headers: { Range: "bytes=0-0" } });
  const total = Number(probe.headers.get("content-range")?.split("/")[1] ?? probe.headers.get("content-length"));
  await probe.body?.cancel();
  if (!probe.ok || !Number.isFinite(total) || total <= 0) throw new Error(`source answered ${probe.status} with no size`);
  const headers = opts.contentType ? { "content-type": opts.contentType } : undefined;
  const created = await fetch(await r2Presign(b, "POST", key, 600, undefined, { uploads: "" }, headers), {
    method: "POST",
    ...(headers ? { headers } : {}),
  });
  const uploadId = xmlField(await created.text(), "UploadId");
  if (!created.ok || !uploadId) throw new Error(`could not start the upload (${created.status})`);
  const parts: Array<{ n: number; etag: string }> = [];
  try {
    for (let start = 0, n = 1; start < total; start += partBytes, n++) {
      const end = Math.min(start + partBytes, total) - 1;
      const piece = await fetch(sourceUrl, { headers: { Range: `bytes=${start}-${end}` } });
      if (piece.status !== 206 && !(piece.status === 200 && start === 0 && end === total - 1)) {
        throw new Error(`source answered ${piece.status} for bytes ${start}-${end}`);
      }
      const body = await piece.arrayBuffer();
      const put = await fetch(await r2Presign(b, "PUT", key, 600, undefined, { partNumber: String(n), uploadId }), { method: "PUT", body });
      const etag = put.headers.get("etag");
      if (!put.ok || !etag) throw new Error(`part ${n} answered ${put.status}`);
      parts.push({ n, etag });
    }
    const xml = `<CompleteMultipartUpload>${parts.map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${p.etag}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
    const done = await fetch(await r2Presign(b, "POST", key, 600, undefined, { uploadId }), { method: "POST", body: xml });
    const answer = await done.text();
    if (!done.ok || /<Error>/.test(answer)) throw new Error(`could not finish the upload (${done.status})`);
    return { bytes: total };
  } catch (e) {
    await fetch(await r2Presign(b, "DELETE", key, 600, undefined, { uploadId }), { method: "DELETE" }).catch(() => {});
    throw e;
  }
}
