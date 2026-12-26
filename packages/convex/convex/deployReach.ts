// How far a merged pull request or a commit on main has gone toward production
// (docs/architecture/deploys.md DP16): per deploy target the change touches,
// live, going out, failed, rolled back or waiting, read from the deploys the
// target recorded. The rule is contracts/deployReach; this reads its inputs.

import { readStopNote } from "./lib/personNaming";
import { v } from "convex/values";
import { query } from "./functions";
import type { Doc } from "./_generated/dataModel";
import { requireUserOrToken } from "./lib/auth";
import { canAccessPullRequest, workspaceGrantsAccess } from "./lib/access";
import { normalizeRepository } from "./lib/gitRefs";
import { withPrParts } from "./lib/prParts";
import { commitBySha, targetDeploys } from "./deployTargetsState";
import { accessibleCommits } from "./commits";
import { commitTouchesTarget } from "@codecast/shared/contracts/deployTargets";
import { liveDeployOf } from "@codecast/shared/contracts/deploys";
import { deployHolds, deployReach, type DeployReach, type ReachChange, type ReachDeploy } from "@codecast/shared/contracts/deployReach";

const REACH_DEPLOYS = 20;
/** How many deploys from a change's place on main are read when the window's are all newer than its first carrier. */
const EARLY_DEPLOYS = 10;
/** A deploy can be recorded a little before main's order stamps its own sha (the push and the webhook race). */
export const EARLY_SLACK_MS = 10 * 60 * 1000;

/** A deploy as reach reads it, with its place on main (`cut`) when the row has none stamped. */
export const reachDeployOf = (d: Doc<"deploys">, cut: number | null = null): ReachDeploy => ({
  short_id: d.short_id,
  status: d.status,
  sha: d.sha ?? null,
  cut_at: d.cut_at ?? cut,
  created_at: d.created_at,
  live_at: d.live_at ?? null,
  finished_at: d.finished_at ?? null,
  url: d.url ?? null,
  note: readStopNote(d.note) ?? null,
});

/**
 * The deploy targets of a repository whose deploys say where a change stands: not retired, readable (`canRead` on
 * the target's workspace), and naming paths unless none of the repository's targets do. A target that names no paths
 * ships "every path" only in a repository whose targets name none: beside targets that say what they ship (Union's
 * production beside its line-profile apps), it says nothing about what a change touches.
 */
export async function reachTargets(ctx: any, canRead: (workspace: string) => Promise<boolean>, repository: string): Promise<Doc<"deploy_targets">[]> {
  const rows: Doc<"deploy_targets">[] = (await ctx.db.query("deploy_targets").withIndex("by_repository_name", (q: any) => q.eq("repository", repository)).take(50))
    .filter((t: Doc<"deploy_targets">) => !t.retired_at);
  const someNamePaths = rows.some((t) => t.paths.length > 0);
  const access = new Map<string, boolean>();
  const out: Doc<"deploy_targets">[] = [];
  for (const t of rows) {
    if (someNamePaths && t.paths.length === 0) continue;
    if (!access.has(t.workspace)) access.set(t.workspace, await canRead(t.workspace));
    if (access.get(t.workspace)) out.push(t);
  }
  return out;
}

/**
 * A target's newest REACH_DEPLOYS deploys of the repository, each placed on main: a deploy is stamped with its place
 * once live; the live one stamped before main ordered its sha, and any newer one still going out or failed, is placed
 * by its sha here, so a rollback is never read by time. `full`: the window read the most it reads (older deploys exist).
 */
export async function placedWindow(ctx: any, repository: string, t: Doc<"deploy_targets">, placeOf: (sha: string) => Promise<number | null>): Promise<{ docs: Doc<"deploys">[]; placed: ReachDeploy[]; full: boolean }> {
  const newest = await targetDeploys(ctx, t.workspace, t.name, REACH_DEPLOYS);
  const docs = newest.filter((d) => !d.repository || d.repository === repository);
  const live = liveDeployOf(docs);
  const placed: ReachDeploy[] = [];
  for (const d of docs) {
    const unplaced = d.cut_at == null && d.sha && (!live || d.created_at >= live.created_at) && d.status !== "cancelled";
    placed.push(reachDeployOf(d, unplaced ? await placeOf(d.sha!) : null));
  }
  return { docs, placed, full: newest.length >= REACH_DEPLOYS };
}

