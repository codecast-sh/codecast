// What a Kaneo connection's project, columns and members looked like a moment
// ago. A webhook delivery and a push each need them and they change rarely, so
// a burst of either reads them once instead of once each, which is what a key's
// 100 requests a minute needs (docs/architecture/issue-sync.md S13).
//
// Held in the isolate and kept for a minute: a miss only costs the read it was
// saving, a cold isolate starts empty, and nothing is stored. A value is for one
// connection (its address and key) and one scope, so a source never reads
// another connection's board.
import type { ProviderConn } from "./types";

const TTL_MS = 60_000;
const MAX_ENTRIES = 200;
const entries = new Map<string, { at: number; value: unknown }>();
/** When each scope was last read again because of a miss: one miss reloads at most once a TTL. */
const reloadedAt = new Map<string, number>();

/** Forget everything held (a test starts every world cold). */
export const clearKaneoCache = () => { entries.clear(); reloadedAt.clear(); };

const keyOf = (conn: ProviderConn, scope: string) => `${conn.endpoint?.base_url ?? ""}\u0000${conn.token}\u0000${scope}`;

/**
 * What a read that found the answer missing something it knows of does before it
 * maps: drop what was held for the scope and ask Kaneo again, so a column or a
 * member made in the last minute is never mapped by guesswork and recorded.
 */
export async function reloaded<T>(conn: ProviderConn, scope: string, load: () => Promise<T>): Promise<T> {
  const key = keyOf(conn, scope);
  entries.delete(key);
  if (reloadedAt.size >= MAX_ENTRIES) reloadedAt.clear();
  reloadedAt.set(key, Date.now());
  return await remembered(conn, scope, load);
}

/**
 * What is held for the scope, read again when `missing` says it lacks what the
 * caller needs. A scope is read again for a miss once a TTL at most: a person
 * with no Kaneo account, a member with no email or a key that may not list
 * members misses every time, and a read each time would cost a request each
 * time. A value loaded by this very call is as fresh as a reload would be.
 */
export async function rememberedUnless<T>(conn: ProviderConn, scope: string, load: () => Promise<T>, missing: (value: T) => boolean): Promise<T> {
  let loaded = false;
  const value = await remembered(conn, scope, async () => { loaded = true; return await load(); });
  if (loaded || !missing(value)) return value;
  const at = reloadedAt.get(keyOf(conn, scope));
  if (at !== undefined && Date.now() >= at && Date.now() - at < TTL_MS) return value;
  return await reloaded(conn, scope, load);
}

export async function remembered<T>(conn: ProviderConn, scope: string, load: () => Promise<T>, now: number = Date.now()): Promise<T> {
  const key = keyOf(conn, scope);
  const hit = entries.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.value as T;
  const value = await load();
  if (entries.size >= MAX_ENTRIES) entries.clear();
  entries.set(key, { at: now, value });
  return value;
}
