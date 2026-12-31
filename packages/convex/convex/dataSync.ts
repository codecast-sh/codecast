// Data sync: the index every machine of one person reads and writes to keep
// the folders their repos declare ([host] data in .codecast/workspace.toml)
// the same everywhere. The daemon's loop (packages/cli/src/dataSync) uploads a
// file's bytes to storage, commits its row here, and reads every row past the
// last `seq` it saw. Every function is scoped to the caller: a row is one
// person's file and nobody else's.
import { ConvexError, v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { mutation, query } from "./functions";
import type { Id } from "./_generated/dataModel";
import { deviceTokenCaller } from "./apiTokens";
import { bytesInUse, holdFields, holdOf, holdVersion, HOLD_REASON_MAX, isNewRow, keepReplaced, noteHold, noteSwitch, openHere, refuseRecordsMachine, settleHeld, standingOf, storedContent, verdictOf } from "./lib/dataSyncHold";
import { ownDevice } from "./lib/ownDevice";
import { storageUrl } from "./lib/storageUrl";
import {
  DATA_SYNC_MAX_FILE_BYTES,
  DATA_SYNC_MAX_USER_BYTES,
  DATA_SYNC_PAGE,
  dataFolderProblem,
  dataRelProblem,
} from "@codecast/shared/contracts/dataSync";

/** Who calls: a signed-in browser, else a token's person; boundDeviceId is the machine the token's own row names. */
async function requireCaller(ctx: any, apiToken: string | undefined): Promise<{ userId: Id<"users">; signedIn: boolean; boundDeviceId?: string }> {
  const session = await getAuthUserId(ctx);
  const token = await deviceTokenCaller(ctx, apiToken);
  const userId = session ?? token?.userId;
  if (!userId) throw new Error("Authentication required");
  return { userId, signedIn: !!session, boundDeviceId: token?.boundDeviceId };
}

/** The caller of a function that moves files, or lists them: never a machine that is kept for its records. */
async function requireMover(ctx: any, apiToken: string | undefined): Promise<Id<"users">> {
  const { userId, boundDeviceId } = await requireCaller(ctx, apiToken);
  await refuseRecordsMachine(ctx, userId, boundDeviceId);
  return userId;
}

const foldersOf = (ctx: { db: any }, userId: Id<"users">): Promise<any[]> =>
  ctx.db.query("data_folders").withIndex("by_user_path", (q: any) => q.eq("user_id", userId)).collect();
const lastSeqOf = async (ctx: { db: any }, userId: Id<"users">): Promise<number> =>
  (await ctx.db.query("data_files").withIndex("by_user_seq", (q: any) => q.eq("user_id", userId)).order("desc").first())?.seq ?? 0;

const fileAt = (ctx: { db: any }, userId: Id<"users">, folder: string, rel: string): Promise<any> =>
  ctx.db.query("data_files").withIndex("by_user_folder_rel", (q: any) => q.eq("user_id", userId).eq("folder", folder).eq("rel", rel)).first();

/** Convex keeps a blob's sha256 as base64; the index keys files by hex. */
const hexOf = (b64: string): string => Array.from(atob(b64), (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");

/** Records that a repo declared these folders; every machine of the caller then syncs them. */
export const declareFolders = mutation({
  args: { api_token: v.optional(v.string()), folders: v.array(v.object({ path: v.string(), declared_by: v.optional(v.string()) })) },
  handler: async (ctx, args): Promise<{ added: string[] }> => {
    const { userId } = await requireCaller(ctx, args.api_token);
    const added: string[] = [];
    // A folder added beside others takes over their hold, or their explicit off.
    const carrier = (await foldersOf(ctx, userId))[0];
    for (const f of args.folders.slice(0, 50)) {
      const problem = dataFolderProblem(f.path);
      if (problem) throw new Error(`data folder ${f.path}: ${problem}`);
      const existing = await ctx.db.query("data_folders").withIndex("by_user_path", (q: any) => q.eq("user_id", userId).eq("path", f.path)).first();
      if (existing) {
        if (f.declared_by && existing.declared_by !== f.declared_by) await ctx.db.patch(existing._id, { declared_by: f.declared_by, updated_at: Date.now() });
        continue;
      }
      const now = Date.now();
      await ctx.db.insert("data_folders", { user_id: userId, path: f.path, declared_by: f.declared_by, bytes: 0, files: 0, created_at: now, updated_at: now, ...holdFields(carrier) });
      added.push(f.path);
    }
    // This moves no file, so a machine kept for its records may call it, and it is one of the two places a hold is noted.
    const rows = await foldersOf(ctx, userId);
    const hold = await holdOf(ctx, userId, rows);
    if (hold.on && !hold.noted) await noteHold(ctx, userId, rows, Date.now());
    return { added };
  },
});

/**
 * The caller's synced folders, with their live size. level_at is there after a
 * hold was switched off, and names that switch: a machine compares its files
 * with the index once for each (catchUp).
 */
export const folders = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<Array<{ path: string; declared_by: string | null; bytes: number; files: number; updated_at: number; level_at?: number }>> => {
    const userId = await requireMover(ctx, args.api_token);
    const rows = await foldersOf(ctx, userId);
    return rows.map((r: any) => ({ path: r.path, declared_by: r.declared_by ?? null, bytes: r.bytes, files: r.files, updated_at: r.updated_at, ...(r.hold_off_at !== undefined ? { level_at: r.hold_off_at } : {}) }));
  },
});

/**
 * The caller's changes after `since`, oldest first, at most `n`. A machine's
 * position moves only with the rows it gets, so what a hold keeps back is left
 * out before the page is cut, never filtered from a page: an empty page that
 * says there is more would make it ask forever.
 */
async function changesAfter(ctx: { db: any }, userId: Id<"users">, since: number, n: number, level: number | undefined): Promise<any[]> {
  const hold = await holdOf(ctx, userId, await foldersOf(ctx, userId));
  const standing = standingOf(hold, level);
  // New rows only (isNewRow), in order of seq. The index leaves out the deleted ones, and the database reads past the ones
  // older code edited and still fills the page.
  if (standing === "held" || standing === "late") {
    return await ctx.db.query("data_files").withIndex("by_user_live_new_seq", (q: any) => q.eq("user_id", userId).eq("deleted", false).gt("new_seq", since))
      .filter((q: any) => q.eq(q.field("new_seq"), q.field("seq"))).take(n);
  }
  // What is from before the switch, a level machine has compared already.
  const from = Math.max(since, hold.on ? 0 : hold.off?.seq ?? 0);
  return await ctx.db.query("data_files").withIndex("by_user_seq", (q: any) => q.eq("user_id", userId).gt("seq", from)).take(n);
}

type Row = { folder: string; rel: string; sha256: string; size: number; mtime: number; deleted: boolean; seq: number; device_id: string | null; url: string | null };
const rowOf = async (ctx: any, r: any): Promise<Row> => ({
  folder: r.folder, rel: r.rel, sha256: r.sha256, size: r.size, mtime: r.mtime, deleted: r.deleted, seq: r.seq, device_id: r.device_id ?? null,
  url: r.deleted ? null : await storageUrl(ctx, r.storage_id),
});

/** What this machine should take in after `since`, oldest first, with a download URL for each live file: every change, less what a hold keeps back. */
export const changes = query({
  args: { api_token: v.optional(v.string()), since: v.number(), limit: v.optional(v.number()), level: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ rows: Row[]; more: boolean }> => {
    const userId = await requireMover(ctx, args.api_token);
    const limit = Math.min(Math.max(args.limit ?? DATA_SYNC_PAGE, 1), DATA_SYNC_PAGE);
    const page = await changesAfter(ctx, userId, args.since, limit + 1, args.level);
    const rows = [];
    for (const r of page.slice(0, limit)) rows.push(await rowOf(ctx, r));
    return { rows, more: page.length > limit };
  },
});

/**
 * Every row of the caller, page by page, for a machine that compares its files
 * with the index after a hold was switched off. This sends the versions it
 * moved past again. before_off marks a row from before the switch: a deletion
 * among them is carried out nowhere. open_here is what this machine itself has
 * open on the held list for the path. head is where the index stands: a machine
 * that began at the first page's head and saw every page is level. Null while
 * there is nothing to compare for, a hold that is on included.
 */
export const catchUp = query({
  args: { api_token: v.optional(v.string()), device_id: v.optional(v.string()), cursor: v.optional(v.union(v.string(), v.null())), limit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ level_at: number; head: number; cursor: string | null; rows: Array<Row & { before_off: boolean; open_here: "deleted" | "changed" | null }> } | null> => {
    const userId = await requireMover(ctx, args.api_token);
    const hold = await holdOf(ctx, userId, await foldersOf(ctx, userId));
    if (hold.on || !hold.off) return null;
    const { off } = hold;
    const page = await ctx.db.query("data_files").withIndex("by_user_folder_rel", (q: any) => q.eq("user_id", userId))
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(Math.max(args.limit ?? DATA_SYNC_PAGE, 1), DATA_SYNC_PAGE) });
    const rows = [];
    for (const r of page.page as any[]) rows.push({ ...await rowOf(ctx, r), before_off: r.seq <= off.seq, open_here: await openHere(ctx, r, args.device_id) });
    return { level_at: off.at, head: await lastSeqOf(ctx, userId), cursor: page.isDone ? null : page.continueCursor, rows };
  },
});

