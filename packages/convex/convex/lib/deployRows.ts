// Plain helpers over deploy rows: the deploy a target runs now, a deploy by its dp-N, id or Actions run, and closing
// the open deploys a newer live one superseded. Kept out of deploys.ts so the dev push and dropped-work modules read
// them without importing an entry module.

import type { Doc } from "../_generated/dataModel";
import { closeCut } from "./deployFinalize";
import { normalizeRepository } from "./gitRefs";
import { mainAtOf, targetDeploys } from "../deployTargetsState";
import { actionsRunKey, DEPLOY_SHORT_ID_RE, liveDeployOf, normalizeDeployTarget, type DeployStatus } from "@codecast/shared/contracts/deploys";

/** A marker reads this many of the workspace's deploys; the live deploy is looked for among this many of the target's. */
export const MARKER_SCAN = 100;

/** The target's current live deploy among `recent`, of the repository when both name one: the one that went live last (liveDeployOf). */
export function liveOf(recent: ReadonlyArray<Doc<"deploys">>, target: string, repository: string | undefined): Doc<"deploys"> | undefined {
  return liveDeployOf(recent, { target, repository });
}

/** The target's latest live deploy, among its newest MARKER_SCAN deploys. */
export async function latestLiveDeploy(ctx: any, workspace: string, target: string, repository?: string): Promise<Doc<"deploys"> | null> {
  const t = normalizeDeployTarget(target);
  if (!t) return null;
  return liveOf(await targetDeploys(ctx, workspace, t, MARKER_SCAN), t, repository ? normalizeRepository(repository) : undefined) ?? null;
}

/** How much earlier than its send's stamp a dispatched run may start: GitHub stamps the run before it answers the dispatch. */
export const DISPATCH_SKEW_MS = 60_000;

export const OPEN: ReadonlySet<DeployStatus> = new Set(["requested", "running"]);

/** A deploy a report or marker may still finish: an open one, or one closed only because a newer deploy went live. */
export const finishable = (d: Pick<Doc<"deploys">, "status" | "superseded_by">) => OPEN.has(d.status) || (d.status === "cancelled" && !!d.superseded_by);

/**
 * What a report of `status` writes on `d`: nothing once it is closed, and, on one a newer deploy superseded, only its
 * own live outcome. Its runner goes on reporting steps and failures (a CLI send a hand-cut release carried waits on a
 * Live that never names it), which must not reopen it to fail it.
 */
export function reportSettles(d: Doc<"deploys">, status: DeployStatus, now: number): Partial<Doc<"deploys">> {
  if (!OPEN.has(d.status) && !(finishable(d) && status === "live")) return {};
  const settled: Partial<Doc<"deploys">> = status === "running" ? { status } : { status, finished_at: now, ...(status === "live" ? { live_at: now } : {}) };
  return d.superseded_by ? { ...settled, superseded_by: undefined } : settled;
}

/**
 * Whether `d` was closed by a newer deploy that sent the commit a marker at `sha` names: an older CLI release that
 * finishes second is carried by the newer one, and reopening it would make two live rows (deploy_live twice).
 */
export async function carriedAt(ctx: any, d: Doc<"deploys">, sha: string | undefined, sameSha: (a?: string | null, b?: string | null) => boolean): Promise<boolean> {
  if (d.status !== "cancelled" || !d.superseded_by || !sha) return false;
  const carrier = await deployByRef(ctx, d.superseded_by);
  return !!carrier?.sha && sameSha(carrier.sha, sha);
}

/** The words a superseded deploy is closed with. */
export const supersededNote = (by: string) => `superseded by ${by}, never reported live`;

/**
 * The open deploys of a live deploy's target asked for before it: a newer deploy went live, so they never will as
 * asked. Closed as cancelled, naming the deploy that superseded them (unless `dry`); returned either way.
 */
