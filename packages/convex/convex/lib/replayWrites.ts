// Writes to a recording's manifest row (replays.ts), used by the ingest door,
// the sign route and the adapters: the stub any first word of a recording
// opens, the manifest update, the link to an error group, and the chunk and
// stylesheet lists the player reads.
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { takeFromWindow } from "../ipRateLimit";
import { nextShortId } from "../counters";
import { parseReplayChunkKey, parseReplayDomChunkKey } from "./r2";
import { REPLAY_LIMITS, cleanKeepReasons, type ReplayProvider } from "@codecast/shared/contracts/replay";
import { INGEST_SHORT_ID_PREFIX, type IngestItem, type SourceProvider } from "@codecast/shared/contracts/ingest";
import { REPLAY_DOM_LIMITS, REPLAY_STYLE_LIMITS, type ReplayChunkKind } from "@codecast/shared/contracts/replayPlayer";
import { patchReplay } from "./replayIndex";
import { moveTally } from "./replayTallies";
import { optedOutAmong, sourceOwnerOptedOut } from "./telemetryOptOut";

type ReplayItem = Extract<IngestItem, { type: "replay" }>;
type Db = { db: any };
type WriteCtx = { db: any; scheduler: any };

/** How many error groups one recording links to; past this the oldest links stay and new ones are dropped. */
export const REPLAY_GROUP_LINKS_MAX = 50;
/** A manifest update waits this long before assembling, so the chunks it names have landed. */
const ASSEMBLE_DELAY_MS = 5_000;
/** A queued assembly that has not written its timeline by now is presumed dead, and the next manifest queues another. */
const ASSEMBLE_STALE_MS = 10 * 60_000;
/**
 * New recordings one source may open per hour. Anything holding the public
 * ingest key can name a fresh replay id on every sign, error item or
 * manifest, and each opens a row and a short id; past this they are refused
 * (a chunk sign answers 400, an error keeps no recording link).
 */
export const REPLAYS_NEW_PER_HOUR = 300;

/** The provider a recording from this source is: our recorder, unless the source mirrors a vendor. */
export function replayProviderFor(source: SourceProvider): ReplayProvider {
  return source === "posthog" || source === "sentry" ? source : "sdk";
}

export async function findReplay(ctx: Db, sourceId: Id<"event_sources">, externalId: string): Promise<Doc<"replays"> | null> {
  return await ctx.db
    .query("replays")
    .withIndex("by_source_external", (q: any) => q.eq("source_id", sourceId).eq("external_id", externalId))
    .first();
}

/**
 * The manifest row for a recording, opened as a stub when this is the first
 * the backend hears of it. Any of three things may arrive first (a chunk
 * signature, an error carrying the replay id, the manifest item), so each of
 * them opens it the same way and the others fill it in. Null when the source
 * is past REPLAYS_NEW_PER_HOUR; an import a person asked for is not capped.
 */
export async function ensureReplay(ctx: Db, source: Doc<"event_sources">, externalId: string, now: number, opts: { capped?: boolean } = { capped: true }): Promise<Doc<"replays"> | null> {
  const existing = await findReplay(ctx, source._id, externalId);
  if (existing) return existing;
  if (opts.capped !== false && !(await takeFromWindow(ctx.db, `replay-new:${source._id}`, REPLAYS_NEW_PER_HOUR, 3600_000, 1)).granted) return null;
  const row = {
    workspace: source.workspace,
    team_id: source.team_id,
    source_id: source._id,
    short_id: await nextShortId(ctx.db, INGEST_SHORT_ID_PREFIX.replay),
    provider: replayProviderFor(source.provider),
    external_id: externalId,
    started_at: now,
    counts: { clicks: 0, errors: 0, failed_requests: 0 },
    group_ids: [],
    chunk_keys: [],
    created_at: now,
    updated_at: now,
  };
  await startTalliesIfEmpty(ctx, source, now);
  const id = await ctx.db.insert("replays", row);
  await moveTally(ctx, { workspace: row.workspace, source_id: row.source_id }, null, row, now);
  return { ...row, _id: id, _creationTime: now } as Doc<"replays">;
}