/**
 * The newest change and the machine that wrote it. Every machine's daemon
 * subscribes to this, so a commit on one starts a pass on the others within
 * seconds. It reads one row, and moves no file. A machine kept for its records
 * hears nothing, as an answer rather than an error: it would only ask again.
 */
export const head = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ seq: number; device_id: string | null } | null> => {
    const { userId, boundDeviceId } = await requireCaller(ctx, args.api_token);
    try { await refuseRecordsMachine(ctx, userId, boundDeviceId); } catch { return null; }
    const row = await ctx.db.query("data_files").withIndex("by_user_seq", (q: any) => q.eq("user_id", userId)).order("desc").first();
    return row ? { seq: row.seq, device_id: row.device_id ?? null } : null;
  },
});

/** Which of these contents are already stored for the caller, so a machine uploads only bytes nobody has sent. */
export const knownContents = query({
  args: { api_token: v.optional(v.string()), shas: v.array(v.string()) },
  handler: async (ctx, args): Promise<string[]> => {
    const userId = await requireMover(ctx, args.api_token);
    const known: string[] = [];
    for (const sha of [...new Set(args.shas)].slice(0, DATA_SYNC_PAGE)) {
      if (await storedContent(ctx, userId, sha)) known.push(sha);
    }
    return known;
  },
});

