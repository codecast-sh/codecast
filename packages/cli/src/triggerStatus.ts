import { pausedRunGoing } from "@codecast/shared/contracts/triggerAgent";

// A paused trigger whose run is still going is both: the word says paused, running, and either status finds it. The lease is read
// as the apps read it (a dead machine's lapsed one is no run), at the moment the list is printed.

type Row = { status: string; lease_holder?: string | null; lease_expires_at?: number | null };

/** The status as `ls` and `show` print it. */
export const triggerStatusWords = (t: Row, now: number = Date.now()): string => (pausedRunGoing(t, now) ? "paused, running" : t.status);

/** Whether a row answers `--status <status>`: its own status, or running for a paused trigger whose run is still going. */
export const triggerHasStatus = (t: Row, status: string, now: number = Date.now()): boolean => t.status === status || (status === "running" && pausedRunGoing(t, now));
