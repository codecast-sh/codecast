// The write rule of the session view log (sessionViews.ts): which session each
// of a person's reporting clients had open, and from when to when. A leaf with
// no function definitions, so pushRouter.reportPresence (web and desktop) and
// sessionViews.reportView (the phone app) share it without an import cycle.
//
// A client is one window or one app process (`client_id`), and holds at most
// one open row. Each report says what the client shows and whether it is
// focused, hidden and how long since its last input. A client counts as
// viewing only while focused, visible and not idle. A row closes, and says
// why (`closed_by`), first match wins:
//   stale   the client stopped reporting for VIEW_STALE_MS; ends at the last
//           report that confirmed it (`seen_at`), closed by the client's next
//           report or by the sweep, whichever comes first
//   idle    no input for VIEW_IDLE_MS; ends at the last input. Input after
//           that opens a new row, for the same session or another
//   hidden  the tab, window or app went out of sight
//   blur    the window lost focus
//   change  the client shows another session, or none
// These three end at the report's own time of the change when it carries one
// (`endedAt`: the phone stamps a hide, since iOS can hold the report until the
// app resumes), kept between the row's start and the server's now.
import type { Doc, Id } from "../_generated/dataModel";
import { PRESENCE_IDLE_MAX_MS } from "../presenceState";
import { canAccessConversation } from "./access";

// Two missed presence heartbeats (30s each) and a throttled background tab's
// slack, the same tolerance as the presence row (PRESENCE_FRESH_MS).
export const VIEW_STALE_MS = 150_000;
// The walked-away threshold presence already uses.
export const VIEW_IDLE_MS = PRESENCE_IDLE_MAX_MS;
// seen_at moves at most this often: every desktop heartbeat (30s) moves it, so
// a row closed for staleness ends within a beat of the real end.
export const VIEW_SEEN_REFRESH_MS = 25_000;
// How long the log keeps a row.
export const VIEW_RETENTION_MS = 120 * 24 * 60 * 60 * 1000;

// A view counts for the "you stopped here" reader only once it lasted this
// long. Reading-side only: the log still records every view, because the
// minutes model reads the short ones too (closed_by, the idle close).
export const VIEW_COUNTS_AFTER_MS = 5_000;

export const VIEW_CLOSE_REASONS = ["change", "blur", "hidden", "stale", "idle"] as const;
export type ViewCloseReason = (typeof VIEW_CLOSE_REASONS)[number];

export type ViewRow = Pick<Doc<"session_views">, "conversation_id" | "since" | "seen_at" | "until">;

export type ViewReport = {
  /** The session on screen, or null. */
  viewing: Id<"conversations"> | null;
  focused: boolean;
  hidden: boolean;
  /** The last input on the client; absent when it does not track input. */
  lastInputAt?: number;
  /** When the client says the change happened, if it says. */
  endedAt?: number;
};

export type ViewStep = {
  close?: { until: number; by: ViewCloseReason };
  refresh?: true;
  open?: Id<"conversations">;
};

const isIdle = (report: ViewReport, now: number) => report.lastInputAt !== undefined && now - report.lastInputAt >= VIEW_IDLE_MS;

/** The session the report counts as viewing: only a focused, visible client
 *  with recent input views anything. */
export function viewedBy(report: ViewReport, now: number): Id<"conversations"> | null {
  return report.focused && !report.hidden && !isIdle(report, now) ? report.viewing : null;
}

/** What one report does to the client's open row. */
export function viewStep(open: ViewRow | null, report: ViewReport, now: number): ViewStep {
  const idle = isIdle(report, now);
  const showing = viewedBy(report, now);
  if (open && now - open.seen_at >= VIEW_STALE_MS) {
    return { close: { until: open.seen_at, by: "stale" }, ...(showing ? { open: showing } : {}) };
  }
  if (open && showing === open.conversation_id) {
    return now - open.seen_at >= VIEW_SEEN_REFRESH_MS ? { refresh: true } : {};
  }
  const step: ViewStep = showing ? { open: showing } : {};
  if (!open) return step;
  const close: ViewStep["close"] = idle
    ? { until: Math.max(open.since, report.lastInputAt!), by: "idle" }
    : {
        until: Math.min(now, Math.max(open.since, report.endedAt ?? now)),
        by: report.hidden ? "hidden" : !report.focused ? "blur" : "change",
      };
  return { close, ...step };
}