/** A memoized place on main for the shas of one repository's deploys. */
export function placesIn(ctx: any, repository: string): (sha: string) => Promise<number | null> {
  const places = new Map<string, Promise<number | null>>();
  return (sha) => {
    if (!places.has(sha)) places.set(sha, commitBySha(ctx, repository, sha).then((c) => c?.main_at ?? null));
    return places.get(sha)!;
  };
}
const PR_REF = /^([^/\s#@]+\/[^/\s#@]+)#(\d+)$/;
const COMMIT_REF = /^([^/\s#@]+\/[^/\s#@]+)@([0-9a-f]{7,40})$/i;
/** A full sha alone: a run knows the commit it merged but not the repository's name, which the commit's own row carries. */
const BARE_SHA = /^[0-9a-f]{40}$/i;

/**
 * The deploys of each target the change touches, with a place on main for every one that went out after the live one.
 * `canRead` says which workspaces' targets count: the viewer's (a query), or the run's own (deployCarries.liveStoppedRuns).
 */
export async function reachOf(ctx: any, canRead: (workspace: string) => Promise<boolean>, repository: string, change: ReachChange, files: string[] | null): Promise<DeployReach | null> {
  const placeOf = placesIn(ctx, repository);
  const targets: Array<{ target: string; deploys: ReachDeploy[] }> = [];
  for (const t of await reachTargets(ctx, canRead, repository)) {
    if (!commitTouchesTarget(t, files)) continue;
    // Reach reads back to the first live deploy that held the change; an older one only names which deploy took it out.
    const { placed: out, full } = await placedWindow(ctx, repository, t, placeOf);
    // A change that went out more than a window of deploys ago: every live deploy in the window holds it, so the one
    // that first carried it is older. The deploys from the change's place on main on are read too, each placed on
    // main, so the first live one that holds it is named rather than the window's oldest.
    const place = change.main_at ?? change.merged_at;
    const oldestLive = [...out].reverse().find((d) => d.status === "live");
    if (place != null && full && oldestLive && deployHolds(oldestLive, change)) {
      const seen = new Set(out.map((d) => d.short_id));
      const early: Doc<"deploys">[] = await ctx.db
        .query("deploys")
        .withIndex("by_workspace_target_created", (q: any) => q.eq("workspace", t.workspace).eq("target", t.name).gte("created_at", place - EARLY_SLACK_MS))
        .take(EARLY_DEPLOYS);
      for (const d of early) {
        if (seen.has(d.short_id) || (d.repository && d.repository !== repository)) continue;
        out.push(reachDeployOf(d, d.cut_at == null && d.sha && d.status === "live" ? await placeOf(d.sha) : null));
      }
    }
    targets.push({ target: t.name, deploys: out });
  }
  return deployReach(change, targets, Date.now());
}

/**
 * A merged pull request's (`owner/repo#N`) or a main commit's (`owner/repo@sha`) reach: null when it is not on main,
 * the repository declares no deploy targets the viewer can read, or the change touches none of them.
 */
export const get = query({
  args: { ref: v.string() },
  handler: async (ctx, args): Promise<(DeployReach & { _id: string; ref: string }) | null> => {
    const userId = await requireUserOrToken(ctx, undefined);
    const ref = args.ref.trim();
    const pr = PR_REF.exec(ref);
    if (pr) {
      const repository = normalizeRepository(pr[1]!);
      const row: Doc<"pull_requests"> | null = await ctx.db
        .query("pull_requests")
        .withIndex("by_repository_number", (q: any) => q.eq("repository", repository).eq("number", Number(pr[2])))
        .first();
      if (!row || row.state !== "merged" || !(await canAccessPullRequest(ctx, userId, row))) return null;
      const sha = row.merge_commit_sha ?? null;
      const commit = sha ? await commitBySha(ctx, repository, sha) : null;
      const { files: prFiles } = await withPrParts(ctx, row, ["files"]);
      const files = prFiles?.length ? prFiles.map((f) => f.filename) : commit?.files?.map((f) => f.filename) ?? null;
      const reach = await reachOf(ctx, (w) => workspaceGrantsAccess(ctx, userId, w), repository, { sha, main_at: commit?.main_at ?? null, merged_at: row.merged_at ?? null }, files);
      return reach ? { ...reach, _id: ref, ref } : null;
    }
    const c = COMMIT_REF.exec(ref);
    if (c) return commitReach(ctx, userId, ref, c[2]!, normalizeRepository(c[1]!));
    if (BARE_SHA.test(ref)) return commitReach(ctx, userId, ref, ref, null);
    return null;
  },
});

/** The reach of each of a few full shas (a team's landed runs, for their sessions' inbox cards): one subscription for all. */
export const many = query({
  args: { refs: v.array(v.string()) },
  handler: async (ctx, args): Promise<Array<DeployReach & { _id: string; ref: string }>> => {
    const userId = await requireUserOrToken(ctx, undefined);
    // The client asks for at most this many (LANDED_REACH_MAX); a longer ask is cut, and the rest read as unknown.
    const refs = [...new Set(args.refs.map((r) => r.trim()).filter((r) => BARE_SHA.test(r)))].slice(0, 25);
    const out = await Promise.all(refs.map((ref) => commitReach(ctx, userId, ref, ref, null)));
    return out.filter((r): r is DeployReach & { _id: string; ref: string } => !!r);
  },
});

/** A main commit's reach, by a sha prefix in a named repository, or by a full sha in whichever repository main ordered it. */
async function commitReach(ctx: any, userId: any, ref: string, sha: string, repository: string | null): Promise<(DeployReach & { _id: string; ref: string }) | null> {
  const prefix = sha.toLowerCase();
  // Every row of the commit (a session's and the webhook's): readable through any, ordered on main by the one that is.
  const rows: Doc<"commits">[] = (await ctx.db.query("commits").withIndex("by_sha", (q: any) => q.gte("sha", prefix).lt("sha", `${prefix}~`)).take(20))
    .filter((r: Doc<"commits">) => r.sha.startsWith(prefix) && (!repository || !r.repository || normalizeRepository(r.repository) === repository));
  // A commit main never ordered is on a branch: nothing deploys it. A full sha alone may sit on main in more than one
  // repository (a fork beside its upstream): each is tried in turn, through the rows of that repository only.
  const repos = repository ? [repository] : [...new Set(rows.filter((r) => r.main_at != null && r.repository).map((r) => normalizeRepository(r.repository!)))];
  for (const repo of repos) {
    const mine = repository ? rows : rows.filter((r) => r.repository && normalizeRepository(r.repository) === repo);
    const commit = mine.find((r) => r.main_at != null);
    if (!commit || !(await accessibleCommits(ctx, userId, mine)).length) continue;
    const reach = await reachOf(ctx, (w) => workspaceGrantsAccess(ctx, userId, w), repo, { sha: commit.sha, main_at: commit.main_at!, merged_at: commit.main_at! }, commit.files?.map((f) => f.filename) ?? null);
    if (reach) return { ...reach, _id: ref, ref };
  }
  return null;
}
