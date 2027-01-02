// Writing rows of the shared data folders (dataSync.ts): one ledger per
// mutation keeps the seq, the byte counts, the held totals and the bytes nobody
// names any more in step, for a machine's commit and for a picked entry alike.
import type { Id } from "../_generated/dataModel";
import { DATA_SYNC_MAX_USER_BYTES } from "@codecast/shared/contracts/dataSync";
import { bytesInUse, type Held } from "./dataSyncHold";

export const foldersOf = (ctx: { db: any }, userId: Id<"users">): Promise<any[]> =>
  ctx.db.query("data_folders").withIndex("by_user_path", (q: any) => q.eq("user_id", userId)).collect();

export const lastSeqOf = async (ctx: { db: any }, userId: Id<"users">): Promise<number> =>
  (await ctx.db.query("data_files").withIndex("by_user_seq", (q: any) => q.eq("user_id", userId)).order("desc").first())?.seq ?? 0;

export const fileAt = (ctx: { db: any }, userId: Id<"users">, folder: string, rel: string): Promise<any> =>
  ctx.db.query("data_files").withIndex("by_user_folder_rel", (q: any) => q.eq("user_id", userId).eq("folder", folder).eq("rel", rel)).first();

export interface FileVersion { sha256: string; size: number; mtime: number; deleted: boolean; storage_id?: Id<"_storage">; device_id?: string }

export async function openLedger(ctx: { db: any; storage: any }, userId: Id<"users">, folders: any[]) {
  let seq = await lastSeqOf(ctx, userId);
  let userBytes = folders.reduce((n, f) => n + f.bytes, 0);
  const touched = new Set<any>();
  const counted = new Set<any>();
  const orphaned = new Map<Id<"_storage">, string>();
  return {
    seq: () => seq,
    folder(path: string): any {
      const row = folders.find((f) => f.path === path);
      if (!row) throw new Error(`${path} is not a synced folder; a repo declares it in .codecast/workspace.toml [host] data`);
      touched.add(row);
      return row;
    },
    /** Adds what an entry of the held list changes to the folder's totals. */
    count(folder: any, held: Held): void {
      folder.held_entries = (folder.held_entries ?? 0) + held.entries;
      folder.held_bytes = (folder.held_bytes ?? 0) + held.bytes;
      if (held.dropped) orphaned.set(held.dropped.storage_id, held.dropped.sha256);
      counted.add(folder);
    },
    /** Stored bytes that may have lost their last name. */
    orphan(id: Id<"_storage">, sha256: string): void { orphaned.set(id, sha256); },
    /** Puts a version in place of `prev` (or as a new row) at the next seq. isNew: a hold still passes it on. */
    async write(folder: any, rel: string, prev: any, next: FileVersion, o: { isNew: boolean; onHold: boolean }): Promise<number> {
      const delta = (next.deleted ? 0 : next.size) - (prev && !prev.deleted ? prev.size : 0);
      if (delta > 0 && userBytes + delta > DATA_SYNC_MAX_USER_BYTES) throw new Error(`synced data is over the ${Math.round(DATA_SYNC_MAX_USER_BYTES / 2 ** 30)} GiB limit`);
      userBytes += delta;
      seq = Math.max(seq + 1, Date.now());
      const row = {
        sha256: next.sha256, size: next.size, mtime: next.mtime, deleted: next.deleted, storage_id: next.storage_id, device_id: next.device_id, seq,
        new_seq: o.isNew ? seq : undefined, on_hold: o.onHold || undefined,
      };
      if (prev) {
        if (prev.storage_id && prev.storage_id !== next.storage_id) orphaned.set(prev.storage_id, prev.sha256);
        await ctx.db.patch(prev._id, row);
      } else {
        await ctx.db.insert("data_files", { user_id: userId, folder: folder.path, rel, ...row });
      }
      folder.bytes += delta;
      folder.files += (next.deleted ? 0 : 1) - (prev && !prev.deleted ? 1 : 0);
      return seq;
    },
    /** Writes the folder rows, and drops bytes neither a file nor a held version points to any more: a tombstone keeps its sha but not its storage. */
    async close(): Promise<void> {
      for (const f of touched) {
        await ctx.db.patch(f._id, { bytes: f.bytes, files: f.files, updated_at: Date.now(), ...(counted.has(f) ? { held_entries: f.held_entries, held_bytes: f.held_bytes } : {}) });
      }
      for (const [id, sha] of orphaned) if (!(await bytesInUse(ctx, userId, id, sha))) await ctx.storage.delete(id);
    },
  };
}
