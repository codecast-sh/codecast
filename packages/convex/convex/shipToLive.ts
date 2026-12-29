// The rows behind the Ship-to-Live page (scripts/ship-to-live, ct-121649), read with a person's own login: one team per
// call, only the rows whose workspace key is that team's, only the fields lib/shipToLiveRows.ts lets out, a page at a
// time. Each table has its own query, so no argument names a table.
import { v } from "convex/values";
import { query } from "./functions";
import type { Id } from "./_generated/dataModel";
import { createDataContext } from "./data";
import { forbidden, requireUserOrToken } from "./lib/auth";
import { workspaceKey } from "./lib/accessKeys";
import { ciLeaseRow, deployRow, grantRow, runRow } from "./lib/shipToLiveRows";

const args = {
  api_token: v.optional(v.string()),
  team_id: v.id("teams"),
  since: v.number(),
  cursor: v.optional(v.union(v.string(), v.null())),
};
type Args = { api_token?: string; team_id: Id<"teams">; since: number; cursor?: string | null };

/** The furthest back a read goes, whatever `since` says. */
export const WINDOW_MAX_MS = 31 * 86_400_000;
/** The most runs without a workspace key that are counted: that many means at least that many. */
export const KEYLESS_MAX = 200;
/** Runs and deploys carry outputs and file lists that never leave, but are read: a page stops at this many bytes. */
const PAGE_BYTES = 6_000_000;

/** The workspace key of the team asked for, once the caller is proven its member, and where the window starts. */
async function scope(ctx: any, a: Args): Promise<{ key: string; since: number }> {
  const userId = await requireUserOrToken(ctx, a.api_token);
  const { workspaceKey: key } = await createDataContext(ctx, { userId, workspace: "team", team_id: a.team_id });
  // A deleted team resolves to the caller's own workspace; this read was asked for a team.
  if (key !== workspaceKey({ type: "team", teamId: a.team_id })) forbidden("No such team");
  return { key, since: Math.max(a.since, Date.now() - WINDOW_MAX_MS) };
}

const pageOf = (a: Args, numItems: number) => ({ numItems, cursor: a.cursor ?? null, maximumBytesRead: PAGE_BYTES });
const answer = <T, R>(page: { page: T[]; isDone: boolean; continueCursor: string }, row: (r: T) => R | null) => ({
  rows: page.page.map(row).filter((r): r is R => r !== null),
  cursor: page.isDone ? null : page.continueCursor,
});

/**
 * Runs created since `since`, oldest change first: a run that moves while the pages are read comes again later, and the
 * reader keeps its last copy. The first page also counts the runs of the window that carry no workspace key: nobody's
 * team can be read from them, so they are left out.
 */
export const runs = query({
  args,
  handler: async (ctx, a) => {
    const { key, since } = await scope(ctx, a);
    // updated_at starts at created_at and only moves forward, so a run created in the window is in this range.
    const touched = (workspace: string | undefined) => ctx.db.query("workflow_runs")
      .withIndex("by_workspace_updated", (q) => q.eq("workspace", workspace).gte("updated_at", since));
    const page = await touched(key).paginate(pageOf(a, 300));
    const keyless = a.cursor ? null : (await touched(undefined).take(KEYLESS_MAX)).filter((r) => r.created_at >= since).length;
    return { ...answer(page, (r) => (r.created_at >= since ? runRow(r) : null)), without_workspace: keyless };
  },
});

export const grants = query({
  args,
  handler: async (ctx, a) => {
    const { key, since } = await scope(ctx, a);
    return answer(await ctx.db.query("repo_lease_grants")
      .withIndex("by_workspace_granted", (q) => q.eq("workspace", key).gte("granted_at", since))
      .paginate(pageOf(a, 1000)), grantRow);
  },
});

export const ciLeases = query({
  args,
  handler: async (ctx, a) => {
    const { key, since } = await scope(ctx, a);
    return answer(await ctx.db.query("ci_leases")
      .withIndex("by_workspace_queued", (q) => q.eq("workspace", key).gte("queued_at", since))
      .paginate(pageOf(a, 1000)), ciLeaseRow);
  },
});

export const deploys = query({
  args,
  handler: async (ctx, a) => {
    const { key, since } = await scope(ctx, a);
    return answer(await ctx.db.query("deploys")
      .withIndex("by_workspace_created", (q) => q.eq("workspace", key).gte("created_at", since))
      .paginate(pageOf(a, 300)), deployRow);
  },
});
