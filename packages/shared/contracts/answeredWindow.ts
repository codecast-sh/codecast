// Which feed answers for a resolved decision row the web holds. The viewer's
// queue feed (convex sessionDecisions.listForUser) sends resolved rows for a
// day after they settle (QUEUE_RESOLVED_WINDOW_MS); the Decisions page's team
// feed (decisionTeamList.listForTeam) sends the last week of answers
// (ANSWERED_WINDOW_MS, by when each landed); older ones are read back a page at
// a time (listAnsweredPage). Each prune drops only rows its own push answers
// for, so a row past the queue's day that a team feed brought (it carries
// `team_workspace`) is the team feeds' to drop, never the queue's.
//
// The server draws these edges by its own clock and the browser by its own.
// Where the browser decides which side of an edge a row is on, it gives the
// edge CLOCK_MARGIN_MS on the side that keeps the row, so a browser clock up to
// that far off the server's never drops a row both sides would leave.
//
// Imported by path (@codecast/shared/contracts/answeredWindow).
export const ANSWERED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const QUEUE_RESOLVED_WINDOW_MS = 24 * 60 * 60 * 1000;
export const CLOCK_MARGIN_MS = 60 * 60 * 1000;

type Resolved = { status?: string; resolved_at?: number; created_at?: number };
const settledAt = (r: Resolved) => r.resolved_at ?? r.created_at ?? 0;

/** Whether a row is resolved and settled before the queue feed's day, with the margin: past what the queue sends. */
export const pastQueueDay = (r: Resolved, now: number): boolean =>
  r.status !== "pending" && r.status !== "suggested" && settledAt(r) < now - QUEUE_RESOLVED_WINDOW_MS + CLOCK_MARGIN_MS;

/** Whether an answer may be past the team feed's week: the live feed may have stopped sending it. */
export const mayBePastWeek = (r: Resolved, now: number): boolean => settledAt(r) < now - ANSWERED_WINDOW_MS + CLOCK_MARGIN_MS;

/** Whether an answer may be inside the team feed's week, which then sends it. */
export const mayBeInWeek = (r: Resolved, now: number): boolean => settledAt(r) >= now - ANSWERED_WINDOW_MS - CLOCK_MARGIN_MS;
