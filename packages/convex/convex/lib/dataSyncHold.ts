// The hold on a person's shared data folders (dataSync.ts). While one of their
// machines is reserved for records, the folders pass on only new files: a
// deletion or a changed file reaches nobody and goes on a list
// (data_sync_held). A leaf: plain helpers over ctx.db, no Convex functions.
import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { isRecordsReservation } from "../deviceRouting";
import { ownDevice } from "./ownDevice";

type Ctx = { db: any };

/** A changed file's held versions are kept at most this often, per file and machine. */
export const HELD_VERSION_WINDOW_MS = 60 * 60 * 1000;
export const HOLD_REASON_MAX = 200;

/** A ConvexError because production hides a plain Error's text; string data, so the sentence reads the same wherever it is printed. */
export const RECORDS_REFUSAL = "Shared folders are paused while this machine is kept for its records";

/** Refuses a token whose own row names a machine of this person that is reserved for records, with the hold on or off. */
export async function refuseRecordsMachine(ctx: Ctx, userId: Id<"users">, boundDeviceId: string | undefined): Promise<void> {
  if (boundDeviceId && isRecordsReservation(await ownDevice(ctx, userId, boundDeviceId))) throw new ConvexError(RECORDS_REFUSAL);
}

/** on: noted says the folder rows already carry it. off: when it was switched off and the person's highest seq then, absent when there never was one. */
export type Hold = { on: true; noted: boolean } | { on: false; off?: { at: number; seq: number } };

/**
 * On when a folder row has hold_since; off when a row carries an explicit off,
 * which wins over a reserved machine; else on when the person has a machine
 * reserved for records. The machines are read only in that last case: their
 * heartbeats write those rows all the time, and a mutation that read them
 * collides with every beat.
 */
export async function holdOf(ctx: Ctx, userId: Id<"users">, folders: any[]): Promise<Hold> {
  if (folders.some((f) => f.hold_since !== undefined)) return { on: true, noted: folders.every((f) => f.hold_since !== undefined) };
  const off = folders.find((f) => f.hold_off_at !== undefined);
  if (off) return { on: false, off: { at: off.hold_off_at, seq: off.hold_off_seq ?? 0 } };
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  return devices.some(isRecordsReservation) ? { on: true, noted: false } : { on: false };
}

/**
 * How a machine stands towards the hold.
 * - "free": there never was one.
 * - "held": it is on.
 * - "late": it was switched off, and this machine has not compared its files
 *   with the index since. What it would send may be weeks old, so it goes on as
 *   if the hold were on: only its new files are passed on, and it gets only new
 *   files. A cast that does not know the comparison stays here.
 * - "level": it has. Its state file names that switch (packages/cli/src/dataSync/engine.ts),
 *   so a machine that loses the file, or gets another machine's, is late again.
 */
export type Standing = "free" | "held" | "late" | "level";
export const standingOf = (hold: Hold, level: number | undefined): Standing =>
  hold.on ? "held" : !hold.off ? "free" : level === hold.off.at ? "level" : "late";

/**
 * What becomes of one change. "hold" puts it on the list, "nothing" writes
 * nothing, and "behind" writes nothing because the machine has not read this
 * row's newest version yet: its next pass does, and settles the two there.
 *
 * A level machine names the version its change was made from (base) and the last
 * seq it read (seen). A change made from another version than the shared one, or
 * a file older than it, would take the place of something its writer never saw.
 */
export function verdictOf(standing: Standing, prev: any, same: boolean, c: { deleted: boolean; mtime: number; base?: string }, seen: number): "write" | "hold" | "nothing" | "behind" {
  if (standing === "free") return "write";
  if (same) return "nothing";
  if (!prev) return "write";
  if (standing !== "level") return "hold";
  const fromPrev = !prev.deleted && c.base === prev.sha256;
  if (prev.seq > seen && !fromPrev) return "behind";
  if (prev.deleted) return "write";
  return fromPrev && (c.deleted || c.mtime >= prev.mtime) ? "write" : "hold";
}

/** Whether a hold still passes this row on: it is new, and nothing has rewritten it since (data_files.new_seq). */
export const isNewRow = (row: any): boolean => row.new_seq !== undefined && row.new_seq === row.seq;

type Switch = { on: boolean; at: number; how: "hand" | "reservation"; device?: string; reason?: string; seq?: number };

