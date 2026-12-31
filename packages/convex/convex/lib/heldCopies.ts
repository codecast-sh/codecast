// The one place that asks for a published page's held copies to be cleared.
// The edge in front of the backend (infra/artifact-edge) keeps copies of a
// page's answers, one per address and location; when what a reader may open
// changes, they go. A leaf: every writer of a page's access uses it.
import { makeFunctionReference } from "convex/server";
import { pageServingOrigin } from "@codecast/shared/contracts/pageEdge";
import type { Doc } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";

/** The longest the edge keeps any copy: FRESH + STALE in infra/artifact-edge/worker.js. */
export const HELD_BOUND_MS = 360_000;
/** Changes to a page within this become one clear. */
export const CLEAR_GATHER_MS = 250;

const drain = makeFunctionReference<"action">("pageClears:drain");

/** The edge that holds this deployment's pages, or null where none does (dev, self-hosted). */
export function pageEdgeOrigin(): string | null {
  const site = (process.env.CONVEX_SITE_URL ?? "").replace(/\/$/, "");
  const edge = pageServingOrigin(site);
  return edge === site ? null : edge;
}

/**
 * Clear every copy of a page the edge holds: all its addresses (versions,
 * source, diffs, files), in every location. Runs once the mutation commits.
 * Safe to call for many pages in one mutation: they share one run.
 */
export async function clearHeldCopies(ctx: { db: any; scheduler?: any }, slug: string): Promise<void> {
  if (!pageEdgeOrigin()) return;
  const now = Date.now();
  const row: Doc<"page_clears"> | null = await ctx.db.query("page_clears").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
  // A row never tried and due this soon has a run set for it, which takes every page due by then.
  const soon: Doc<"page_clears">[] = await ctx.db.query("page_clears").withIndex("by_due", (q: any) => q.gt("due_at", now).lte("due_at", now + CLEAR_GATHER_MS)).take(20);
  const joined = soon.find((r) => r.attempts === 0);
  const due_at = joined?.due_at ?? now + CLEAR_GATHER_MS;
  if (row) {
    await ctx.db.patch(row._id, { requested_at: now, seq: row.seq + 1, attempts: 0, last_error: undefined, due_at });
  } else {
    await ctx.db.insert("page_clears", { slug, requested_at: now, seq: 1, attempts: 0, due_at });
  }
  if (!joined) await ctx.scheduler.runAfter(CLEAR_GATHER_MS, drain, {});
}

/**
 * The route that answers for a page, with the moment the page closes (its
 * expiry, in ms) on every answer about it. The edge reads it (CLOSES_AT in
 * infra/artifact-edge/worker.js) because the zone rewrites Cache-Control
 * before the edge can.
 */
export function sayingWhenItCloses(answer: (ctx: ActionCtx, request: Request, page: { closesAt?: number }) => Promise<Response>) {
  return async (ctx: ActionCtx, request: Request): Promise<Response> => {
    const page: { closesAt?: number } = {};
    const res = await answer(ctx, request, page);
    if (page.closesAt) res.headers.set("X-Cast-Closes-At", String(page.closesAt));
    return res;
  };
}

/** The fields that decide what a reader is given. */
const READER_FIELDS = ["team_gate", "card_gate", "password_hash", "email_gate", "expires_at", "hide_session"] as const;

/** Patch a page's row, clearing its held copies when the patch changes what a reader may open. */
export async function patchPageAccess(ctx: { db: any; scheduler?: any }, page: Doc<"artifacts">, patch: Partial<Doc<"artifacts">>): Promise<void> {
  await ctx.db.patch(page._id, patch);
  if (READER_FIELDS.some((f) => f in patch && patch[f] !== page[f])) await clearHeldCopies(ctx, page.slug);
}
