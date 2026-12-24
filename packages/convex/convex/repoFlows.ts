// A repository's own flows as its people's machines report them (shared/contracts/repoFlows.ts), in two tables. A
// checkout reports what it holds at session start (cli workflow/repoFlowsReport.ts) only when its flows changed
// (checkout_flows): the web's Ship picker reads the row of the session's checkout and puts its flows ahead of the
// shipped ones of the same slug, because that is what `cast flow run` runs there. A clone also reports what the
// repository's default branch holds (repository_flows): what a workspace's Flows page shows for that repository, and
// what a session in an unreported checkout falls back to, however far behind main any one checkout is.
import { mutation, query } from "./functions";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import { isTeamMember, resolveTeamForPath } from "./privacy";
import { normalizeRepository } from "./lib/gitRefs";
import type { Id } from "./_generated/dataModel";

const repoFlowValidator = v.object({
  slug: v.string(),
  name: v.string(),
  kind: v.union(v.literal("line"), v.literal("segment")),
  label: v.string(),
  description: v.union(v.string(), v.null()),
  takes: v.array(v.string()),
  nodes: v.array(v.any()),
  edges: v.array(v.object({ from: v.string(), to: v.string(), label: v.optional(v.string()), condition: v.optional(v.string()) })),
  // A shipped flow with its start decided in that checkout (shared/contracts/repoFlows.ts).
  decided_from: v.optional(v.string()),
  base: v.optional(v.string()),
  facts: v.optional(v.record(v.string(), v.string())),
});

/** How many flows one checkout may report: a `.codecast/flows` holds a few. */
const MAX_FLOWS = 40;
/** A checkout not reported for this long is gone (a removed worktree): a report from its repository drops its row.
 *  A live checkout reports at least daily (repoFlowsReport.ts RESEND_MS). A repository's default branch nobody has
 *  reported for as long is no longer worked in, and is read no more. */
const STALE_MS = 14 * 24 * 60 * 60 * 1000;
/** A default branch row nobody has reported for this long holds no place against an older report. Shorter than
 *  STALE_MS by more than the day between two reports, so the repository never leaves the page while anyone works in it. */
const HOLDS_MS = STALE_MS - 2 * 24 * 60 * 60 * 1000;
/** Repositories a workspace shows at most, and how many of one's newest checkout reports are read for one with flows. */
const MAX_REPOSITORIES = 60;
const NEWEST_REPORTS = 5;
/** Checkout reports the workspace's read may go through for repositories no clone has reported a default branch of: a
 *  report can be 100 KB, and one query reads at most 16 MB. */
const FALLBACK_READS = 40;

const reportArgs = { api_token: v.string(), root: v.string(), repository: v.string(), hash: v.string(), flows: v.array(repoFlowValidator) };
const refusalOf = (a: { root: string; repository: string; flows: unknown[] }) =>
  !a.root.trim() || !a.repository.trim() ? { error: "No checkout" } : a.flows.length > MAX_FLOWS ? { error: `A checkout reports at most ${MAX_FLOWS} flows` } : null;

/** `/cli/repo-flows/report`: replace the reporter's flows for one checkout, an empty list included. */
export const report = mutation({
  args: reportArgs,
  handler: async (ctx, { api_token, root, repository, hash, flows }) => {
    const auth = await verifyApiToken(ctx, api_token);
    if (!auth) return { error: "Unauthorized" };
    const refusal = refusalOf({ root, repository, flows });
    if (refusal) return refusal;
    const now = Date.now();
    const stale = await ctx.db
      .query("checkout_flows")
      .withIndex("by_user_repository_updated", (q) => q.eq("user_id", auth.userId).eq("repository", repository).lt("updated_at", now - STALE_MS))
      .take(20);
    for (const r of stale) if (r.root !== root) await ctx.db.delete(r._id);
    const row = await ctx.db.query("checkout_flows").withIndex("by_user_root", (q) => q.eq("user_id", auth.userId).eq("root", root)).first();
    // A checkout with no flows keeps its row, with none: it runs the shipped flows, never another worktree's.
    // An unchanged report still says the checkout is alive (the CLI sends one a day), so it outlives the prune above.
    if (row?.hash === hash) {
      await ctx.db.patch(row._id, { updated_at: now });
      return { ok: true, unchanged: true };
    }
    if (row) await ctx.db.patch(row._id, { repository, hash, flows, updated_at: now });
    else await ctx.db.insert("checkout_flows", { user_id: auth.userId, root, repository, hash, flows, updated_at: now });
    return { ok: true };
  },
});