/**
 * Adds a switch to the person's history. The first one kept is preceded by the
 * switch their folder rows carry, for a hold from before there was a history.
 */
export async function noteSwitch(ctx: Ctx, userId: Id<"users">, folders: any[], next: Switch): Promise<void> {
  const log = (s: Switch) => ctx.db.insert("data_sync_switches", { user_id: userId, ...s });
  if (!(await ctx.db.query("data_sync_switches").withIndex("by_user_at", (q: any) => q.eq("user_id", userId)).first())) {
    const f = folders.find((f) => f.hold_since !== undefined || f.hold_off_at !== undefined);
    const byHand = { how: "hand" as const, device: f?.hold_device, reason: f?.hold_reason };
    if (f?.hold_since !== undefined) await log({ on: true, at: f.hold_since, ...(f.hold_on_by ? byHand : { how: "reservation" }) });
    else if (f) await log({ on: false, at: f.hold_off_at, seq: f.hold_off_seq, ...byHand });
  }
  await log(next);
}

/** Writes a hold that is on onto every folder row, so removing the reservation or the machine does not end it. */
export async function noteHold(ctx: Ctx, userId: Id<"users">, folders: any[], now: number): Promise<void> {
  if (!folders.length) return;
  const noted = folders.find((f) => f.hold_since !== undefined)?.hold_since;
  const since = noted ?? now;
  if (noted === undefined) await noteSwitch(ctx, userId, folders, { on: true, at: now, how: "reservation" });
  for (const f of folders) if (f.hold_since === undefined) await ctx.db.patch(f._id, { hold_since: since });
}

/** The hold as a folder row carries it, for a row added beside others. */
export const holdFields = (f: any) => f ? {
  hold_since: f.hold_since, hold_on_by: f.hold_on_by, hold_off_at: f.hold_off_at, hold_off_by: f.hold_off_by,
  hold_off_seq: f.hold_off_seq, hold_device: f.hold_device, hold_reason: f.hold_reason,
} : {};

/**
 * For a row that is on_hold: whether an entry of its path is still open, which
 * a lapsed deletion and a kept server version are not. When the path came back
 * on a machine (it committed a live file there), that machine's own open
 * deletions lapse first: they stay on the list, and nobody carries them out any
 * more. Another machine's stay open, for its file never came back. Reads those
 * deletions, one open deletion and one changed version, however long the path's
 * list is.
 */
export async function settleHeld(ctx: Ctx, userId: Id<"users">, folder: string, rel: string, back: { deviceId: string | undefined } | null, now: number): Promise<boolean> {
  const open = (kind: "deleted" | "changed", own?: { deviceId: string | undefined }) => ctx.db.query("data_sync_held").withIndex("by_user_path_open", (q: any) => {
    const ofKind = q.eq("user_id", userId).eq("folder", folder).eq("rel", rel).eq("kind", kind).eq("lapsed_at", undefined);
    return own ? ofKind.eq("device_id", own.deviceId) : ofKind;
  });
  if (back) for (const h of await open("deleted", back).collect()) await ctx.db.patch(h._id, { lapsed_at: now });
  return !!(await open("deleted").first() ?? await open("changed").first());
}

const ownEntries = (ctx: Ctx, userId: Id<"users">, folder: string, rel: string, deviceId: string | undefined, kind: "deleted" | "changed") =>
  ctx.db.query("data_sync_held").withIndex("by_user_path_device", (q: any) =>
    q.eq("user_id", userId).eq("folder", folder).eq("rel", rel).eq("device_id", deviceId).eq("kind", kind));

/**
 * Whether what this machine has at a row's path waits on the list, as a deletion
 * or a change; else null. Its newest changed entry is the file it has now: once
 * somebody decided that one, an older entry that is still open keeps nothing there.
 */
export async function openHere(ctx: Ctx, row: any, deviceId: string | undefined): Promise<"deleted" | "changed" | null> {
  if (!row.on_hold) return null;
  for (const kind of ["deleted", "changed"] as const) {
    const newest = await ownEntries(ctx, row.user_id, row.folder, row.rel, deviceId, kind).order("desc").first();
    if (newest && newest.lapsed_at === undefined) return kind;
  }
  return null;
}

