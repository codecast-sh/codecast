// Reads how far a change on main has gone toward production (docs/architecture/deploys.md DP16): each target's newest
// deploys, placed on main, through the rule in contracts/deployReach. A leaf, so a query that shows one change (codeChanges.ts)
// reads its reach without loading the deploy modules.
import type { Doc } from "../_generated/dataModel";
import { commitTouchesTarget } from "@codecast/shared/contracts/deployTargets";
import { liveDeployOf } from "@codecast/shared/contracts/deploys";
import { deployHolds, deployReach, type DeployReach, type ReachChange, type ReachDeploy } from "@codecast/shared/contracts/deployReach";
import { commitBySha, targetDeploys } from "./commitOnMain";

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
  note: d.note ?? null,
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
export async function placedWindow(ctx: any, repository: string, t: Doc<"deploy_targets">, placeOf: PlaceOf): Promise<{ docs: Doc<"deploys">[]; placed: ReachDeploy[]; full: boolean }> {
  const newest = await targetDeploys(ctx, t.workspace, t.name, REACH_DEPLOYS);
  const docs = newest.filter((d) => !d.repository || d.repository === repository);
  const live = liveDeployOf(docs);
  const placed: ReachDeploy[] = [];
  for (const d of docs) {
    const unplaced = d.cut_at == null && d.sha && (!live || d.created_at >= live.created_at) && d.status !== "cancelled";
    placed.push(reachDeployOf(d, unplaced ? await placeOf(t.workspace, d.sha!) : null));
  }
  return { docs, placed, full: newest.length >= REACH_DEPLOYS };
}

/** A memoized place on main for the shas of one repository's deploys, each on the main of the deploy's workspace. */
export type PlaceOf = (workspace: string, sha: string) => Promise<number | null>;
export function placesIn(ctx: any, repository: string): PlaceOf {
  const places = new Map<string, Promise<number | null>>();
  return (workspace, sha) => {
    const key = `${workspace} ${sha}`;
    if (!places.has(key)) places.set(key, commitBySha(ctx, workspace, repository, sha).then((c) => c?.main_at ?? null));
    return places.get(key)!;
  };
}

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
        out.push(reachDeployOf(d, d.cut_at == null && d.sha && d.status === "live" ? await placeOf(t.workspace, d.sha) : null));
      }
    }
    targets.push({ target: t.name, deploys: out });
  }
  return deployReach(change, targets, Date.now());
}