/** Where a person's checkout belongs, by their folder rules, as a session there would (privacy.ts resolveTeamForPath):
 *  its team when they are in it, and whether that rule shares it. */
async function placeOf(ctx: { db: any }, userId: Id<"users">, root: string, repository: string): Promise<{ team: Id<"teams"> | null; shared: boolean }> {
  const rules = await ctx.db.query("directory_team_mappings").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const { teamId, isPrivate } = resolveTeamForPath(rules, root, undefined, undefined, repository);
  return teamId && (await isTeamMember(ctx as any, userId, teamId)) ? { team: teamId, shared: !isPrivate } : { team: null, shared: false };
}

/** Who may read what a clone in that place reports: its team when its rule shares it, else its person. */
const workspaceOf = (place: { team: Id<"teams"> | null; shared: boolean }, userId: Id<"users">) => (place.team && place.shared ? `team:${place.team}` : `user:${userId}`);

/** Where a stored default branch row's author's rules put its repository now: a row stands in a team only while the
 *  person whose clone wrote it still shares it there. */
const placeOfRow = (ctx: { db: any }, r: { user_id: Id<"users">; root: string; repository: string }) => placeOf(ctx, r.user_id, r.root, r.repository);
const sharedIn = async (ctx: { db: any }, r: { user_id: Id<"users">; root: string; repository: string }, team: Id<"teams">) => {
  const place = await placeOfRow(ctx, r);
  return place.shared && String(place.team) === String(team);
};

/**
 * `/cli/repo-flows/default-branch`: the flows a repository's default branch holds. One row per workspace that may read
 * it and repository, whoever reports: the team's when the reporter's folder rule shares the checkout, else their own.
 * The newest commit stands (of two made in one second, the one further along the branch), so a clone that has not
 * fetched never puts an old flow back.
 */
export const reportDefaultBranch = mutation({
  args: { ...reportArgs, committed_at: v.number(), position: v.number() },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    const refusal = refusalOf(args);
    if (refusal) return refusal;
    const now = Date.now();
    const repository = normalizeRepository(args.repository);
    // A commit dated ahead of the clock would hold its place against every later one.
    const committed_at = Math.min(args.committed_at, now);
    const place = await placeOf(ctx, auth.userId, args.root, repository);
    const { team, shared } = place;
    const workspace = workspaceOf(place, auth.userId);
    // What this person reported of it goes from where their rules no longer put the clone that reported it. Another
    // clone of theirs, shared or private under its own rule, keeps its row.
    const mine = await ctx.db.query("repository_flows").withIndex("by_user", (q) => q.eq("user_id", auth.userId).eq("repository", repository)).take(10);
    for (const r of mine) if (r.workspace !== workspace && workspaceOf(await placeOf(ctx, auth.userId, r.root, repository), auth.userId) !== r.workspace) await ctx.db.delete(r._id);
    const row = await ctx.db.query("repository_flows").withIndex("by_workspace_repository", (q) => q.eq("workspace", workspace).eq("repository", repository)).first();
    const next = { user_id: auth.userId, root: args.root, hash: args.hash, flows: args.flows, committed_at, position: args.position, updated_at: now };
    if (!row) {
      await ctx.db.insert("repository_flows", { ...next, workspace, repository });
      return { ok: true };
    }
    const older = committed_at < row.committed_at || (committed_at === row.committed_at && args.position < row.position);
    // Nor does a row its author no longer shares, against one who does.
    if (older && now - row.updated_at < HOLDS_MS && (!team || !shared || (await sharedIn(ctx, row, team)))) return { ok: true, older: true };
    await ctx.db.patch(row._id, next);
    return { ok: true };
  },
});

type FlowsRow = { root: string; repository: string; flows: any[]; updated_at: number };
/** A repository's flows as its default branch holds them, one per workspace: `root` names no checkout. */
const mainRow = (space: string, r: { repository: string; flows: any[]; updated_at: number }) =>
  ({ _id: `main:${space}:${r.repository}`, root: `main:${r.repository}`, repository: r.repository, space, flows: r.flows, updated_at: r.updated_at });
const checkoutRow = (r: FlowsRow & { _id: unknown }) => ({ _id: r._id, root: r.root, repository: r.repository, flows: r.flows, updated_at: r.updated_at });

/** The default branch rows a viewer reads for a workspace, the newest commit of each repository: the ones a team's
 *  members share with it, and the viewer's own whose folder rules file them there, shared or not. `reported` takes every repository the viewer has
 *  a row of, filed anywhere. */