type Version = { sha256: string; size: number; mtime: number; storage_id?: Id<"_storage"> };
/** What one held version adds to the folder's totals, and the version whose place it took. */
export type Held = { entries: number; bytes: number; dropped?: { storage_id: Id<"_storage">; sha256: string } };

/**
 * Puts a deletion or a changed file on the list. Every deletion stays, once: a
 * commit sent again names one that is still open, and adds nothing. So
 * does the first changed version of each file and machine; after it a machine
 * keeps one version an hour, the newest: a change less than an hour after the
 * newest entry was made takes that entry's place, unless somebody decided that
 * one: it stays as it was picked. The hour runs from window_at, which never
 * moves, so a file that changes every minute still leaves one version per hour.
 */
export async function holdVersion(ctx: Ctx, userId: Id<"users">, folder: string, rel: string, deviceId: string | undefined, kind: "deleted" | "changed", version: Version, now: number): Promise<Held> {
  const own = (k: "deleted" | "changed") => ownEntries(ctx, userId, folder, rel, deviceId, k);
  if (kind === "deleted") {
    const last = await own("deleted").order("desc").first();
    if (last && last.lapsed_at === undefined && last.sha256 === version.sha256) return { entries: 0, bytes: 0 };
  } else {
    const newest = await own("changed").order("desc").first();
    if (newest && newest.lapsed_at === undefined && now - newest.window_at < HELD_VERSION_WINDOW_MS) {
      const first = await own("changed").first();
      const deletion = await own("deleted").order("desc").first();
      if (first._id !== newest._id && !(deletion && deletion._creationTime > newest._creationTime)) {
        await ctx.db.patch(newest._id, { sha256: version.sha256, size: version.size, mtime: version.mtime, storage_id: version.storage_id, at: now });
        return {
          entries: 0, bytes: version.size - newest.size,
          ...(newest.storage_id !== version.storage_id ? { dropped: { storage_id: newest.storage_id, sha256: newest.sha256 } } : {}),
        };
      }
    }
  }
  await ctx.db.insert("data_sync_held", { user_id: userId, folder, rel, device_id: deviceId, kind, ...version, at: now, window_at: now });
  return { entries: 1, bytes: kind === "deleted" ? 0 : version.size };
}

/**
 * Keeps the server's own version of a file that a commit is about to replace
 * or delete. For a version from before the hold was switched off this entry can
 * be the only copy left: the machines that have it take the new row without a
 * conflict copy.
 */
export async function keepReplaced(ctx: Ctx, row: any, now: number): Promise<Held> {
  await ctx.db.insert("data_sync_held", {
    user_id: row.user_id, folder: row.folder, rel: row.rel, device_id: row.device_id, sha256: row.sha256, size: row.size,
    mtime: row.mtime, kind: "replaced", storage_id: row.storage_id, at: now, window_at: now,
  });
  return { entries: 1, bytes: row.size };
}

// Both tables answer by content. A deletion names a content but no bytes, and
// the held list has no end of deletions, so there the index leads to the bytes.
const filesBySha = (ctx: Ctx, userId: Id<"users">, sha256: string) =>
  ctx.db.query("data_files").withIndex("by_user_sha", (q: any) => q.eq("user_id", userId).eq("sha256", sha256));

/** Where the caller's bytes with this sha are stored, for a live file or a held version; undefined when nobody sent them. */
export async function storedContent(ctx: Ctx, userId: Id<"users">, sha256: string): Promise<Id<"_storage"> | undefined> {
  const file = await filesBySha(ctx, userId, sha256).filter((q: any) => q.neq(q.field("storage_id"), undefined)).first();
  if (file) return file.storage_id;
  const held = await ctx.db.query("data_sync_held").withIndex("by_user_sha", (q: any) => q.eq("user_id", userId).eq("sha256", sha256).gt("storage_id", undefined)).first();
  return held?.storage_id;
}

/** Whether a file or a held version still names these stored bytes. Only rows with the same content can. */
export async function bytesInUse(ctx: Ctx, userId: Id<"users">, storageId: Id<"_storage">, sha256: string): Promise<boolean> {
  if (await filesBySha(ctx, userId, sha256).filter((q: any) => q.eq(q.field("storage_id"), storageId)).first()) return true;
  return !!(await ctx.db.query("data_sync_held").withIndex("by_user_sha", (q: any) => q.eq("user_id", userId).eq("sha256", sha256).eq("storage_id", storageId)).first());
}
