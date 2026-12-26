// The one place a storage id becomes an address. The address opens for anyone
// who holds it and never expires, so which files may have one is decided here,
// for every reader at once. storageUrl.guard.test.ts fails on a getUrl anywhere else.

export type StorageUrlCtx = { storage?: { getUrl: (id: any) => Promise<string | null> } };

/** A stored file's address, or null when there is no id, no storage in this context, or no such file. */
export async function storageUrl(ctx: StorageUrlCtx, storageId: string | null | undefined): Promise<string | null> {
  return storageId && ctx.storage?.getUrl ? await ctx.storage.getUrl(storageId) : null;
}
