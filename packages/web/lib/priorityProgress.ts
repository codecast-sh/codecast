// A priority's progress as its surfaces draw it (shared/contracts/priorities
// PriorityProgress, PriorityProgressEvent): the goal line's meter, the page's
// summary under its goal, and its History's entries. Both apps.
import type { PriorityProgress, PriorityProgressEvent } from "@codecast/shared/contracts/priorities";

/** Its percent in a word: "45%", "~45%" when its session is unsure of it. */
export const progressWord = (p: Pick<PriorityProgress, "pct" | "confidence">): string => `${p.confidence === "low" ? "~" : ""}${p.pct}%`;

/** The meter's hover words: the estimate whole, with when it was set. */
export const progressTitle = (p: PriorityProgress): string =>
  `${p.pct}% of the way to its goal · ${p.confidence} confidence · ${new Date(p.at).toLocaleString()}\n${p.basis}`;

/**
 * One History entry. An estimate says what it moved from: the estimate before
 * it (`from`), or, as the first against a goal that replaced an estimated one,
 * nothing (`afterGoal`).
 * A goal change says the estimate it reset (`resetFrom`), if one held.
 */
export type ProgressEntry =
  | { kind: "estimate"; event: Extract<PriorityProgressEvent, { kind: "estimate" }>; from: number | null; afterGoal: boolean }
  | { kind: "goal"; event: Extract<PriorityProgressEvent, { kind: "goal" }>; resetFrom: number | null };

/** Its events (oldest first) as History entries, in the same order. */
export function progressEntries(history: readonly PriorityProgressEvent[]): ProgressEntry[] {
  let estimated = false;
  return history.map((e, i): ProgressEntry => {
    const prev = history[i - 1];
    // "First against the new goal" only once an earlier goal had an estimate: the first estimate ever is just the first.
    const out: ProgressEntry = e.kind === "estimate"
      ? { kind: "estimate", event: e, from: prev?.kind === "estimate" ? prev.pct : null, afterGoal: prev?.kind === "goal" && estimated }
      : { kind: "goal", event: e, resetFrom: prev?.kind === "estimate" ? prev.pct : null };
    if (e.kind === "estimate") estimated = true;
    return out;
  });
}

/** Whether its estimate was reset by a goal change no estimate has followed yet: the page says so where the percent would be. */
export function progressReset(history: readonly PriorityProgressEvent[]): boolean {
  return history.at(-1)?.kind === "goal" && history.some((e) => e.kind === "estimate");
}