/**
 * A source's first recording starts its tallies at zero, so they are whole from here on (lib/replayTallies.ts). The
 * stub of a recording dropped for an opted-out person is no recording: it counts nowhere, so it neither blocks
 * this start nor needs to be the one that makes it.
 */
async function startTalliesIfEmpty(ctx: Db, source: Doc<"event_sources">, now: number): Promise<void> {
  if (source.replay_tally_at !== undefined) return;
  const counted = await ctx.db
    .query("replays")
    .withIndex("by_source_live", (q: any) => q.eq("source_id", source._id).eq("opted_out_at", undefined))
    .first();
  if (!counted) await ctx.db.patch(source._id, { replay_tally_at: now });
}

/** The workspace of the stub left for a recording whose person opted out: no viewer's key matches it, so no list or search shows the row. */
export const OPTED_OUT_REPLAY_WORKSPACE = "opted-out";
/** Chunks put into the bucket just before the recording was dropped can still land for as long as their signed URL lives; a second sweep removes them. */
const LATE_UPLOAD_SWEEP_MS = REPLAY_LIMITS.signed_url_ttl_s * 1000 + 60_000;

/** Whether a recording's user names anyone: an id, an email or a name. */
const namesSomeone = (user: Doc<"replays">["user"]): boolean => !!(user?.id || user?.email || user?.name);

/** The keys of a recording that live in the bucket: its chunks, DOM chunks and the converter's saved state. */
export function replayObjectKeys(row: Pick<Doc<"replays">, "chunk_keys" | "dom_chunk_keys" | "import_rest" | "read_to">): string[] {
  return [...row.chunk_keys, ...(row.dom_chunk_keys ?? []), ...[row.import_rest?.carry_key, row.read_to?.carry_key].filter((k): k is string => !!k)];
}

/**
 * The manifest of a person who opted out of telemetry was refused at the door (lib/ingestOptOut.ts). Whatever of
 * that recording is already here goes: the row is replaced by a bare stub that names no person, no url and no
 * chunk, its cached timeline is blanked and its tally goes, and its chunks are removed from the bucket
 * (replays.deleteChunks). The stub (`opted_out_at`) is what a later chunk sign finds, so it answers with no
 * upload URL and writes nothing. A recording whose row names anyone but `userId` stays. A caller that already
 * holds the row passes it (`opts.row`), so a duplicate row cannot be mistaken for it. `opts.uncapped` opens the stub
 * of an import a person asked for even when the source's window of new recordings is full.
 *
 * The stub names no user, so the purge's by_user_started read never finds it again: the moment its save opened, with
 * the judges' runs, reviews and stored bodies, is removed here, by a scheduled mutation (ingest.purgeRecordingMoments)
 * because a delete in this function would make every dispatch action that reaches the ingest batch a row-deleting one.
 * The purge passes `opts.momentsPurged` when it removes them itself.
 */
