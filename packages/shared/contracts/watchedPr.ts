// A pull request a person's own machine watches (watched_pull_requests): what its chip says when the watching has
// stopped. The server and every client read the same two numbers and the same words, so the chip and the row agree.
// docs/architecture/pull-requests.md S7.

/** A quiet look rewrites the row, and the session's card, at most this often: 1440 looks a day are 144 writes. */
export const LOOK_REFRESH_MS = 10 * 60 * 1000;
/** A machine that has not looked for this long is off, asleep or no longer polling, and the chip says so. */
export const LOOK_STALE_MS = 3 * LOOK_REFRESH_MS;
/** Reports the server takes in one call. The machine sends no more, or the rest would be dropped unheard. */
export const REPORTS_PER_CALL = 10;
/** What is kept of one comment's text. The machine cuts it before it sends, so a page of long bot reports still fits a call. */
export const NOTE_BODY_MAX = 2000;

export type WatchProblem = "signed_out" | "no_access" | "not_found" | "rate_limited";

/** What a session's card keeps of a watched pull request: when its machine last looked, and why it cannot. */
export type WatchCard = { looked_at: number; problem?: WatchProblem };

const PROBLEM_WORDS: Record<WatchProblem, string> = {
  signed_out: "gh is signed out or not installed",
  no_access: "gh has no access to this repository",
  not_found: "gh cannot find this pull request",
  rate_limited: "GitHub is rate limiting this machine",
};

/** Why polling stopped, in the words a chip says, or null while the machine is looking. `now` is a coarse clock's. */
export function watchStopped(watch: WatchCard | null | undefined, now: number): { kind: "problem" | "off"; words: string } | null {
  if (!watch) return null;
  if (watch.problem) return { kind: "problem", words: `Polling stopped: ${PROBLEM_WORDS[watch.problem]}` };
  if (now - watch.looked_at > LOOK_STALE_MS) return { kind: "off", words: "Not checked lately: the machine that reads it may be off" };
  return null;
}

/** Where a watched pull request opens: GitHub itself, since codecast has no page for it. */
export const watchedPrUrl = (repository: string, number: number): string => `https://github.com/${repository}/pull/${number}`;
