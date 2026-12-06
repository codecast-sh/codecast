// A commit's CI plan for codecast's own runner: ci.yml's jobs for the event (ciWorkflow.ts), joined with what
// .codecast/ci.toml says about each (ciConfig.ts): whether it counts, the OS it needs, a job the runner skips, and a
// job it mirrors by hand. `cast ci run` plans with it as it goes (a job's needs' outputs arrive as they finish); the
// planner tests plan with it statically, standing in for the jobs whose outputs gate the rest.

import type { CiConfig } from "./ciConfig";
import { planWorkflow, workflowTriggers, type JobOs, type JobResult, type PlannedRun, type RunFacts, type Workflow } from "./ciWorkflow";

export type CommitRun = PlannedRun & {
  /** The OS it runs on: ci.toml's, else runs-on's. Null when neither says (the run marks it infra). */
  os: JobOs | null;
  /** ci.toml's reason the runner does not run it. */
  skip?: string;
};

export type CommitPlan = {
  /** False when the workflow does not run for this event at all (a push its path filter leaves out). */
  triggers: boolean;
  why: string;
  jobs: Array<{ job: string; starts: boolean; runs: CommitRun[]; why?: string }>;
};

/** Each started job's runners, with ci.toml's counts, os and skip laid over ci.yml's. */
export function planCommit(
  workflow: Workflow,
  config: CiConfig,
  facts: RunFacts,
  o: { changed: string[] | null; resolve?: (job: string, runs: PlannedRun[]) => { result?: JobResult; outputs?: Record<string, string> } },
): CommitPlan {
  const t = workflowTriggers(workflow, facts.event, { branch: facts.branch, changed: o.changed });
  if (!t.runs) return { triggers: false, why: t.why, jobs: [] };
  const plans = planWorkflow(workflow, facts, o.resolve);
  return {
    triggers: true,
    why: "",
    jobs: plans.map((p) => {
      const c = config.jobs[p.job] ?? {};
      return {
        ...p,
        runs: p.runs.map((r) => ({ ...r, os: c.os ?? r.os, counts: c.counts ?? r.counts, ...(c.skip ? { skip: c.skip } : {}) })),
      };
    }),
  };
}

/** The runners a plan starts on one OS: what one host's run of the commit runs. */
export function runsOn(plan: CommitPlan, os: JobOs): CommitRun[] {
  return plan.jobs.flatMap((j) => j.runs).filter((r) => r.os === os);
}