export async function dropOptedOutReplay(ctx: WriteCtx, source: Doc<"event_sources">, externalId: string, now: number, userId?: string, opts: { row?: Doc<"replays">; uncapped?: boolean; momentsPurged?: boolean } = {}): Promise<void> {
  const row = opts.row ?? (await findReplay(ctx, source._id, externalId));
  if (row?.opted_out_at !== undefined) return;
  // The ingest key and a replay id are all a caller holds: a recording that names anyone else, by id or only by email, is not theirs to clear.
  if (row && namesSomeone(row.user) && row.user?.id !== userId) return;
  if (!row && !opts.uncapped && !(await takeFromWindow(ctx.db, `replay-new:${source._id}`, REPLAYS_NEW_PER_HOUR, 3600_000, 1)).granted) return;
  const stub = {
    workspace: OPTED_OUT_REPLAY_WORKSPACE,
    source_id: source._id,
    short_id: row?.short_id ?? (await nextShortId(ctx.db, INGEST_SHORT_ID_PREFIX.replay)),
    provider: replayProviderFor(source.provider),
    external_id: externalId,
    // Where the recording stood, so a purge of hundreds does not pile its stubs at the newest end of the list.
    started_at: row?.started_at ?? now,
    counts: { clicks: 0, errors: 0, failed_requests: 0 },
    group_ids: [],
    chunk_keys: [],
    opted_out_at: now,
    created_at: row?.created_at ?? now,
    updated_at: now,
  };
  if (!row) {
    await startTalliesIfEmpty(ctx, source, now);
    await ctx.db.insert("replays", stub);
    return;
  }
  await moveTally(ctx, { workspace: row.workspace, source_id: row.source_id }, row, null, now);
  // The cached timeline is blanked in place, not deleted: this path runs inside the ingest batch, which dispatch
  // actions reach, and a delete there would make every one of them a row-deleting action (deleteActions.guard).
  for (const t of await ctx.db.query("replay_timelines").withIndex("by_replay", (q: any) => q.eq("replay_id", row._id)).collect()) await ctx.db.patch(t._id, { timeline_md: "", updated_at: now });
  // The stylesheets are shared by content across a source's recordings of a day, so they stay.
  // The converter's saved state of a long vendor import sits in the same bucket.
  const keys = replayObjectKeys(row);
  await ctx.db.replace(row._id, stub);
  if (!opts.momentsPurged) await ctx.scheduler.runAfter(0, internal.ingest.purgeRecordingMoments, { source_id: row.source_id, short_id: row.short_id });
  if (!keys.length) return;
  await ctx.scheduler.runAfter(0, internal.replays.deleteChunks, { keys, attempt: 0 });
  await ctx.scheduler.runAfter(LATE_UPLOAD_SWEEP_MS, internal.replays.deleteChunks, { keys, attempt: 0 });
}

/**
 * Bucket objects an import wrote before it learned its recording is refused: the DOM capture and the converter's
 * saved state, stored by the importing action ahead of replays.openImport, and the stream and capture of a save a
 * drop overtook. They name no row, so nothing else would ever remove them.
 */
export async function deleteHeldObjects(ctx: { scheduler: any }, keys: ReadonlyArray<string | undefined>): Promise<void> {
  const held = [...new Set(keys.filter((k): k is string => !!k))];
  if (held.length) await ctx.scheduler.runAfter(0, internal.replays.deleteChunks, { keys: held, attempt: 0 });
}

/**
 * A vendor import (replays.openImport) of a recording whose person opted out of telemetry, or one already dropped:
 * the stub it stands as, and nothing is read, stored or filled in over it. Null when the import may go on. A person
 * who opted out is refused whether or not the recording has a row yet and whether or not the source's window of new
 * recordings is full: the stub is opened uncapped, so the refusal never falls through to a real row.
 */
export async function refuseOptedOutImport(ctx: WriteCtx, source: Doc<"event_sources">, externalId: string, userId: string | undefined, now: number, heldKeys: readonly string[] = []): Promise<Doc<"replays"> | null> {
  const named = userId && (await optedOutAmong(ctx, [userId])).size > 0;
  if (named) await dropOptedOutReplay(ctx, source, externalId, now, userId, { uncapped: true });
  const row = await findReplay(ctx, source._id, externalId);
  if (!row || !(named || row.opted_out_at !== undefined)) return null;
  // A live row that names someone else stays (dropOptedOutReplay left it), and its DOM chunks and saved state are
  // stored under keys the capture's own content names: a forced import of the same capture holds those very keys.
  const live = new Set(row.opted_out_at === undefined ? replayObjectKeys(row) : []);
  await deleteHeldObjects(ctx, heldKeys.filter((k) => !live.has(k)));
  return row;
}

/** replays.saveImported on a row that is gone or a stub: nothing is saved, and what the save brought to the bucket goes (a drop overtook it). */
export async function refuseSave(ctx: WriteCtx, row: Doc<"replays"> | null, keys: ReadonlyArray<string | undefined>): Promise<{ saved: false }> {
  if (row) await deleteHeldObjects(ctx, keys);
  return { saved: false };
}

