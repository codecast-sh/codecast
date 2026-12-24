// What the session knows about one visit's "Since you looked" ask: whether it
// was made, and whether it could not be (refused, nothing to write, the read
// failed). It lives here, outside any component, because the tile is a row in a
// virtualized transcript that unmounts as the reader scrolls and mounts again:
// what the visit has asked for and what came of it must not reset with the row.
// The note itself is the store's `sessionRecaps` row; this holds only the
// client-side facts the server's row cannot say.
//
// Keyed by conversation and point (one ask for each visit). A few visits are
// kept. Relative imports only: the phone uses this too.

import { useSyncExternalStore } from "react";

export type RecapAskState = {
  /** The ask went out (or was decided against for good): never again for this visit. */
  asked: boolean;
  /** The ask was refused, came back with nothing to write or threw: the note reads as failed for good. */
  failed: boolean;
  /** The read of the note failed (a backend without the function, a dropped feed): the note reads as failed while it does. A read that recovers clears this and never `failed`. */
  readFailed: boolean;
  /** The ask came back accepted: the server holds (or is making) the row. */
  settled: boolean;
  /** The ask came back accepted and the server then answered that it holds no note (a late earlier message, a pruned row): nothing asks again, so the note reads as failed until a row comes back. */
  missing: boolean;
  /** The server answered that the reader may not read the session (it was made private, unshared or deleted): nothing of the note may stay drawn. A later answer that is not that clears it. "No note yet for this visit" is not this. */
  gone: boolean;
};

const IDLE: RecapAskState = { asked: false, failed: false, readFailed: false, settled: false, missing: false, gone: false };
const KEEP = 40;
const states = new Map<string, RecapAskState>();
const listeners = new Set<() => void>();

export const recapVisitKey = (conversationId: string, point: number): string => `${conversationId}:${point}`;

export const getRecapAsk = (key: string | null | undefined): RecapAskState => (key ? states.get(key) ?? IDLE : IDLE);

export function setRecapAsk(key: string, patch: Partial<RecapAskState>): void {
  const before = states.get(key) ?? IDLE;
  const next = { ...before, ...patch };
  if ((Object.keys(next) as (keyof RecapAskState)[]).every((k) => next[k] === before[k])) return;
  // Re-set moves the key to the end: the oldest visits are the ones that go.
  states.delete(key);
  states.set(key, next);
  while (states.size > KEEP) states.delete(states.keys().next().value as string);
  for (const fn of [...listeners]) fn();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};

/** The visit's ask state, live. */
export function useRecapAsk(key: string | null | undefined): RecapAskState {
  return useSyncExternalStore(subscribe, () => getRecapAsk(key), () => IDLE);
}

/** Tests only: forget every visit. */
export function resetRecapAsks(): void {
  states.clear();
  for (const fn of [...listeners]) fn();
}
