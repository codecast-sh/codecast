// Which feed answers for a resolved decision row the web holds. The viewer's
// queue feed (convex sessionDecisions.listForUser) sends resolved rows for a
// day after they settle (QUEUE_RESOLVED_WINDOW_MS); the Decisions page's team
// feed (decisionTeamList.listForTeam) sends the last week of answers
// (ANSWERED_WINDOW_MS, by when each landed); older ones are read back a page at
// a time (listAnsweredPage). Each prune drops only rows its own push answers
// for, so a row past the queue's day that a team feed brought (it carries
// `team_workspace`) is the team feeds' to drop, never the queue's.
//
// Imported by path (@codecast/shared/contracts/answeredWindow).
export const ANSWERED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const QUEUE_RESOLVED_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Whether a row is resolved and settled before the queue feed's day: past what the queue sends. */
export const pastQueueDay = (r: { status?: string; resolved_at?: number; created_at?: number }, now: number): boolean =>
  r.status !== "pending" && r.status !== "suggested" && (r.resolved_at ?? r.created_at ?? 0) < now - QUEUE_RESOLVED_WINDOW_MS;