/**
 * A `replay` ingest item (X2): what the SDK knows about the recording. Counts
 * from the SDK stand until the chunks are assembled, which recounts them from
 * the stream itself. Schedules that assembly when chunks exist.
 */
export async function upsertReplayManifest(ctx: WriteCtx, source: Doc<"event_sources">, item: ReplayItem, now: number): Promise<Id<"replays"> | null> {
  const row = await ensureReplay(ctx, source, item.replay_id, now);
  if (!row || row.opted_out_at !== undefined) return null;
  const patch: Partial<Doc<"replays">> = { updated_at: now };
  if (item.url) patch.url = item.url;
  if (item.user) patch.user = item.user;
  if (item.started_at !== undefined && item.started_at < row.started_at) patch.started_at = item.started_at;
  if (item.duration_ms !== undefined) patch.duration_ms = Math.max(0, item.duration_ms);
  // Reasons only add up: a later manifest names the earlier ones too, but one that arrives out of order must not drop any.
  const keptFor = cleanKeepReasons([...(row.kept_for ?? []), ...(item.kept_for ?? [])]);
  if (keptFor && keptFor.join() !== (row.kept_for ?? []).join()) patch.kept_for = keptFor;
  if (item.counts && !row.timeline_at) {
    patch.counts = {
      clicks: item.counts.clicks ?? row.counts.clicks,
      errors: item.counts.errors ?? row.counts.errors,
      failed_requests: item.counts.failed_requests ?? row.counts.failed_requests,
    };
  }
  if (shouldQueueAssembly(row, now)) {
    patch.assemble_at = now;
    await ctx.scheduler.runAfter(ASSEMBLE_DELAY_MS, internal.replays.assemble, { replay_id: row._id });
  }
  await patchReplay(ctx, row, patch);
  return row._id;
}

/**
 * Whether a manifest update should queue an assembly: only when the cached
 * timeline is older than the chunk list, and no assembly is already queued.
 * An SDK that re-sends its manifest (or anyone holding the public ingest key)
 * would otherwise queue a download of up to 60 chunks per item. A queued
 * assembly that never reported back stops counting after ASSEMBLE_STALE_MS.
 */
export function shouldQueueAssembly(row: Pick<Doc<"replays">, "chunk_keys" | "chunks_at" | "timeline_at" | "assemble_at">, now: number): boolean {
  if (!row.chunk_keys.length) return false;
  const timelineAt = row.timeline_at ?? 0;
  if (row.timeline_at !== undefined && (row.chunks_at ?? 0) <= timelineAt) return false;
  const queued = row.assemble_at !== undefined && row.assemble_at > timelineAt && now - row.assemble_at < ASSEMBLE_STALE_MS;
  return !queued;
}

/**
 * An error item named a recording (X5): link the recording to the error's
 * group, opening the stub when the manifest has not arrived yet. Returns the
 * replay row for the sample's `replay_id`.
 */
export async function linkReplayToGroup(ctx: Db, source: Doc<"event_sources">, externalId: string, groupId: Id<"event_groups">, now: number): Promise<Id<"replays"> | null> {
  const row = await ensureReplay(ctx, source, externalId, now);
  if (!row || row.opted_out_at !== undefined) return null;
  if (!row.group_ids.some((g) => g === groupId) && row.group_ids.length < REPLAY_GROUP_LINKS_MAX) {
    await patchReplay(ctx, row, { group_ids: [...row.group_ids, groupId], updated_at: now });
  }
  return row._id;
}

/**
 * Whether a chunk or stylesheet sign must write nothing: the recording is the stub of a person who opted out, or
 * it is new and the source is that person's own (workspace `user:<id>`). The sign answers with no upload URL.
 */
async function signRefused(ctx: Db, source: Doc<"event_sources">, externalId: string): Promise<boolean> {
  const existing = await findReplay(ctx, source._id, externalId);
  if (existing) return existing.opted_out_at !== undefined;
  return await sourceOwnerOptedOut(ctx, source.workspace);
}

