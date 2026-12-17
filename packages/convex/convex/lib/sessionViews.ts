// The write rule of the session view log (sessionViews.ts): which session each
// of a person's reporting clients had open, and from when to when. A leaf with
// no function definitions, so pushRouter.reportPresence (web and desktop) and
// sessionViews.reportView (the phone app) share it without an import cycle.
//
// A client is one window or one app process (`client_id`), and holds at most
// one open row. Each report names what the client shows right now, or nothing;
// a client counts as viewing only while its window is focused and visible, so
// a caller passes null for a blurred or hidden one. A row closes (`until`) when
// the view changes, when a report names nothing, or when the client stopped
// reporting for VIEW_STALE_MS: then it closes at the last report that
// confirmed it (`seen_at`), by the next report from the client or by the
// sweep, whichever comes first.
import type { Doc, Id } from "../_generated/dataModel";
import { canAccessConversation } from "./access";

// Two missed presence heartbeats (30s each) and a throttled background tab's
// slack, the same tolerance as the presence row (PRESENCE_FRESH_MS).
export const VIEW_STALE_MS = 150_000;
// seen_at moves at most this often: every desktop heartbeat (30s) moves it, so
// a row closed for staleness ends within a beat of the real end.
export const VIEW_SEEN_REFRESH_MS = 25_000;
// How long the log keeps a row.
export const VIEW_RETENTION_MS = 120 * 24 * 60 * 60 * 1000;

export type ViewRow = Pick<Doc<"session_views">, "conversation_id" | "since" | "seen_at" | "until">;

export type ViewStep =
  | { kind: "none" }
  | { kind: "refresh" }
  | { kind: "close"; until: number }
  | { kind: "switch"; until?: number; open: Id<"conversations"> };

/** What one report does to the client's open row. `viewing` is what the client
 *  shows while focused and visible, or null. */
export function viewStep(open: ViewRow | null, viewing: Id<"conversations"> | null, now: number): ViewStep {
  const stale = open !== null && now - open.seen_at >= VIEW_STALE_MS;
  if (open && !stale && viewing === open.conversation_id) {
    return now - open.seen_at >= VIEW_SEEN_REFRESH_MS ? { kind: "refresh" } : { kind: "none" };
  }
  const until = open ? (stale ? open.seen_at : now) : undefined;
  if (viewing) return { kind: "switch", ...(until !== undefined ? { until } : {}), open: viewing };
  return until !== undefined ? { kind: "close", until } : { kind: "none" };
}

/** The row's end as a reader should see it: its stored `until`, else the last
 *  confirmation once the client went quiet, else null (still open). */
export function viewUntil(row: ViewRow, now: number): number | null {
  if (row.until !== undefined) return row.until;
  return now - row.seen_at >= VIEW_STALE_MS ? row.seen_at : null;
}

/** Apply one report from a client to the log. A conversation the person cannot
 *  open is treated as nothing open. */
export async function recordView(
  ctx: { db: any },
  userId: Id<"users">,
  report: { surface: string; clientId: string; viewing: Id<"conversations"> | null },
  now: number,
): Promise<void> {
  const open: Doc<"session_views"> | null = await ctx.db
    .query("session_views")
    .withIndex("by_user_client_open", (q: any) => q.eq("user_id", userId).eq("client_id", report.clientId).eq("until", undefined))
    .first();
  let viewing = report.viewing;
  if (viewing && viewing !== open?.conversation_id) {
    const conversation = await ctx.db.get(viewing);
    if (!conversation || !(await canAccessConversation(ctx as any, userId, conversation))) viewing = null;
  }
  const step = viewStep(open, viewing, now);
  if (step.kind === "none") return;
  if (step.kind === "refresh") {
    await ctx.db.patch(open!._id, { seen_at: now });
    return;
  }
  if (step.until !== undefined) await ctx.db.patch(open!._id, { until: step.until });
  if (step.kind === "switch") {
    await ctx.db.insert("session_views", {
      user_id: userId,
      surface: report.surface,
      client_id: report.clientId,
      conversation_id: step.open,
      since: now,
      seen_at: now,
    });
  }
}
