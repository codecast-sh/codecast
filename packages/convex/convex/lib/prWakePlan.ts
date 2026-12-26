// What a shepherd chain does when it fires, as a pure decision.
//
// A session can shepherd several pull requests. Each collects reasons and runs
// its own short chain; when one fires, the whole session is looked at once:
//
//   busy   a run of any of the session's pull requests is going or about to
//          start, so wait on with the growing waits;
//   hold   nothing needs work and the hourly limit on noise is reached: one call
//          when the limit frees;
//   send   one message for up to five pull requests, the most urgent leading.

import { isNoiseReason, pickWakeReason, wakeRank } from "./prWakePrompt";

/** Pull requests in one message. */
export const BATCH_MAX = 5;
/** Noise wakes a session gets per hour, over all its pull requests. */
export const NOISE_PER_HOUR = 6;
export const NOISE_WINDOW_MS = 60 * 60 * 1000;

export type Candidate = { id: string; reasons: string[]; order: number };

export const needsWork = (reasons: string[]): boolean => reasons.some((r) => !isNoiseReason(r));

/** Stamps of noise wakes still inside the hour, oldest first. */
export function liveNoiseStamps(lists: Array<number[] | undefined>, now: number): number[] {
  return lists.flatMap((l) => l ?? []).filter((at) => now - at < NOISE_WINDOW_MS).sort((a, b) => a - b);
}

/** When the hour allows another noise wake: the oldest stamp leaves the window. Null when it already does. */
export function noiseFreeAt(stamps: number[]): number | null {
  return stamps.length < NOISE_PER_HOUR ? null : stamps[stamps.length - NOISE_PER_HOUR] + NOISE_WINDOW_MS;
}

/** Most urgent first: what needs work before news, then by the headline's rank, then the order they came in. */
export function rankCandidates(candidates: Candidate[]): Candidate[] {
  const key = (c: Candidate) => [needsWork(c.reasons) ? 0 : 1, wakeRank(pickWakeReason(c.reasons).headline), c.order] as const;
  return [...candidates].sort((a, b) => {
    const [ka, kb] = [key(a), key(b)];
    return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
  });
}

export type WakePlan =
  | { kind: "busy" }
  | { kind: "hold"; at: number }
  | { kind: "send"; chosen: Candidate[]; noise: boolean };

export function planWake(input: { candidates: Candidate[]; busy: boolean; stamps: number[] }): WakePlan {
  if (input.busy) return { kind: "busy" };
  const ranked = rankCandidates(input.candidates.filter((c) => c.reasons.length > 0));
  // A message with something to do in it carries the news along, and is not a noise wake.
  if (ranked.some((c) => needsWork(c.reasons))) return { kind: "send", chosen: ranked.slice(0, BATCH_MAX), noise: false };
  const at = noiseFreeAt(input.stamps);
  return at == null ? { kind: "send", chosen: ranked.slice(0, BATCH_MAX), noise: true } : { kind: "hold", at };
}