/**
 * A chunk the SDK is about to upload (the sign route). Chunks are append-only:
 * a sequence number that already holds a different key keeps it and the
 * answer names it as `held`, so a holder of the public ingest key cannot
 * swap a landed chunk for its own. The sign route checks whether `held` ever
 * landed in the bucket; only if it did not (the SDK's PUT failed and it is
 * re-signing that sequence with a grown batch) does it call again with
 * `replaceUnlanded: held`, which swaps exactly that key and nothing newer.
 * Re-signing the same key (same content) is a no-op. Refuses past
 * REPLAY_LIMITS.max_chunks_per_replay.
 */
export async function recordReplayChunk(
  ctx: Db,
  source: Doc<"event_sources">,
  externalId: string,
  seq: number,
  key: string,
  now: number,
  kind: ReplayChunkKind = "events",
  replaceUnlanded?: string,
): Promise<{ ok: true; replay_id: Id<"replays"> | null; held?: string; opted_out?: true } | { ok: false; reason: string }> {
  const max = kind === "dom" ? REPLAY_DOM_LIMITS.max_chunks_per_replay : REPLAY_LIMITS.max_chunks_per_replay;
  if (!Number.isInteger(seq) || seq < 0 || seq >= max) {
    return { ok: false, reason: `seq must be 0 to ${max - 1}` };
  }
  if (await signRefused(ctx, source, externalId)) return { ok: true, replay_id: null, opted_out: true };
  const row = await ensureReplay(ctx, source, externalId, now);
  if (!row) return { ok: false, reason: `this source opened ${REPLAYS_NEW_PER_HOUR} recordings in the last hour; try again later` };
  // The DOM capture the player plays is listed apart from the stream, so the
  // assembly (which reads chunk_keys) never sees it.
  const dom = kind === "dom";
  const parse = dom ? parseReplayDomChunkKey : parseReplayChunkKey;
  const current = (dom ? row.dom_chunk_keys : row.chunk_keys) ?? [];
  if (current.includes(key)) return { ok: true, replay_id: row._id };
  const existing = current.find((k) => parse(k)?.seq === seq);
  if (existing && existing !== replaceUnlanded) return { ok: true, replay_id: row._id, held: existing };
  const next = current.filter((k) => k !== existing);
  next.push(key);
  next.sort((a, b) => (parse(a)?.seq ?? 0) - (parse(b)?.seq ?? 0));
  await ctx.db.patch(row._id, dom ? { dom_chunk_keys: next, updated_at: now } : { chunk_keys: next, chunks_at: now, updated_at: now });
  return { ok: true, replay_id: row._id };
}

/**
 * Name one stylesheet a recording's DOM capture links to (contracts/replayPlayer
 * REPLAY_STYLE_LIMITS). A href already named points at the newer copy, so a
 * sheet stored again on a later day stays readable for as long as the
 * recording is. Refuses past max_per_replay.
 */
export async function recordReplayStyle(
  ctx: Db,
  source: Doc<"event_sources">,
  externalId: string,
  href: string,
  key: string,
  now: number,
): Promise<{ ok: true; opted_out?: true } | { ok: false; reason: string }> {
  if (await signRefused(ctx, source, externalId)) return { ok: true, opted_out: true };
  const row = await ensureReplay(ctx, source, externalId, now);
  if (!row) return { ok: false, reason: `this source opened ${REPLAYS_NEW_PER_HOUR} recordings in the last hour; try again later` };
  const current = row.dom_styles ?? [];
  const same = current.find((s) => s.href === href);
  if (same?.key === key) return { ok: true };
  if (!same && current.length >= REPLAY_STYLE_LIMITS.max_per_replay) return { ok: false, reason: `a recording names at most ${REPLAY_STYLE_LIMITS.max_per_replay} stylesheets` };
  await ctx.db.patch(row._id, { dom_styles: [...current.filter((s) => s.href !== href), { href, key }], updated_at: now });
  return { ok: true };
}
