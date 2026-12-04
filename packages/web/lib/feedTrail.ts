// The Feed a conversation was opened from, so the conversation can step to
// the Feed's next and previous items without a trip back to /feed (ct-105723).
//
// A Feed row's click records the Feed's own order (what it drew, as it drew
// it) and the conversation it opened; the stepper reads it and moves `at` on
// each step. It lives in this tab's sessionStorage, so a reload of the
// conversation keeps the stepper and another tab starts without one. A
// conversation is "opened from the Feed" only while it is the trail's `at`:
// any other conversation shows no stepper.
import { useSyncExternalStore } from "react";

export type FeedTrailItem = { id: string; title: string };
export type FeedTrail = { from: string; items: FeedTrailItem[]; at: string };

const KEY = "codecast.feedTrail";
const listeners = new Set<() => void>();
let trail: FeedTrail | null | undefined;

function read(): FeedTrail | null {
  if (trail !== undefined) return trail;
  let found: FeedTrail | null = null;
  try {
    const raw = sessionStorage.getItem(KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed.at === "string" && Array.isArray(parsed.items)) found = parsed;
  } catch { /* storage blocked or garbled: no trail */ }
  trail = found;
  return found;
}

function write(next: FeedTrail | null): void {
  trail = next;
  try {
    if (next) sessionStorage.setItem(KEY, JSON.stringify(next));
    else sessionStorage.removeItem(KEY);
  } catch { /* storage blocked: the trail lasts until reload */ }
  for (const fn of [...listeners]) fn();
}

/** The Feed (at `from`, its path and query) opened `openedId` out of `items`,
 *  in the order the Feed showed them. Repeats of a conversation keep their
 *  first place, since a step lands on a conversation, not a message. */
export function recordFeedTrail(from: string, items: FeedTrailItem[], openedId: string): void {
  const seen = new Set<string>();
  const unique = items.filter((it) => (seen.has(it.id) ? false : (seen.add(it.id), true)));
  write({ from, items: unique, at: openedId });
}

/** A step from the stepper (a click or a key) moved to `id`. */
export function stepFeedTrail(id: string): void {
  const t = read();
  if (t && t.at !== id && t.items.some((it) => it.id === id)) write({ ...t, at: id });
}

export type FeedPlace = { from: string; index: number; total: number; prev: FeedTrailItem | null; next: FeedTrailItem | null };

/** Where `conversationId` sits in the Feed that opened it, or null when the
 *  Feed did not open it. */
export function feedPlaceOf(t: FeedTrail | null, conversationId: string): FeedPlace | null {
  if (!t || t.at !== conversationId) return null;
  const index = t.items.findIndex((it) => it.id === conversationId);
  if (index < 0) return null;
  return { from: t.from, index, total: t.items.length, prev: t.items[index - 1] ?? null, next: t.items[index + 1] ?? null };
}

export function useFeedTrail(): FeedTrail | null {
  return useSyncExternalStore(
    (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    read,
    () => null,
  );
}
