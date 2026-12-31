// The one place a storage id becomes an address or bytes. An address opens for
// anyone who holds it and never expires, so which files may have one is decided
// here, for every reader at once: a closed picture (closedPictures.ts) never
// does, whoever asks and whatever row names it. storageUrl.guard.test.ts fails
// on a getUrl or a storage.get anywhere else.
import { internal } from "../_generated/api";

export type StorageUrlCtx = { storage?: { getUrl: (id: any) => Promise<string | null> } };
type StorageBlobCtx = { storage: { get: (id: any) => Promise<Blob | null> } };

// A query or mutation reads the row itself; an action has no database and asks
// through a query. A context with neither cannot tell, so the file stays shut.
async function mayLeave(ctx: any, storageId: string): Promise<boolean> {
  if (ctx.db) return !(await closedPictureOf(ctx, storageId));
  if (ctx.runQuery) return (await ctx.runQuery(internal.closedPictures.isClosed, { storage_id: storageId })) === false;
  return false;
}

export const closedPictureOf = (ctx: { db: any }, storageId: string) =>
  ctx.db.query("closed_pictures").withIndex("by_storage_id", (q: any) => q.eq("storage_id", storageId)).first();

/** A stored file's address, or null when there is no id, no storage in this context, no such file, or the file is a closed picture. */
export async function storageUrl(ctx: StorageUrlCtx, storageId: string | null | undefined): Promise<string | null> {
  if (!storageId || !ctx.storage?.getUrl || !(await mayLeave(ctx, storageId))) return null;
  return await ctx.storage.getUrl(storageId);
}

/** A stored file's bytes, under the same rule. For any id a client could have sent. */
export async function storageBlob(ctx: StorageBlobCtx, storageId: string | null | undefined): Promise<Blob | null> {
  if (!storageId || !(await mayLeave(ctx, storageId))) return null;
  return await ctx.storage.get(storageId);
}

/** The last part of a closed picture's storage address, for sealing into a pass (closedPictures.pass) and for nothing else: with it the address opens for anyone, for good. */
export async function closedPictureFile(ctx: Required<StorageUrlCtx>, storageId: string): Promise<string | null> {
  return (await ctx.storage.getUrl(storageId))?.match(/\/api\/storage\/([\w=+-]+)$/)?.[1] ?? null;
}

// For a file this server stored itself, named by a row only the server writes
// or by the store() call just above: no closed picture can stand behind such an
// id, so the check is spared. The guard test lists who may use these and why.

/** The address of a file this server stored itself. */
export async function ownFileUrl(ctx: Required<StorageUrlCtx>, storageId: string): Promise<string | null> {
  return await ctx.storage.getUrl(storageId);
}

/** The bytes of a file this server stored itself. */
export async function ownFileBlob(ctx: StorageBlobCtx, storageId: string): Promise<Blob | null> {
  return await ctx.storage.get(storageId);
}
