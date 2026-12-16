// Which CI a Deploy station's send waits on, and a runner's verdict for it (awaitDeploy.ts mainCiAt).
//
// The server decides a target's deploys on the CI its deploy.toml `ci_workflow` names (deployTargetsCi.ts ciOf). The
// station reads the same CI, so the two agree on red and green. A target that names a runner (`runner:codecast-ci`) is
// read from codecast's own records (`cast ci show --json`): a commit GitHub never runs CI on, such as a release's
// version bump pushed with a token that starts no workflow, still has the runner's verdict (ct-111332). GitHub's runs in
// that record decide only a commit the runner has not judged 10 minutes after its push (runnerOrFallback).
import { ciConclusionRed, commitCiState, decidingCi, runnerOrFallback, runnerRowOnMain, RUNNER_MIRROR_WORKFLOW, type CommitCiRun } from "@codecast/shared/contracts/deployTargets";

/**
 * The CI verdict a target's send waits on: a runner by name, the workflow its `ci` step or `ci_workflow` names, or
 * every CI workflow on the commit, never the deploy workflows targets name (`exclude`, deploy.toml `workflow`): a
 * deploy's own run is no verdict on the code.
 */
export type CiGate = { workflow?: string; exclude?: string[]; runner?: string };

export type GateVerdict = { state: "passed" | "failed" | "running" | "none"; red: string[] };

/** The workflow a `ci` step's verdict comes from (`cast line deploy ci --workflow ci.yml`); none means every check. */
export function ciGateOf(ci: string): CiGate {
  const workflow = ci.match(/--workflow[ =](\S+)/)?.[1];
  return workflow ? { workflow } : {};
}

/** The gate a target's `ci_workflow` names, as the server's deciding CI (shared decidingCi); null when it names none. */
export function decidingGate(ciWorkflow: string | null | undefined): CiGate | null {
  const d = decidingCi(ciWorkflow);
  return d ? ("runner" in d ? { runner: d.runner } : { workflow: d.workflow }) : null;
}

/** One run as `cast ci show <sha> --json` lists it. */
export type ShownRun = {
  kind?: string | null;
  name?: string | null;
  run_kind?: string | null;
  /** A workflow run's file (`.github/workflows/ci.yml`). */
  path?: string | null;
  /** A landing run main took as its own verdict (ciLeases.ts adoptLanding). */
  main_verdict_at?: number | null;
  status?: string | null;
  conclusion?: string | null;
  started_at?: number | null;
  jobs?: Array<{ name: string; conclusion?: string | null; counts?: boolean }>;
};

/**
 * The runner's main runs on a commit as the server reads them (deployCiRows): the runner's rows only, and of its landing
 * runs only a passed one main took as its own (shared runnerRowOnMain); the newest run speaks, and one that ended
 * infra or cancelled says nothing. The red jobs are the counted failed jobs of the newest run.
 */
export function runnerVerdict(runs: readonly ShownRun[], runner: string, now = Date.now()): GateVerdict {
  const own = runs.filter((r) => r.kind === "runner" && r.name === runner && runnerRowOnMain(r));
  const asRun = (r: ShownRun): CommitCiRun => ({ name: r.kind === "runner" ? runner : r.name ?? "", status: r.status ?? "", conclusion: r.conclusion ?? null, at: r.started_at ?? 0 });
  // The server's rule (runnerOrFallback): a commit the runner has not judged 10 minutes after its push is GitHub's.
  const github = runs.filter((r) => r.kind === "workflow" && (r.path ?? "").split("/").pop() === RUNNER_MIRROR_WORKFLOW);
  const deciding = runnerOrFallback(own, github, now, asRun);
  const state = commitCiState(deciding.map(asRun));
  if (deciding !== own) return { state, red: state === "failed" ? deciding.filter((r) => r.status === "completed" && ciConclusionRed(r.conclusion)).map((r) => r.name ?? "GitHub CI") : [] };
  if (state !== "failed") return { state, red: [] };
  const newest = own.reduce((a, b) => ((b.started_at ?? 0) >= (a.started_at ?? 0) ? b : a));
  const red = (newest.jobs ?? []).filter((j) => j.counts !== false && ciConclusionRed(j.conclusion)).map((j) => j.name);
  return { state, red: red.length ? red : [runner] };
}

/** A runner's verdict on a commit through `show` (`cast ci show <sha> --json`); unread or unparsable is no verdict yet. */
export async function runnerCiAt(sha: string, runner: string, show?: (sha: string) => Promise<{ code: number; out: string }>): Promise<GateVerdict> {
  const r = show ? await show(sha) : null;
  if (!r || r.code !== 0) return { state: "none", red: [] };
  try {
    const runs = JSON.parse(r.out)?.runs;
    return runnerVerdict(Array.isArray(runs) ? runs : [], runner);
  } catch {
    return { state: "none", red: [] };
  }
}
