// Which server a push came from, and what a tap on it does, with no React
// Native in it so bun can test it. The server stamps every push with its own
// host (convex lib/expoPushMessage serverStamp, `data.server`). A phone signed
// in to several servers opens the tap on that server: if it is not the one the
// app is on, the app switches to it (restart, nothing signed out) and opens the
// screen there. A push with no stamp (an older server) or one from a server the
// phone does not know opens on the current server, as before.

import { hostOf, sameServer } from './serverUrl';

export type KnownServer = { url: string; webOrigin: string | null; isDefault: boolean };

export type PushServerTarget =
  | { kind: 'here' }
  | { kind: 'switch'; url: string; webOrigin: string | null; isDefault: boolean };

export function pushServerTarget(stamp: unknown, known: readonly KnownServer[], activeUrl: string): PushServerTarget {
  if (typeof stamp !== 'string' || !stamp.trim()) return { kind: 'here' };
  const host = stamp.trim().toLowerCase();
  const match = known.find((s) => hostOf(s.url) === host);
  if (!match || sameServer(match.url, activeUrl)) return { kind: 'here' };
  return { kind: 'switch', url: match.url, webOrigin: match.webOrigin, isDefault: match.isDefault };
}

/** What the app keeps across the restart a switch makes: the tap to finish. */
export type PendingTap = {
  /** The notification's identifier: the same response can be delivered again after the restart. */
  id: string;
  /** The server host the push named. */
  server: string;
  at: number;
  actionIdentifier: string;
  data: Record<string, unknown>;
};

/** A tap that waits this long for the restart is stale: nobody expects it to open now. */
export const PENDING_TAP_TTL_MS = 2 * 60_000;

export function parsePendingTap(raw: string | null | undefined, now: number): PendingTap | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<PendingTap>;
    if (typeof v.id !== 'string' || typeof v.server !== 'string' || typeof v.at !== 'number') return null;
    if (typeof v.actionIdentifier !== 'string' || !v.data || typeof v.data !== 'object') return null;
    if (now - v.at > PENDING_TAP_TTL_MS || v.at > now + 60_000) return null;
    return v as PendingTap;
  } catch {
    return null;
  }
}

/** Whether a pending tap belongs to the server the app is on now. */
export function tapIsForServer(tap: PendingTap, activeUrl: string): boolean {
  return hostOf(activeUrl) === tap.server.toLowerCase();
}