async function mainRowsOf(ctx: { db: any }, userId: Id<"users">, team: Id<"teams"> | null, repository?: string, reported = new Set<string>()): Promise<any[]> {
  const fresh = (r: any) => r.updated_at > Date.now() - STALE_MS;
  const inTeam: any[] = team ? await ctx.db.query("repository_flows").withIndex("by_workspace_repository", (q: any) => (repository ? q.eq("workspace", `team:${team}`).eq("repository", repository) : q.eq("workspace", `team:${team}`))).take(MAX_REPOSITORIES) : [];
  const own: any[] = await ctx.db.query("repository_flows").withIndex("by_user", (q: any) => (repository ? q.eq("user_id", userId).eq("repository", repository) : q.eq("user_id", userId))).take(MAX_REPOSITORIES);
  for (const r of own) reported.add(r.repository);
  const newest = new Map<string, any>();
  const take = (r: any) => { const had = newest.get(r.repository); if (!had || r.committed_at > had.committed_at) newest.set(r.repository, r); };
  for (const r of inTeam.filter(fresh)) if (await sharedIn(ctx, r, team!)) take(r);
  for (const r of own.filter(fresh)) if (String((await placeOfRow(ctx, r)).team ?? "") === String(team ?? "")) take(r);
  return [...newest.values()];
}

/** The viewer's report for one checkout, else what its repository's default branch holds, else the repository's newest
 *  report; at most one row. */
export const forCheckout = query({
  args: { root: v.union(v.string(), v.null()), repository: v.union(v.string(), v.null()) },
  handler: async (ctx, { root, repository }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const own = root ? await ctx.db.query("checkout_flows").withIndex("by_user_root", (q) => q.eq("user_id", userId).eq("root", root)).first() : null;
    if (own) return [checkoutRow(own)];
    if (!repository) return [];
    const { team } = await placeOf(ctx, userId, root ?? "", normalizeRepository(repository));
    const [main] = await mainRowsOf(ctx, userId, team, normalizeRepository(repository));
    if (main) return [mainRow(team ? `team:${team}` : `user:${userId}`, main)];
    const newest = await ctx.db.query("checkout_flows").withIndex("by_user_repository_updated", (q) => q.eq("user_id", userId).eq("repository", repository)).order("desc").first();
    return newest ? [checkoutRow(newest)] : [];
  },
});

/**
 * The own flows of every repository of a workspace (the active team's, or the viewer's personal one), one row each as
 * its default branch holds them. A repository of the viewer's whose default branch no machine has reported yet (a CLI
 * from before it) is read from their newest checkout report that has flows. Each row is whole, as forCheckout answers
 * the same row: the shipped flows a repository only cuts are in it, and the reader leaves them out of a library.
 */
export const forWorkspace = query({
  args: { team_id: v.optional(v.id("teams")) },
  handler: async (ctx, { team_id }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId || (team_id && !(await isTeamMember(ctx as any, userId, team_id)))) return [];
    const space = team_id ? `team:${team_id}` : `user:${userId}`;
    const covered = new Set<string>();
    const main = await mainRowsOf(ctx, userId, team_id ?? null, undefined, covered);
    for (const r of main) covered.add(r.repository);
    const standIns: Array<ReturnType<typeof mainRow> & { stand_in: true }> = [];
    // Between the repositories already answered, one row names the next one.
    const known = [...covered].sort();
    let reads = 0;
    for (let i = 0; i <= known.length; i++) {
      let after = i ? known[i - 1] : "";
      while (reads < FALLBACK_READS) {
        reads++;
        const next = await ctx.db.query("checkout_flows").withIndex("by_user_repository_updated", (q) => {
          const from = q.eq("user_id", userId).gt("repository", after);
          return i < known.length ? from.lt("repository", known[i]) : from;
        }).first();
        if (!next) break;
        after = next.repository;
        const { team } = await placeOf(ctx, userId, next.root, after);
        if (String(team ?? "") !== String(team_id ?? "")) continue;
        const newest = await ctx.db.query("checkout_flows").withIndex("by_user_repository_updated", (q) => q.eq("user_id", userId).eq("repository", next.repository)).order("desc").take(NEWEST_REPORTS);
        reads += newest.length;
        const row = newest.find((r) => r.flows.some((f) => !f.decided_from));
        if (row) standIns.push({ ...mainRow(space, row), _id: `newest:${space}:${row.repository}`, stand_in: true });
      }
    }
    return [...main.map((r) => mainRow(space, r)), ...standIns];
  },
});