export async function closeSuperseded(ctx: any, live: Doc<"deploys">, opts: { dry?: boolean; now?: number } = {}): Promise<Doc<"deploys">[]> {
  if (live.status !== "live") return [];
  const before: Doc<"deploys">[] = await ctx.db
    .query("deploys")
    .withIndex("by_workspace_target_created", (q: any) => q.eq("workspace", live.workspace).eq("target", live.target).lt("created_at", live.created_at))
    .order("desc")
    .take(200);
  const stale = before.filter((d) => OPEN.has(d.status) && (!d.repository || !live.repository || d.repository === live.repository));
  if (!opts.dry) {
    const now = opts.now ?? Date.now();
    for (const d of stale) {
      await closeCut(ctx, d, now, false);
      await ctx.db.patch(d._id, { status: "cancelled", superseded_by: live.short_id, finished_at: now, updated_at: now, note: [supersededNote(live.short_id), d.note].filter(Boolean).join("\n") });
    }
  }
  return stale;
}

/**
 * The open deploy a line-deploy run carries (DP8: the run's goal is its dp-N, and the deploy names the run back),
 * closed as cancelled when the run is stopped. A failed step reports the deploy through the Returned station; a
 * stopped run reaches no station, so without this its deploy reads running for good. A deploy whose Send started a
 * GitHub Actions run stays open: stopping the line-deploy run does not stop that Actions run, and its own marker
 * settles the deploy, live or failed, which a closed deploy would refuse (finishable).
 */
export async function closeDeployOfStoppedRun(ctx: any, run: { _id: unknown; goal_override?: string }, reason: string, now: number, dry = false): Promise<Doc<"deploys"> | null> {
  const ref = run.goal_override?.trim();
  if (!ref || !DEPLOY_SHORT_ID_RE.test(ref)) return null;
  const d = await deployByRef(ctx, ref);
  if (!d || String(d.run_id ?? "") !== String(run._id) || !OPEN.has(d.status) || d.workflow_run) return null;
  if (dry) return d;
  if (await closeCut(ctx, d, now)) return null;
  await ctx.db.patch(d._id, { status: "cancelled", finished_at: now, updated_at: now, note: [`its deploy run was stopped: ${reason}`, d.note].filter(Boolean).join("\n") });
  return d;
}

/** A deploy's url, with the Actions run it names stamped beside it. */
export function urlFields(url: string): Pick<Doc<"deploys">, "url" | "workflow_run"> {
  const run = actionsRunKey(url);
  return { url, ...(run ? { workflow_run: run } : {}) };
}

/** The deploys an Actions run carried (one per target that runs it; normally one). */
export async function deploysOfRun(ctx: any, run: string): Promise<Doc<"deploys">[]> {
  return await ctx.db.query("deploys").withIndex("by_workflow_run", (q: any) => q.eq("workflow_run", run)).take(10);
}

/** A deploy by its dp-N or its id. */
export async function deployByRef(ctx: any, ref: string): Promise<Doc<"deploys"> | null> {
  if (DEPLOY_SHORT_ID_RE.test(ref)) return await ctx.db.query("deploys").withIndex("by_short_id", (q: any) => q.eq("short_id", ref.toLowerCase())).first();
  const id = ctx.db.normalizeId("deploys", ref);
  return id ? await ctx.db.get(id) : null;
}

/**
 * What a marker tries, in order, and the open deploys whose send fell back to their target's GitHub cut (DP13) that the
 * marker's commit finishes. Such a cut builds main's head, not the deploy's own commit, so its live reader's report of a
 * commit at or after its own on main finishes it. Of two such deploys, the one whose cut ran is the one that release
 * came from: the stable sort puts it first. Only a live reader's report counts.
 */
export async function fallbackCuts(ctx: any, recent: Doc<"deploys">[], sha: string | undefined, reader: boolean, target: string, repository: string | undefined): Promise<{ candidates: Doc<"deploys">[]; cutHolds: Set<string> }> {
  const ranCut = (d: Doc<"deploys">) => (reader && d.dispatch?.workflow && (d.workflow_run || d.dispatch.passed_at) ? 1 : 0);
  const candidates = [...recent].sort((a, b) => ranCut(b) - ranCut(a));
  const cutHolds = new Set<string>();
  if (!reader || !sha || !repository) return { candidates, cutHolds };
  for (const d of recent) {
    if (d.target !== target || !d.dispatch?.workflow || !OPEN.has(d.status) || !d.sha) continue;
    const [at, own] = [await mainAtOf(ctx, d.workspace, repository, sha), await mainAtOf(ctx, d.workspace, repository, d.sha)];
    if (at != null && own != null && at >= own) cutHolds.add(d.short_id);
  }
  return { candidates, cutHolds };
}
