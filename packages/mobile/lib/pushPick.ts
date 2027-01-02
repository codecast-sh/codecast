// The number somebody pressed on a decision's push, on its way to the card the
// press opens. It is held in memory and never travels in the route: a link can
// open a card, and only a press on a notification may answer one.
import type { DecisionPushAnswer } from '@codecast/shared/contracts/decisionPush';

export type PushPick = DecisionPushAnswer & { index: number };

/** A card that took longer than this to open is answered by hand. */
const PICK_TTL_MS = 60_000;

let held: { pick: PushPick; at: number } | null = null;
const listeners = new Set<() => void>();

export function holdPushPick(pick: PushPick, now = Date.now()): void {
  held = { pick, at: now };
  for (const fn of listeners) fn();
}

/** The pick waiting to be taken, the same object until it is. */
export const heldPushPick = (): PushPick | null => held?.pick ?? null;

export function onPushPick(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** The pick waiting for this decision, taken once; null when it is another's or too old. */
export function takePushPick(decisionRefs: ReadonlyArray<string | undefined>, now = Date.now()): PushPick | null {
  if (!held || !decisionRefs.includes(held.pick.decision_id)) return null;
  const { pick, at } = held;
  held = null;
  for (const fn of listeners) fn();
  return now - at <= PICK_TTL_MS ? pick : null;
}
