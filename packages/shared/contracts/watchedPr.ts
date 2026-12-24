// A pull request a person's own machine watches (watched_pull_requests): what its chip says when the watching has
// stopped. The server and every client read the same two numbers and the same words, so the chip and the row agree.
// docs/architecture/pull-requests.md S7.

/** A quiet look rewrites the row at most this often: 1440 looks a day are not 1440 writes. */
export const LOOK_REFRESH_MS = 5 * 60 * 1000;
/** A machine that has not looked for this long is off or asleep, and the chip says so. */
export const LOOK_STALE_MS = 3 * LOOK_REFRESH_MS;

export type WatchProblem = "signed_out" | "no_access" | "not_found" | "rate_limited";

/** What a session's card keeps of a watched pull request: when its machine last looked, and why it cannot. */
export type WatchCard = { looked_at: number; problem?: WatchProblem };

const PROBLEM_WORDS: Record<WatchProblem, string> = {
  signed_out: "gh is signed out",
  no_access: "gh has no access to this repository",
  not_found: "gh cannot find this pull request",
  rate_limited: "GitHub is rate limiting this machine",
};

/** Why polling stopped, in the words a chip says, or null while the machine is looking. `now` is a coarse clock's. */
export function watchStopped(watch: WatchCard | null | undefined, now: number): { kind: "problem" | "off"; words: string } | null {
  if (!watch) return null;
  if (watch.problem) return { kind: "problem", words: `Polling stopped: ${PROBLEM_WORDS[watch.problem]}` };
  if (now - watch.looked_at > LOOK_STALE_MS) return { kind: "off", words: "Polling stopped: this machine is off" };
  return null;
}

/** Where a watched pull request opens: GitHub itself, since codecast has no page for it. */
export const watchedPrUrl = (repository: string, number: number): string => `https://github.com/${repository}/pull/${number}`;
