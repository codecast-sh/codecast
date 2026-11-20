// Which of a follower's edited fields the host takes (the engine's
// acceptReplicatedField). The engine orders a field against this window's own
// locks and its own acknowledgements; these are the rules only codecast knows.
import { sameShape, type PendingEntry } from "@platform/engine";

// A field lock retired by its sync-log acknowledgement, remembered per field
// with the lock's time: the same write can still reach this window late, as a
// sibling's mut that waited in the channel (the gesture bridge landed it
// first), and it must not put its value back over what the server delivered
// since, under a lock no acknowledgement covers any more.
const RETIRED_ACK_LIMIT = 2000;
const retiredAckTs = new Map<string, number>();

// A sibling's settle (store/ackSettledLocks) that reached this window before
// the mut it settles (the two ride different channels): held here a minute, by
// key, value and the settled lock ids, and applied when that mut plants its
// mirror (takeEarlySettle, after the engine's _applyReplicatedFields).
const EARLY_SETTLE_MS = 60_000;
type EarlySettle = { value: unknown; sentAt: number; at: number; lockIds: readonly string[] };
const earlySettles = new Map<string, EarlySettle>();

/** Sim seam (store/__tests__/sim/windowSlots.ts): each window acknowledges its own writes. */
export function __replicatedFieldPolicySimSlots() {
  type Slots = { retiredAckTs: Map<string, number>; earlySettles: Map<string, EarlySettle> };
  return {
    fresh: (): Slots => ({ retiredAckTs: new Map(), earlySettles: new Map() }),
    get: (): Slots => ({ retiredAckTs: new Map(retiredAckTs), earlySettles: new Map(earlySettles) }),
    set: (s: object) => {
      retiredAckTs.clear();
      for (const [k, v] of (s as Slots).retiredAckTs) retiredAckTs.set(k, v);
      earlySettles.clear();
      for (const [k, v] of (s as Slots).earlySettles ?? []) earlySettles.set(k, v);
    },
  };
}

/** A settle for a field this window holds no lock on yet: kept for the mut that will plant it. */
export function holdEarlySettle(key: string, value: unknown, sentAt: number, lockIds: readonly string[]): void {
  earlySettles.set(key, { value, sentAt, at: Date.now(), lockIds });
}

/** A mirrored lock just planted by a sibling's mut: marked acked when its settle
 *  came first. A mirror naming a lock id matches by id (the engine mirrors the
 *  follower's lock); one without matches by value, no newer than the send.
 *  Returns whether it marked the lock acked. */
export function takeEarlySettle(pending: Record<string, any>, key: string): boolean {
  const early = earlySettles.get(key);
  if (!early) return false;
  earlySettles.delete(key);
  const entry = pending[key];
  if (Date.now() - early.at > EARLY_SETTLE_MS || entry?.type !== "field" || entry.acked) return false;
  const ours = entry.lock !== undefined
    ? early.lockIds.includes(entry.lock)
    : sameShape(entry.value, early.value) && (entry.ts ?? 0) <= early.sentAt;
  if (!ours) return false;
  pending[key] = { ...entry, acked: true };
  return true;
}

export function noteRetiredAck(key: string, ts: unknown): void {
  if (typeof ts !== "number") return;
  if (ts <= (retiredAckTs.get(key) ?? -Infinity)) return;
  retiredAckTs.delete(key);
  retiredAckTs.set(key, ts);
  while (retiredAckTs.size > RETIRED_ACK_LIMIT) retiredAckTs.delete(retiredAckTs.keys().next().value!);
}

/** Whether a lock's value and a row value are the same write. Objects compare
 *  by JSON: both sides may have crossed a structured-clone boundary. */
export function sameLockValue(a: unknown, b: unknown): boolean {
  return a === b || (a !== null && b !== null && typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b));
}

export function acceptReplicatedField(c: {
  key: string;
  id: string;
  field: string;
  value: unknown;
  ts: number;
  row: Record<string, any>;
  held: PendingEntry | undefined;
}): boolean {
  const k = `${c.key}:${c.id}:${c.field}`;
  if (c.held?.type === "field") return true;
  // Already acknowledged here (the bridge's copy of the same write, or a later one).
  if ((retiredAckTs.get(k) ?? -Infinity) >= c.ts) return false;
  // Already acknowledged and echoed: the row holds it with no lock, and a
  // mirror would only wait on an acknowledgement this window already had.
  if (c.value !== undefined && sameLockValue(c.row[c.field], c.value)) return false;
  // Only the server's kill transition writes inbox_killed_at, so the stamp a
  // row holds is the newest kill: a sibling's clear made before it (an undone
  // kill's mut, late behind a redo) is stale. A tie is dropped too: the
  // server's own row heals a skipped mirror, never a stale clear under a lock.
  if (c.field === "inbox_killed_at" && c.value == null && typeof c.row[c.field] === "number" && c.row[c.field] >= c.ts) return false;
  return true;
}
