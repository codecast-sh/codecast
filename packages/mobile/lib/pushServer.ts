// Which server a push came from, and what a tap on it does, with no React
// Native in it so bun can test it. The server stamps every push with its own
// identity (convex lib/expoPushMessage serverStamp, `data.server`), which is
// not the address the person typed (a proxy, an alias, an internal origin). So
// the phone matches it on the stamp each list entry stored from the server's
// own info answer (lib/serverList), and only falls back to the typed host for
// an entry that never reported one. A tap on a push from another known server
// switches to it (restart, nothing signed out) and opens the screen there. A
// push with no stamp (an older server) opens on the current server while no
// other server holds a session, and nothing otherwise: whose ids it carries
// cannot be told then.
// A stamped push no known server owns opens nothing: it names a server this
// phone cannot answer for, and its ids mean nothing on this one.

import { type ServerList, stampOf } from './serverList';
import { hostOf, sameServer } from './serverUrl';

export type KnownServer = {
  url: string;
  webOrigin: string | null;
  isDefault: boolean;
  stamp: string | null;
  /** A stamp it reported that another server held first (lib/serverList stampRefusal). */
  refusedStamp?: string | null;
};

export type PushServerTarget =
  | { kind: 'here' }
  | { kind: 'switch'; url: string; webOrigin: string | null; isDefault: boolean }
  | { kind: 'unknown'; host: string }
  /** More than one known server goes by this stamp: whose ids they are cannot be told. */
  | { kind: 'ambiguous'; host: string }
  /** No stamp (an older server) while another server holds a session: whose it is cannot be told. */
  | { kind: 'unstamped' };

/** Every server the phone knows, the build's own first, with the stamp each reported. */
export function knownServers(list: ServerList, defaultUrl: string): KnownServer[] {
  return [
    { url: defaultUrl, webOrigin: null, isDefault: true, stamp: list.defaultStamp ?? null, refusedStamp: list.defaultRefusedStamp ?? null },
    ...list.servers.map((s) => ({ url: s.url, webOrigin: s.webOrigin, isDefault: false, stamp: s.stamp ?? null, refusedStamp: s.refusedStamp ?? null })),
  ];
}

/** The stamp a push from `server` is matched on: the one it reported, else its
 *  typed host. A typed host is only a guess, so it never claims what the build's
 *  own server or another entry goes by (a server cannot take codecast.sh's, or
 *  another's, pushes by being typed as its host), and an entry with no claim is
 *  matched by nothing. */
function claimOf(server: KnownServer, known: readonly KnownServer[]): string | null {
  if (server.stamp) return server.stamp;
  const host = hostOf(server.url);
  if (server.isDefault) return host;
  const own = known.find((s) => s.isDefault);
  if (own && (host === hostOf(own.url) || host === own.stamp)) return null;
  return known.some((s) => s !== server && s.stamp === host) ? null : host;
}

/** `otherSignedIn`: whether a server other than the active one holds a session
 *  (lib/serverSessions otherSignedInServers). Only then does a push with no
 *  stamp stop being the active server's. */
export function pushServerTarget(stamp: unknown, known: readonly KnownServer[], activeUrl: string, otherSignedIn = false): PushServerTarget {
  if (typeof stamp !== 'string' || !stamp.trim()) return otherSignedIn ? { kind: 'unstamped' } : { kind: 'here' };
  const host = stamp.trim().toLowerCase();
  // A server was refused this stamp because another went by it first: both
  // report it, so whose ids the push carries cannot be told.
  if (known.some((s) => s.refusedStamp === host)) return { kind: 'ambiguous', host };
  const matches = known.filter((s) => claimOf(s, known) === host);
  if (matches.length === 0) return { kind: 'unknown', host };
  // Two servers answering to one stamp (two self-hosted origins both reporting
  // 127.0.0.1:3210): whichever is active must not take the other's ids.
  if (matches.length > 1) return { kind: 'ambiguous', host };
  const match = matches[0];
  if (sameServer(match.url, activeUrl)) return { kind: 'here' };
  return { kind: 'switch', url: match.url, webOrigin: match.webOrigin, isDefault: match.isDefault };
}

/** Whether a server whose stamp could decide a push has not reported one yet:
 *  any added server, and the build's own when the app is on it. A push no
 *  server matches may still be such a server's own, so the app asks them once. */
export function stampsUnreported(known: readonly KnownServer[], activeUrl: string): boolean {
  return known.some((s) => !s.stamp && (!s.isDefault || sameServer(s.url, activeUrl)));
}

/** Whether a push (or call) stamp is the current server's: true for no stamp. */
export function stampIsHere(stamp: unknown, list: ServerList, defaultUrl: string, activeUrl: string): boolean {
  return pushServerTarget(stamp, knownServers(list, defaultUrl), activeUrl).kind === 'here';
}

/** The stamp of the server the app is on, for a pending tap to be matched on. */
export function activeStamp(list: ServerList, defaultUrl: string, activeUrl: string): string {
  return stampOf(list, sameServer(activeUrl, defaultUrl) ? null : activeUrl, defaultUrl);
}

/** What the app keeps across the restart a switch makes: the tap to finish. */
export type PendingTap = {
  /** The notification's identifier: the same response can be delivered again after the restart. */
  id: string;
  /** The server stamp the push named. */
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

/** Whether a pending tap belongs to the server the app is on now (`activeStamp`). */
export function tapIsForServer(tap: PendingTap, active: string): boolean {
  return active.toLowerCase() === tap.server.toLowerCase();
}