export const uploadUrl = mutation({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<string> => {
    await requireMover(ctx, args.api_token);
    return await ctx.storage.generateUploadUrl();
  },
});

/**
 * Writes this machine's changes. A live file names the bytes it uploaded
 * (`storage_id`), whose size and sha the storage itself must confirm, or
 * content the caller already stored (by sha). Bytes no row points to any more
 * leave storage. Returns the seq each change was written at.
 *
 * While a hold is on, only a file whose path the index has never seen is
 * written. Any other difference goes on the held list and leaves the row as it
 * is, and a change that got that far gets the row's own seq back. After the hold
 * the same goes for a machine that has not compared its files with the index
 * since (standingOf). One that has sends level, and is told what became of each
 * change: written or already so ("ok"), on the held list, or behind (verdictOf).
 */
export const commit = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.optional(v.string()),
    // The switch this machine has compared its files for, and the last seq it has read.
    level: v.optional(v.number()),
    seen: v.optional(v.number()),
    changes: v.array(v.object({
      folder: v.string(),
      rel: v.string(),
      sha256: v.string(),
      size: v.number(),
      mtime: v.number(),
      deleted: v.boolean(),
      storage_id: v.optional(v.id("_storage")),
      // The content of the shared version this change was made from; absent when it was made from none.
      base: v.optional(v.string()),
    })),
  },
  handler: async (ctx, args): Promise<{ seqs: number[]; outcomes?: Array<"ok" | "held" | "behind"> }> => {
    const userId = await requireMover(ctx, args.api_token);
    if (args.changes.length > DATA_SYNC_PAGE) throw new Error(`at most ${DATA_SYNC_PAGE} changes per commit`);
    const folderRows = new Map<string, any>();
    const folderOf = async (path: string) => {
      if (!folderRows.has(path)) folderRows.set(path, await ctx.db.query("data_folders").withIndex("by_user_path", (q: any) => q.eq("user_id", userId).eq("path", path)).first());
      const row = folderRows.get(path);
      if (!row) throw new Error(`${path} is not a synced folder; a repo declares it in .codecast/workspace.toml [host] data`);
      return row;
    };
    let seq = await lastSeqOf(ctx, userId);
    const allFolders = await foldersOf(ctx, userId);
    let userBytes = allFolders.reduce((n: number, f: any) => n + f.bytes, 0);
    const orphaned = new Map<Id<"_storage">, string>();
    const seqs: number[] = [];
    const outcomes: Array<"ok" | "held" | "behind"> = [];
    const heldFolders = new Set<any>();
    const count = (folder: any, held: Awaited<ReturnType<typeof holdVersion>>) => {
      folder.held_entries = (folder.held_entries ?? 0) + held.entries;
      folder.held_bytes = (folder.held_bytes ?? 0) + held.bytes;
      if (held.dropped) orphaned.set(held.dropped.storage_id, held.dropped.sha256);
      heldFolders.add(folder);
    };
    // For a person without a hold and without an explicit off this reads all their device rows, on every commit, and a
    // heartbeat that writes one of them meanwhile can make the commit run again.
    const hold = await holdOf(ctx, userId, allFolders);
    if (hold.on && !hold.noted) await noteHold(ctx, userId, allFolders, Date.now());
    const standing = standingOf(hold, args.level);
    const offSeq = hold.on ? undefined : hold.off?.seq;
    for (const c of args.changes) {
      const folder = await folderOf(c.folder);
      const problem = dataRelProblem(c.rel);
      if (problem) throw new Error(`${c.folder}/${c.rel}: ${problem}`);
      if (!/^[0-9a-f]{64}$/.test(c.sha256)) throw new Error(`${c.rel}: sha256 must be 64 hex digits`);
      if (c.size > DATA_SYNC_MAX_FILE_BYTES) throw new Error(`${c.rel} is ${c.size} bytes, over the ${DATA_SYNC_MAX_FILE_BYTES} byte limit for a synced file`);
      const prev = await fileAt(ctx, userId, c.folder, c.rel);
      let storageId: Id<"_storage"> | undefined;
      if (!c.deleted) {
        if (c.storage_id) {
          const blob = await ctx.db.system.get(c.storage_id);
          if (!blob || blob.size !== c.size || hexOf(blob.sha256) !== c.sha256) throw new Error(`${c.rel}: the uploaded bytes do not match its size and sha256`);
          storageId = c.storage_id;
        } else {
          storageId = await storedContent(ctx, userId, c.sha256);
          if (!storageId) throw new Error(`${c.rel}: no stored content has sha256 ${c.sha256.slice(0, 12)}; upload it first`);
        }
      }
      const now = Date.now();
      const same = prev ? prev.deleted === c.deleted && (c.deleted || prev.sha256 === c.sha256) : c.deleted;
      let onHold = prev?.on_hold ? await settleHeld(ctx, userId, c.folder, c.rel, c.deleted ? null : { deviceId: args.device_id }, now) : false;
      const verdict = verdictOf(standing, prev, same, c, args.seen ?? 0);
      outcomes.push(verdict === "hold" ? "held" : verdict === "behind" ? "behind" : "ok");
      if (verdict !== "write") {
        // Bytes a level machine uploaded for a change that is not kept.
        if (standing === "level" && c.storage_id && verdict !== "hold") orphaned.set(c.storage_id, c.sha256);
        if (verdict === "hold") {
          count(folder, await holdVersion(ctx, userId, c.folder, c.rel, args.device_id, c.deleted ? "deleted" : "changed", { sha256: c.sha256, size: c.size, mtime: c.mtime, storage_id: storageId }, now));
          onHold = true;
        }
        if (prev && !!prev.on_hold !== onHold) await ctx.db.patch(prev._id, { on_hold: onHold || undefined });
        seqs.push(prev?.seq ?? seq);
        continue;
      }
      // A version from before the switch (keepReplaced). A new file always reaches every machine first.
      if (prev && !same && !prev.deleted && !isNewRow(prev) && offSeq !== undefined && prev.seq <= offSeq) count(folder, await keepReplaced(ctx, prev, now));
      const delta = (c.deleted ? 0 : c.size) - (prev && !prev.deleted ? prev.size : 0);
      if (delta > 0 && userBytes + delta > DATA_SYNC_MAX_USER_BYTES) throw new Error(`synced data is over the ${Math.round(DATA_SYNC_MAX_USER_BYTES / 2 ** 30)} GiB limit`);
      userBytes += delta;
      seq = Math.max(seq + 1, now);
      // New stays new through a second hold, until its content changes or it is deleted.
      const isNew = !c.deleted && (prev ? same && isNewRow(prev) : hold.on || offSeq !== undefined);
      const row = {
        sha256: c.sha256, size: c.size, mtime: c.mtime, deleted: c.deleted, storage_id: storageId, device_id: args.device_id, seq,
        new_seq: isNew ? seq : undefined, on_hold: onHold || undefined,
      };
      if (prev) {
        if (prev.storage_id && prev.storage_id !== storageId) orphaned.set(prev.storage_id, prev.sha256);
        await ctx.db.patch(prev._id, row);
      } else {
        await ctx.db.insert("data_files", { user_id: userId, folder: c.folder, rel: c.rel, ...row });
      }
      folder.bytes += delta;
      folder.files += (c.deleted ? 0 : 1) - (prev && !prev.deleted ? 1 : 0);
      seqs.push(seq);
    }
    for (const f of folderRows.values()) if (f) {
      await ctx.db.patch(f._id, { bytes: f.bytes, files: f.files, updated_at: Date.now(), ...(heldFolders.has(f) ? { held_entries: f.held_entries, held_bytes: f.held_bytes } : {}) });
    }
    // Bytes neither a file nor a held version points to any more: a tombstone keeps its sha but not its storage.
    for (const [id, sha] of orphaned) if (!(await bytesInUse(ctx, userId, id, sha))) await ctx.storage.delete(id);
    return { seqs, ...(args.level === undefined ? {} : { outcomes }) };
  },
});

