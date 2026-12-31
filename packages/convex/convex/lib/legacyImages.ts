// The public URL ends in the legacy UUID, not the _storage document ID.
// Convex backend 8ccdd1097d, crates/model/src/file_storage/mod.rs:
// FileStorageId::LegacyStorageId uses FILE_STORAGE_ID_INDEX.
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function requestedUuids(values: string[]) {
  if (values.length > 100) throw new Error("At most 100 storage UUIDs per run");
  if (!values.every(value => uuid.test(value))) throw new Error("Expected lowercase storage UUIDs");
  return new Set(values);
}

export function pageUuids(html: string, origin: string): string[] {
  const ids = new Set<string>();
  const prefix = origin + "/api/storage/";
  for (const match of html.matchAll(/(?:^|[\s"'(=<>])(https?:\/\/[^\s"'<>()]+)/g)) {
    const url = match[1];
    if (!url.startsWith(prefix)) continue;
    const id = url.slice(prefix.length);
    if (uuid.test(id)) ids.add(id);
  }
  return [...ids];
}

export interface LegacyStorage {
  getUrl(id: string): Promise<string | null>;
  getMetadata(id: string): Promise<{ contentType: string | null; storageId: string } | null>;
  delete(id: string): Promise<void>;
}

export type CleanupCounts = {
  matched: number; unmatched: number; notOnPage: number; notImage: number;
  alreadyGone: number; hasOwner: number; lookupFailed: number; otherImages: number;
  deleted: number; stillResolve: number | null; refused: boolean;
};

export async function cleanupImages(
  storage: LegacyStorage, hasOwner: (id: string) => Promise<boolean>,
  origin: string, page: string[], requested: string[], dryRun: boolean,
): Promise<CleanupCounts> {
  const wanted = requestedUuids(requested);
  const listed = new Set(page);
  const counts: CleanupCounts = {
    matched: 0, unmatched: 0, notOnPage: 0, notImage: 0, alreadyGone: 0, hasOwner: 0,
    lookupFailed: 0, otherImages: 0, deleted: 0, stillResolve: null, refused: false,
  };
  for (const id of wanted) if (!listed.has(id)) counts.notOnPage++;
  const eligible: string[] = [];
  for (const id of listed) {
    if (!uuid.test(id)) throw new Error("Invalid page reference");
    const selected = wanted.has(id);
    try {
      const metadata = await storage.getMetadata(id);
      const url = await storage.getUrl(id);
      if (!metadata && !url) {
        if (selected) counts.alreadyGone++;
      } else if (!metadata || metadata.storageId !== id || url !== origin + "/api/storage/" + id) {
        counts.lookupFailed++;
      } else if (!metadata.contentType?.toLowerCase().startsWith("image/")) {
        if (selected) counts.notImage++;
      } else if (!selected) counts.otherImages++;
      else if (await hasOwner(id)) counts.hasOwner++;
      else eligible.push(id);
    } catch {
      counts.lookupFailed++;
    }
  }
  counts.matched = eligible.length;
  counts.unmatched = wanted.size - eligible.length;
  if (dryRun) return counts;
  if (counts.lookupFailed) return { ...counts, refused: true };

  // Throw on any write or verification error so the whole mutation rolls back.
  try {
    for (const id of eligible) await storage.delete(id);
    counts.stillResolve = 0;
    for (const id of eligible) if (await storage.getUrl(id)) counts.stillResolve++;
    counts.deleted = eligible.length - counts.stillResolve;
  } catch {
    throw new Error("Image deletion or verification failed. No changes were saved.");
  }
  return counts;
}
