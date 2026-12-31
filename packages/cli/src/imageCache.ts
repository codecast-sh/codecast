// Persistent upload cache for shared images (~/.codecast/image-cache.json).
//
// The same screenshot gets shared more than once — a `cast image` retried by an
// agent, a watch loop, or the daemon's link-rescue pass re-syncing a message.
// Without a durable cache each pass mints a new storage object and a new URL,
// so message text flips between URLs across daemon restarts and storage fills
// with duplicates. Keyed two ways:
//   - by content hash (sha256 of the bytes) — the authoritative dedup;
//   - by absolute path — a fallback for the daemon's rescue pass when the file
//     has since been deleted (temp screenshots are short-lived) and the bytes
//     can no longer be read. Last-known URL for that exact path wins.
//
// Respected by both the CLI command (imageCommand.ts) and the daemon
// (syncService link rescue), so this module must stay importable by daemon.ts
// (no index.ts imports — it runs program.parse() on import).

import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "./config/configDir.js";

export interface CachedUpload {
  storageId: string;
  url: string;
  at: number;
}

interface ImageCacheFile {
  byHash: Record<string, CachedUpload>;
  byPath: Record<string, CachedUpload>;
}

const MAX_ENTRIES = 500;

function cacheFilePath(): string {
  const dir = defaultConfigDir();
  return path.join(dir, "image-cache.json");
}

function readCache(): ImageCacheFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFilePath(), "utf-8"));
    return {
      byHash: parsed.byHash ?? {},
      byPath: parsed.byPath ?? {},
    };
  } catch {
    return { byHash: {}, byPath: {} };
  }
}

/** Drop oldest entries beyond the cap so the file can't grow unbounded. */
function prune(map: Record<string, CachedUpload>): Record<string, CachedUpload> {
  const entries = Object.entries(map);
  if (entries.length <= MAX_ENTRIES) return map;
  entries.sort((a, b) => b[1].at - a[1].at);
  return Object.fromEntries(entries.slice(0, MAX_ENTRIES));
}

export function lookupByHash(hash: string): CachedUpload | null {
  return readCache().byHash[hash] ?? null;
}

export function lookupByPath(absPath: string): CachedUpload | null {
  return readCache().byPath[absPath] ?? null;
}

export function storeUpload(opts: { hash: string; absPath?: string; storageId: string; url: string }): void {
  const cache = readCache();
  const entry: CachedUpload = { storageId: opts.storageId, url: opts.url, at: Date.now() };
  cache.byHash[opts.hash] = entry;
  if (opts.absPath) cache.byPath[opts.absPath] = entry;
  cache.byHash = prune(cache.byHash);
  cache.byPath = prune(cache.byPath);
  writeCache(cache);
}

export function forgetUpload(storageId: string): void {
  const cache = readCache();
  for (const entries of [cache.byHash, cache.byPath]) {
    for (const [key, entry] of Object.entries(entries)) {
      if (entry.storageId === storageId) delete entries[key];
    }
  }
  writeCache(cache);
}

function writeCache(cache: ImageCacheFile): void {
  const file = cacheFilePath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cache), { mode: 0o600 });
  } catch {
    // Cache is an optimization — never fail an upload over it.
  }
}
