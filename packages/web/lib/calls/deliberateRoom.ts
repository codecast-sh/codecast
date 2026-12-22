// The room a PERSON joined on purpose (JoinOpts.intent or .handoff), if any.
// Auto-scribe reads it: a walkie's background seat never transcribes.
//
// It is subscribed to, not only read: stepping into a room this window already
// listens in changes nothing else the auto-scribe watches (same seat, same
// roster, same record), so a plain read left that huddle on "hold" for good.
import { beginScribeTrace, endScribeTrace, traceScribeUpgrade } from "./scribeTrace";

let deliberateRoomKey: string | null = null;
const subscribers = new Set<() => void>();

function set(roomKey: string | null): void {
  if (deliberateRoomKey === roomKey) return;
  deliberateRoomKey = roomKey;
  for (const cb of [...subscribers]) cb();
}

export function isDeliberateRoom(roomKey: string | null): boolean {
  return !!roomKey && deliberateRoomKey === roomKey;
}

export function subscribeDeliberateRoom(cb: () => void): () => void {
  subscribers.add(cb);
  return () => void subscribers.delete(cb);
}

/** A new seat, not a rejoin of one: its trace starts afresh. */
export function beginSeat(roomKey: string, deliberate: boolean): void {
  beginScribeTrace(roomKey);
  set(deliberate ? roomKey : null);
}

/** The person joined, on purpose, the room this window already sits in. */
export function joinSeatOnPurpose(roomKey: string): void {
  if (isDeliberateRoom(roomKey)) return;
  traceScribeUpgrade(roomKey);
  set(roomKey);
}

/** The seat is given up: hung up, or moved to another window or device. Its
 *  trace ends first, because clearing the flag wakes the auto-scribe while the
 *  room still reads as seated, and the verdict it reaches then describes a
 *  listening seat nobody joined. */
export function endSeat(roomKey: string | null): void {
  if (roomKey) endScribeTrace(roomKey);
  set(null);
}
