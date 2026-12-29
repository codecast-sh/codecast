// Red main from codecast's own CI pool (docs/architecture/main-red.md): the pool's verdicts on the default branch become
// main_ci_runs rows and are settled by mainRed.ts's rules, so red main sees the branch when GitHub runs no CI on it.
import { v } from "convex/values";
import { internalAction, internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { normalizeRepository } from "./lib/gitRefs";
import { siteUrl } from "./lib/siteUrl";
import { commitBySha } from "./deployTargetsState";
import type { CiRun } from "./ingest";
import { RUNNER_MIRROR_WORKFLOW } from "@codecast/shared/contracts/deployTargets";
import { failureValidator, jobValidator } from "./lib/mainRedValidators";
import { NOT_RUN, RECHECK_MS, jobFailed, kept, loseRun, mainRedRepos, tokenFor, workflowFile } from "./mainRed";

const MINUTE = 60_000;

/** A pool run's jobs as red main reads them: a matrix leg is `<job id>.<leg>` (cli ciRun). */
type RunnerJobs = NonNullable<Doc<"commit_ci">["jobs"]>;

/**
 * The pool's finished verdict on a default-branch commit (ciVerdicts.record, ciLeases.adoptLanding), judged beside
 * GitHub's runs, so red main sees the branch when GitHub runs no CI on it. Only where a deploy target of the workspace
 * names the runner as its CI. A commit judged red by both is one culprit (raiseOrMerge). A red is placed as it stands,
 * `reran: false`: a pool run cannot rerun only its failed jobs, and one that waited for the next main run to confirm it
 * could wait forever, since nothing lands on a red main but its fix.
 */
export async function noteRunnerMainRun(ctx: any, ci: Omit<CiRun, "team_id">, jobs: RunnerJobs, team: Id<"teams">): Promise<boolean> {
  const repository = normalizeRepository(ci.repository);
  if (!repository || !ci.run_id || !ci.sha || !mainRedRepos().has(repository)) return false;
  const workspace = `team:${team}`;
  const targets: Doc<"deploy_targets">[] = await ctx.db.query("deploy_targets").withIndex("by_repository_name", (q: any) => q.eq("repository", repository)).take(50);
  if (!targets.some((t) => !t.retired_at && t.workspace === workspace && t.ci_workflow === `runner:${ci.workflow}`)) return false;
  const seen = await ctx.db.query("main_ci_runs").withIndex("by_repository_run", (q: any) => q.eq("repository", repository).eq("run_id", ci.run_id)).first();
  if (seen) return false;
  const now = Date.now();
  const sha = ci.sha.toLowerCase();
  const run = await ctx.db.insert("main_ci_runs", {
    workspace, team_id: team, repository, branch: ci.branch ?? "main", workflow: ci.workflow, path: `.github/workflows/${RUNNER_MIRROR_WORKFLOW}`,
    run_id: ci.run_id, attempt: 1, sha, seq: (await commitBySha(ctx, workspace, repository, sha))?.main_at ?? ci.at,
    url: `${siteUrl()}/ci/${repository}/${sha}`, runner: true, state: "judging", jobs: [], failed: [], failing: [], at: ci.at, updated_at: now,
  });
  const ran = jobs.filter((j) => j.counts && !NOT_RUN.has(j.conclusion));
  const judging = {
    run, ok: ci.ok, jobs: ran.map((j) => ({ name: j.name, ok: !jobFailed(j.conclusion) })), failing: kept(ran.filter((j) => jobFailed(j.conclusion)).flatMap((j) => j.failing)),
  };
  // Judged now, and again if that judge died: a run already settled is left alone. One still unjudged after that is lost.
  for (const after of [0, 5 * MINUTE, 20 * MINUTE]) await ctx.scheduler.runAfter(after, internal.mainRedRunner.judgeRunner, judging);
  await ctx.scheduler.runAfter(RECHECK_MS, internal.mainRedRunner.loseUnjudged, { run });
  return true;
}

/** Settle a pool run: which failed jobs only aggregate others is the workflow file's to say, so this reads it. */
export const judgeRunner = internalAction({
  args: { run: v.id("main_ci_runs"), ok: v.boolean(), jobs: v.array(jobValidator), failing: v.array(failureValidator) },
  handler: async (ctx, args): Promise<string> => {
    const row: Doc<"main_ci_runs"> | null = await ctx.runQuery(internal.mainRed.runRow, { run: args.run });
    if (!row || row.state !== "judging") return "stale";
    const red = args.jobs.filter((j) => !j.ok).map((j) => j.name);
    let file: Awaited<ReturnType<typeof workflowFile>> = null;
    if (red.length > 1) {
      // Without the file every failed job counts as its own: a wider culprit, never a missed one.
      const auth = await tokenFor(ctx, row).catch(() => null);
      file = auth ? await workflowFile(auth.token, row).catch(() => null) : null;
    }
    const idOf = (name: string) => name.split(".")[0]!;
    const redIds = new Set(red.map(idOf));
    const aggregates = new Set((file ?? []).filter((j) => redIds.has(j.id) && j.needs.some((n) => n !== j.id && redIds.has(n))).map((j) => j.id));
    const own = red.filter((name) => !aggregates.has(idOf(name)));
    const failed = args.ok ? [] : own.length ? own : [row.workflow];
    const named = args.failing.filter((f) => failed.some((name) => idOf(name) === idOf(f.job)));
    const failing = args.ok ? [] : named.length ? named : [{ job: failed[0]!, test: null, assertion: null, file: null, line: null, excerpt: `${row.workflow} ended red: ${row.url ?? row.sha}` }];
    return await ctx.runMutation(internal.mainRed.settle, { run: row._id, attempt: row.attempt, verdict: args.ok ? "green" : "red", jobs: args.jobs, failed, failing, reran: false });
  },
});

/** A pool run no judge settled: no verdict will come, so it holds nothing (mainRed `lost`). */
export const loseUnjudged = internalMutation({
  args: { run: v.id("main_ci_runs") },
  handler: async (ctx, args): Promise<void> => {
    const row = await ctx.db.get(args.run);
    if (row?.state === "judging") await loseRun(ctx, row, Date.now());
  },
});
