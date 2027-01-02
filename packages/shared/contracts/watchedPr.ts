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

/** What a session's card keeps of a watched pull request: when its machine last looked, and why it cannot, and which machine says so. */
export type WatchCard = { looked_at: number; problem?: WatchProblem; device_id?: string };

/** What only the person can mend: gh is signed out on the machine, or signed in to an account that cannot read the repository. The rest ends by itself or is no one's to mend. */
export const watchNeedsPerson = (watch: WatchCard | null | undefined): boolean => watch?.problem === "signed_out" || watch?.problem === "no_access";

/** What a machine says of its gh (devices.gh_watch): signed out, or no access to these repositories. `at` is when the server last wrote it. */
export type GhWatch = { problem: "signed_out" | "no_access"; repos?: string[]; at: number };

/** The machine's gh state while its report is fresh: one older than a quiet look's stale time is no longer anyone's to act on. */
export const ghWatchNow = (gh: GhWatch | null | undefined, now: number): GhWatch | null => (gh && now - gh.at <= LOOK_STALE_MS ? gh : null);

/** The command that mends it, run on that machine. */
export const GH_LOGIN_COMMAND = "gh auth login";

/** Where the mark leads: the machine's own row on the devices page, or the page itself when no machine is named (an older cli). */
export const watchFixHref = (deviceId: string | null | undefined): string => deviceId ? `/settings/devices?machine=${encodeURIComponent(deviceId)}` : "/settings/devices";

const PROBLEM_WORDS: Record<WatchProblem, string> = {
  signed_out: "gh is signed out or not installed",
  no_access: "gh has no access to this repository",
  not_found: "gh cannot find this pull request",
  rate_limited: "GitHub is rate limiting this machine",
};

/** What the panel says in a word or two beside the chip, where the long words are its hover. */
const PROBLEM_SHORT: Record<WatchProblem, string> = { signed_out: "gh signed out", no_access: "gh no access", not_found: "not found", rate_limited: "rate limited" };

/**
 * Where the stop is said. `card`: the person must act, so the inbox card wears a mark that leads to the fix. `hover`: it
 * ends by itself or is nobody's to mend (a rate limit, a machine that is off), so the card says it on hover and the panel
 * in words. `panel`: only the session's panel says it (a pull request gh cannot find).
 */
export type WatchGroup = "card" | "hover" | "panel";

/** Why polling stopped, in the words a chip says, or null while the machine is looking. `now` is a coarse clock's. */
export function watchStopped(watch: WatchCard | null | undefined, now: number): { kind: "problem" | "off"; group: WatchGroup; words: string; short: string } | null {
  if (!watch) return null;
  if (watch.problem) {
    const group: WatchGroup = watchNeedsPerson(watch) ? "card" : watch.problem === "not_found" ? "panel" : "hover";
    return { kind: "problem", group, words: `Polling stopped: ${PROBLEM_WORDS[watch.problem]}`, short: PROBLEM_SHORT[watch.problem] };
  }
  if (now - watch.looked_at > LOOK_STALE_MS) return { kind: "off", group: "hover", words: "Not checked lately: the machine that reads it may be off", short: "machine off" };
  return null;
}

/** Where a watched pull request opens: GitHub itself, since codecast has no page for it. */
export const watchedPrUrl = (repository: string, number: number): string => `https://github.com/${repository}/pull/${number}`;