/**
 * Switches the hold by hand. Off wins over a machine reserved for records:
 * nothing turns the hold on again but this, though such a machine's own token
 * stays refused as long as its reservation stands. Neither way carries out
 * anything on the list, and asking for the state it already has changes nothing.
 *
 * Switching it off passes nothing on by itself, and no machine has to do
 * anything before. Each one goes on as if the hold were on until it has
 * compared its files with the index (standingOf), which a current cast does on
 * its next pass and an older one never does. The order:
 * 1. Somebody reads the list (`cast datasync held --all`).
 * 2. The reservation is removed from each machine whose folders are present
 *    and readable: until then its own token stays refused.
 * 3. The hold is switched off, with a reason.
 * 4. Each machine compares by itself. `cast datasync now` on it says so, and a
 *    second run right after shows 0 out.
 */
export const setHold = mutation({
  args: { api_token: v.optional(v.string()), on: v.boolean(), reason: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ on: boolean; changed: boolean }> => {
    const { userId, signedIn, boundDeviceId } = await requireCaller(ctx, args.api_token);
    const reason = args.reason?.replace(/\s+/g, " ").trim().slice(0, HOLD_REASON_MAX) || undefined;
    if (!signedIn && !reason) throw new ConvexError("Say why the hold is switched: a token needs a reason");
    const rows = await foldersOf(ctx, userId);
    if (!rows.length) throw new ConvexError("There is no shared folder to hold: no repo of yours has declared one");
    const now = Date.now();
    // Already so. An off for a hold that is not on would put hold_off_seq over changes that are still on their way, and
    // over every file of a person who never had one. A hold that comes from a reserved machine alone is on.
    if (args.on ? rows.every((r: any) => r.hold_since !== undefined) : !(await holdOf(ctx, userId, rows)).on) return { on: args.on, changed: false };
    const device = boundDeviceId ?? "unknown";
    const offSeq = args.on ? undefined : await lastSeqOf(ctx, userId);
    // Before the rows change: they carry the switch from before there was a history.
    await noteSwitch(ctx, userId, rows, { on: args.on, at: now, how: "hand", device, reason, seq: offSeq });
    for (const r of rows) {
      await ctx.db.patch(r._id, {
        hold_since: args.on ? r.hold_since ?? now : undefined, hold_on_by: args.on ? userId : undefined,
        hold_off_at: args.on ? undefined : now, hold_off_by: args.on ? undefined : userId, hold_off_seq: offSeq,
        hold_device: device, hold_reason: reason,
      });
    }
    console.log(`data_sync_hold ${args.on ? "on" : "off"} by=${userId} device=${device} at=${new Date(now).toISOString()} reason=${JSON.stringify(reason ?? "")}`);
    return { on: args.on, changed: true };
  },
});