/** The row's end and its reason as a reader should see them: the stored
 *  ones, else the last confirmation once the client went quiet, else null
 *  (still open). */
export function viewEnd(row: ViewRow & { closed_by?: ViewCloseReason }, now: number): { until: number | null; closed_by: ViewCloseReason | null } {
  if (row.until !== undefined) return { until: row.until, closed_by: row.closed_by ?? null };
  return now - row.seen_at >= VIEW_STALE_MS ? { until: row.seen_at, closed_by: "stale" } : { until: null, closed_by: null };
}

/** Where the person stopped reading a session: the end of their latest
 *  finished view of it that lasted VIEW_COUNTS_AFTER_MS or more, on any device
 *  (the latest end, not the latest start: two devices' views can overlap).
 *  `rows` are their own rows for that one session, the newest by `since` (the
 *  reader takes a window of them, so a very old view that outlasted fifty newer
 *  ones is out of reach, and the winner among the window is the latest end).
 *  `clientId` is the asking client: its own open row is the visit in progress
 *  and ends now. One that has only just opened is too short to count; one that
 *  has been open a while (a tab going A -> B -> A inside the 2s report throttle
 *  never reported leaving A) leaves nothing after it, so no line shows, rather
 *  than one above messages the person watched arrive. Another client's open
 *  row, not yet stale, ends at its last confirmation `seen_at` (a laptop left
 *  open while the person walked to the phone), which lags the real end by up to
 *  VIEW_SEEN_REFRESH_MS, and a stale-closed row's `seen_at` has the same
 *  granularity. Without `clientId` (an older client) every open row is skipped.
 *  A glance too short to count is
 *  skipped too; null when no earlier view qualifies. */
export function previousVisit(
  rows: readonly (ViewRow & { surface: string; client_id?: string; closed_by?: ViewCloseReason })[],
  now: number,
  clientId?: string,
): { until: number; surface: string } | null {
  let best: { until: number; surface: string } | null = null;
  for (const row of rows) {
    let { until } = viewEnd(row, now);
    if (until === null) {
      if (clientId === undefined) continue;
      until = row.client_id === clientId ? now : row.seen_at;
    }
    if (until - row.since < VIEW_COUNTS_AFTER_MS) continue;
    if (!best || until > best.until) best = { until, surface: row.surface };
  }
  return best;
}

/** Apply one report from a client to the log. A conversation the person cannot
 *  open is treated as nothing open; that is checked only when the report would
 *  open a row, so an unfocused window's heartbeat reads no conversation. */
export async function recordView(
  ctx: { db: any },
  userId: Id<"users">,
  client: { surface: string; clientId: string },
  report: ViewReport,
  now: number,
): Promise<void> {
  const open: Doc<"session_views"> | null = await ctx.db
    .query("session_views")
    .withIndex("by_user_client_open", (q: any) => q.eq("user_id", userId).eq("client_id", client.clientId).eq("until", undefined))
    .first();
  let viewing = report.viewing;
  const showing = viewedBy(report, now);
  if (showing && showing !== open?.conversation_id) {
    const conversation = await ctx.db.get(showing);
    if (!conversation || !(await canAccessConversation(ctx as any, userId, conversation))) viewing = null;
  }
  const step = viewStep(open, { ...report, viewing }, now);
  if (step.refresh) await ctx.db.patch(open!._id, { seen_at: now });
  if (step.close) await ctx.db.patch(open!._id, { until: step.close.until, closed_by: step.close.by });
  if (step.open) {
    await ctx.db.insert("session_views", {
      user_id: userId,
      surface: client.surface,
      client_id: client.clientId,
      conversation_id: step.open,
      since: now,
      seen_at: now,
    });
  }
}
