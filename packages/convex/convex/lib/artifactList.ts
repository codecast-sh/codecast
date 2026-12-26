// The rows `cast publish` reads and lists an account's own pages as.
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isExpired } from "./artifactGates";
import { accessSummary, artifactUrl } from "./artifactRules";
import { emailFor, personNameFor } from "./personNaming";

/** `cast publish ls` shows this many of the newest pages, and `--all` reads this many a request. */
export const CLI_LIST_LIMIT = 200;

export function toCliRow(a: Doc<"artifacts">) {
  const url = artifactUrl(a.slug);
  return {
    slug: a.slug,
    title: a.title,
    source_path: a.source_path,
    size: a.size,
    version: a.version,
    kind: a.kind ?? "html",
    session_short_id: a.session_short_id ?? null,
    // Evidence binding (the-line.md L6): the web counts a task's pages from
    // these, so the row carries them.
    task_id: a.task_id ?? null,
    plan_id: a.plan_id ?? null,
    station: a.station ?? null,
    created_at: a.created_at,
    updated_at: a.updated_at,
    url,
    manage_url: a.owner_key ? `${url}#o=${a.owner_key}` : url,
    edit_url: a.edit_mode === "link" && a.edit_key ? `${url}#ed=${a.edit_key}` : null,
    ...accessSummary(a),
  };
}

const pageStats = (ctx: { db: QueryCtx["db"] }, id: Id<"artifacts">) =>
  ctx.db.query("artifact_stats").withIndex("by_artifact", (q) => q.eq("artifact_id", id)).first();

/** A page as `cast publish ls` shows it, with its views and open comments. */
export async function cliListRow(ctx: { db: QueryCtx["db"] }, row: Doc<"artifacts">) {
  const stats = await pageStats(ctx, row._id);
  const comments = await ctx.db
    .query("artifact_comments")
    .withIndex("by_artifact", (q) => q.eq("artifact_id", row._id))
    .take(200);
  return {
    ...toCliRow(row),
    views: stats?.view_count ?? 0,
    last_viewed_at: stats?.last_viewed_at ?? null,
    comments_open: comments.filter((c) => c.status === "open").length,
  };
}

/** Everything that stands between a page's URL and a stranger, joined by "+"
 * ("password+email"), or "none". */
function gateOf(a: Doc<"artifacts">): string {
  const gates = [
    isExpired(a) ? "expired" : null,
    a.team_gate ? "team only" : null,
    a.card_gate ? "card's team only" : null,
    a.password_hash ? "password" : null,
    a.email_gate ? "email" : null,
  ].filter((g) => g !== null);
  return gates.join("+") || "none";
}

/** A page as it stands before its access changes: whose it is, what shuts it, and when it was last opened. */
export async function pageStanding(ctx: { db: QueryCtx["db"] }, page: Doc<"artifacts">) {
  const user = await ctx.db.get(page.user_id);
  const stats = await pageStats(ctx, page._id);
  return {
    slug: page.slug,
    title: page.title,
    url: artifactUrl(page.slug),
    session_short_id: page.session_short_id ?? null,
    owner: emailFor(user, { userId: page.user_id }) ?? personNameFor(user, { userId: page.user_id }),
    gate: gateOf(page),
    updated_at: page.updated_at,
    views: stats?.view_count ?? 0,
    last_viewed_at: stats?.last_viewed_at ?? null,
  };
}

/** One request's worth of every page the caller owns, oldest first, with the
 * cursor to the rest (null once there is none). It reads by creation, which
 * never changes: by last update, a page republished during the listing would
 * jump over the cursor and never be listed. The links that let their holder
 * change a page are left out unless `manageUrls`. */
export async function everyPage(ctx: { db: QueryCtx["db"] }, userId: Id<"users">, cursor: string | null, manageUrls: boolean) {
  const user = await ctx.db.get(userId);
  const owner = emailFor(user, { userId }) ?? personNameFor(user, { userId });
  const { page, isDone, continueCursor } = await ctx.db
    .query("artifacts")
    .withIndex("by_user", (q) => q.eq("user_id", userId))
    .order("asc")
    .paginate({ cursor, numItems: CLI_LIST_LIMIT });
  const artifacts = [];
  for (const row of page) {
    const stats = await pageStats(ctx, row._id);
    const { manage_url, edit_url, ...rest } = toCliRow(row);
    artifacts.push({
      ...rest,
      ...(manageUrls ? { manage_url, edit_url } : {}),
      owner,
      gate: gateOf(row),
      views: stats?.view_count ?? 0,
      last_viewed_at: stats?.last_viewed_at ?? null,
    });
  }
  return { artifacts, next_cursor: isDone ? null : continueCursor };
}