/** Whether the caller's folders are on hold, and every switch of it, newest first. */
export const holdState = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ on: boolean; switches: Array<{ on: boolean; at: number; how: "hand" | "reservation"; device: string | null; reason: string | null }> }> => {
    const { userId } = await requireCaller(ctx, args.api_token);
    const { on } = await holdOf(ctx, userId, await foldersOf(ctx, userId));
    const log = await ctx.db.query("data_sync_switches").withIndex("by_user_at", (q: any) => q.eq("user_id", userId)).order("desc").take(DATA_SYNC_PAGE);
    return { on, switches: log.map((s: any) => ({ on: s.on, at: s.at, how: s.how, device: s.device ?? null, reason: s.reason ?? null })) };
  },
});

/** How many versions the held list keeps and their bytes, open, lapsed and replaced together: all of them keep their bytes. */
export const heldTotals = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ entries: number; bytes: number }> => {
    const { userId } = await requireCaller(ctx, args.api_token);
    const rows = await foldersOf(ctx, userId);
    return { entries: rows.reduce((n, f) => n + (f.held_entries ?? 0), 0), bytes: rows.reduce((n, f) => n + (f.held_bytes ?? 0), 0) };
  },
});

/**
 * The held list, newest first. "replaced" is a version the server had and a
 * commit took the place of: it is kept, not waiting to be passed on.
 * several_devices marks an entry whose path has entries from more than one machine.
 * shared is the file as the machines share it now, for a look at both; null when the index has no row for it.
 */
