// Whose call a CallKit ring is, with no React Native in it so bun can test it.
//
// Every server a phone is signed in to stores its VoIP token, so any of them
// rings it. The ring carries the stamp of the server that sent it
// (convex apnsVoip buildVoipRingPayload, `metadata.server`, the identity every
// push carries). The app is bound to ONE server per run, and ringLive, the
// answer and the join all go to that one: a ring from another server must end
// before any of them runs, with the reason named so the person can switch.
// (Switching for them is not possible mid-ring: the restart drops the JS that
// holds the answer, and CallKit gives an answer 30 seconds.) A ring from a
// server that predates the stamp has none, and is the current server's, as before.

import { type ServerList } from '../serverList';
import { hostOf } from '../serverUrl';
import { knownServers, pushServerTarget, stampsUnreported } from '../pushServer';

export type CallServerVerdict =
  /** The current server's call, or one that names nobody (an older server). */
  | { kind: 'here' }
  /** Another server's, or a stamp nobody here owns: never answered here. */
  | { kind: 'foreign'; host: string }
  /** Matches no server by stamp, but a server has not reported its stamp yet and may own it. */
  | { kind: 'unverified'; host: string };

export function callServerVerdict(stamp: unknown, list: ServerList, defaultUrl: string, activeUrl: string): CallServerVerdict {
  const known = knownServers(list, defaultUrl);
  const target = pushServerTarget(stamp, known, activeUrl);
  // No flag is passed, so an unstamped ring is the current server's (an older server's), as before.
  if (target.kind === 'here' || target.kind === 'unstamped') return { kind: 'here' };
  if (target.kind === 'switch') return { kind: 'foreign', host: hostOf(target.url) };
  // Several servers go by this stamp: whose ring it is cannot be told, so it is never answered here.
  if (target.kind === 'ambiguous') return { kind: 'foreign', host: target.host };
  return stampsUnreported(known, activeUrl) ? { kind: 'unverified', host: target.host } : { kind: 'foreign', host: target.host };
}

/** What a person is told when a ring is ended for being another server's. */
export function foreignCallNotice(host: string): string {
  return `Call from ${host}. Switch to that server to answer`;
}