export const heldChanges = query({
  args: { api_token: v.optional(v.string()), cursor: v.optional(v.union(v.string(), v.null())), limit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{
    rows: Array<{
      id: Id<"data_sync_held">; folder: string; rel: string; device_id: string | null; device_label: string | null; at: number; mtime: number; kind: "deleted" | "changed" | "replaced";
      size: number; sha256: string; lapsed_at: number | null; several_devices: boolean; shared: { sha256: string; size: number; mtime: number; deleted: boolean } | null;
    }>;
    cursor: string | null;
  }> => {
    const userId = await requireMover(ctx, args.api_token);
    const page = await ctx.db.query("data_sync_held").withIndex("by_user_at", (q: any) => q.eq("user_id", userId)).order("desc")
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(Math.max(args.limit ?? DATA_SYNC_PAGE, 1), DATA_SYNC_PAGE) });
    const labels = new Map<string, string | null>();
    const rows = [];
    for (const h of page.page as any[]) {
      if (h.device_id && !labels.has(h.device_id)) labels.set(h.device_id, (await ownDevice(ctx, userId, h.device_id))?.label ?? null);
      // The path's entries in order of machine: more than one machine when the two ends differ.
      const ofPath = () => ctx.db.query("data_sync_held").withIndex("by_user_path_device", (q: any) => q.eq("user_id", userId).eq("folder", h.folder).eq("rel", h.rel));
      const [first, last] = [await ofPath().first(), await ofPath().order("desc").first()];
      const file = await fileAt(ctx, userId, h.folder, h.rel);
      rows.push({
        id: h._id, folder: h.folder, rel: h.rel, device_id: h.device_id ?? null, device_label: h.device_id ? labels.get(h.device_id) ?? null : null, at: h.at, mtime: h.mtime,
        kind: h.kind, size: h.size, sha256: h.sha256, lapsed_at: h.lapsed_at ?? null, several_devices: first?.device_id !== last?.device_id,
        shared: file ? { sha256: file.sha256, size: file.size, mtime: file.mtime, deleted: file.deleted } : null,
      });
    }
    return { rows, cursor: page.isDone ? null : page.continueCursor };
  },
});

/**
 * Where to download the file an entry of the held list names. A deletion names
 * the content that was deleted, found by its sha. url is null when nobody's
 * bytes with that sha are stored any more.
 */
export const heldFile = query({
  args: { api_token: v.optional(v.string()), id: v.id("data_sync_held") },
  handler: async (ctx, args): Promise<{ folder: string; rel: string; sha256: string; mtime: number; url: string | null }> => {
    const userId = await requireMover(ctx, args.api_token);
    const h: any = await ctx.db.get(args.id);
    if (!h || h.user_id !== userId) throw new ConvexError("There is no such entry on your held list");
    return { folder: h.folder, rel: h.rel, sha256: h.sha256, mtime: h.mtime, url: await storageUrl(ctx, h.storage_id ?? await storedContent(ctx, userId, h.sha256)) };
  },
});
