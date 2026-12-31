// Every reason `cast flow run` may refuse to start that reading alone can find (ct-116700). The start asks it before it
// makes a task, a branch, a worktree or a run, and `--dry-run` asks the same function, so the two refuse in the same
// words. The steps that act (claimCheckoutRun, claimRunBranch, putChangeInWorktree, pushChangeBranch) still check for
// themselves as they act, since a branch can be taken between the two.
import * as fs from "node:fs";
import * as path from "node:path";
import type { FlowDeps } from "./flowCommand.js";
import type { WorkflowGraph } from "./workflow/types.js";
import type { previewSessionChange } from "./workflow/flowChange.js";
import { runLiveVia } from "./workflow/liveRuns.js";

export type FlowStart = {
  top: string;
  graph: WorkflowGraph;
  /** The branch the run is on: named, a pull request's, or an earlier run's of the task. */
  branch?: string;
  /** The change is a pull request's, whose branch origin already has. */
  pr?: boolean;
  /** The task the run binds to; undefined for one the start makes. */
  task?: string;
  /** The name an earlier run here gave this change's branch and worktree (runNames.ts earlierRunName). */
  runName?: string | null;
  /** The flow takes a change, which the start asks the server for next: whose live run holds it is that answer's. */
  recorded?: boolean;
  /** `task` was named by the caller, so nothing has read it yet. */
  taskNamed?: boolean;
  /** A session's change, as read. */
  preview?: Awaited<ReturnType<typeof previewSessionChange>> | null;
  carryUnpushed?: boolean;
  /** The checkout's own pass: its git directory. */
  checkoutGitDir?: string;
  /** The run goes to this other machine. */
  placedOn?: { device_id: string; name: string } | null;
};

/** What a start that is not refused does to others' trees, and what only starting can find out. */
export type StartOutlook = { will: string[]; unchecked: string[] };

/** Workspace `name`'s worktree and the checkout it was made from, looked for in every checkout of the repository as `cast ws path` does. */
export async function workspaceTree(top: string, name: string): Promise<{ path: string; root: string } | null> {
  const { locateWorkspace } = await import("./workspace/contract.js");
  const { linkedCheckouts } = await import("./workspace/cli.js");
  return locateWorkspace([top, ...linkedCheckouts(top)], name);
}

const same = (a: string, b: string) => fs.realpathSync(a) === fs.realpathSync(b);
const holds = (tree: string, dir: string) => {
  const rel = path.relative(fs.realpathSync(tree), fs.realpathSync(dir));
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
};

/** The server's own answer to a placement, by the rule it places the run with (convex runPlacement.ts), for the agents this graph starts. */
async function askPlacement(starts: WorkflowGraph, reviewId: string | undefined, role: { review_backend?: string | null } | null | undefined, on: { place_device: string; place_origin?: string; here?: true }, cliPost: FlowDeps["cliPost"]) {
  const { graphToPushPayload } = await import("./workflow/runner.js");
  const { landsBranch } = await import("./workflow/originBranch.js");
  const { nodes, serves } = graphToPushPayload(starts);
  return cliPost("/cli/workflow-runs/placement", {
    ...on,
    asker: (await import("./remote/device.js")).deviceId(),
    workflow_name: starts.name,
    // A role's own review backend takes its review station, as `cast workflow run` gives it.
    nodes: nodes.map((n) => ({ type: n.type, agent: n.id === reviewId && role?.review_backend ? String(role.review_backend).toLowerCase() : n.agent, ...(n.machine_slot ? { machine_slot: n.machine_slot } : {}) })),
    ...(serves ? { serves: true } : {}),
    // A flow that lands a branch starts on no machine that said it cannot push there.
    ...(landsBranch(starts) ? { lands: true } : {}),
  }, { throwOnError: true });
}

/** Whether any machine codecast may pick can carry this graph (runDeviceFor's `anywhere`); null for a flow that lands nothing, which stays here. */
export async function askAnywhere(graph: WorkflowGraph, top: string, origin: string, deps: Pick<FlowDeps, "cliPost" | "ownRole">) {
  if (!(await import("./workflow/originBranch.js")).landsBranch(graph)) return null;
  const { factsFor, reviewNodeOf, runGraph } = await import("./workflow/startFacts.js");
  const starts = runGraph(graph, factsFor(graph, top));
  const reviewId = reviewNodeOf(starts);
  return askPlacement(starts, reviewId, reviewId ? await deps.ownRole?.().catch(() => null) : null, { place_device: "any", place_origin: origin }, deps.cliPost);
}

/** Throw why this run would not start, having changed nothing; else what a start would do and what is left unchecked. */
export async function checkFlowStart(s: FlowStart, deps: Pick<FlowDeps, "cliPost" | "ownRole">): Promise<StartOutlook> {
  const will: string[] = [];
  const unchecked: string[] = [];
  const { nothingToFreeze, checkEarlierTree } = await import("./workflow/freezeChecks.js");
  if (s.preview) {
    if (!s.carryUnpushed) {
      const { othersCarriedRefusal } = await import("./workflow/unpushedCommits.js");
      const carried = othersCarriedRefusal(s.preview.unpushed, s.preview.session);
      if (carried) throw new Error(`✗ ${carried}`);
    }
    const nothing = s.branch ? null : nothingToFreeze(s.preview);
    if (nothing) throw new Error(nothing);
  }
  // What `cast workflow run` refuses before it registers the run.
  const { StartFactsError, factsFor, reviewNodeOf, roleStartRefusal, runGraph } = await import("./workflow/startFacts.js");
  let starts: WorkflowGraph;
  let reviewId: string | undefined;
  try {
    starts = runGraph(s.graph, factsFor(s.graph, s.top));
    reviewId = reviewNodeOf(starts);
  } catch (err) {
    throw err instanceof StartFactsError ? new Error(`✗ ${err.message}`) : err;
  }
  const role = reviewId ? await deps.ownRole?.().catch(() => null) : null;
  const refusedRole = roleStartRefusal(role, reviewId);
  if (refusedRole) throw new Error(refusedRole);
  if (s.task && s.taskNamed && !(await deps.cliPost("/cli/work/get", { short_id: s.task }))) throw new Error(`Task not found: ${s.task}`);

  // Codecast's own choice (ANY_MACHINE) was this same question, asked with this graph a moment ago.
  if (s.placedOn && s.placedOn.device_id !== "any") {
    const { originOf } = await import("./workflow/placedChange.js");
    const place = await askPlacement(starts, reviewId, role, { place_device: s.placedOn.device_id, place_origin: originOf(s.top) ?? undefined }, deps.cliPost);
    if (place?.refusal) throw new Error(`✗ The run cannot start on ${s.placedOn.name}: ${place.refusal}`);
    if (place?.push_unknown) unchecked.push(`whether ${s.placedOn.name} can push to this repository: not known, since it has not said yet`);
  } else if (!s.placedOn && (await import("./workflow/originBranch.js")).landsBranch(starts)) {
    const { originOf } = await import("./workflow/placedChange.js");
    const origin = originOf(s.top);
    // The server asks itself again as it makes the run, so a question it did not answer stops nothing here.
    const here = origin ? await askPlacement(starts, reviewId, role, { place_device: (await import("./remote/device.js")).deviceId(), place_origin: origin, here: true }, deps.cliPost).catch(() => ({ push_unknown: true })) : null;
    if (here?.refusal) throw new Error(`✗ The run cannot start here: ${here.refusal}`);
    if (here?.push_unknown) unchecked.push("whether this machine can push to this repository: not known");
  }

  if (s.checkoutGitDir) {
    const { checkoutRunRefusal } = await import("./workflow/checkoutRunHold.js");
    const held = await checkoutRunRefusal(s.checkoutGitDir, runLiveVia(deps.cliPost));
    if (held) throw new Error(held);
  }

  const { runSlug } = await import("./workflow/runNames.js");
  const { checkRunBranchVia, earlierRunTree, uncommitted } = await import("./workflow/runBranch.js");
  // A change or task not made yet has no branch or tree of its own.
  const worktree = s.runName ?? (s.task ? runSlug(s.graph, { task_id: s.task }, "run") : null);
  const onto = s.branch ?? (worktree ? `codecast/${worktree}` : null);
  const hasChange = !!(s.branch || s.preview || s.checkoutGitDir);
  // The worktree an earlier run of this change made, which this run takes over (a placed run's is on its own machine).
  const tree = worktree ? await workspaceTree(s.top, worktree) : null;
  const takesOver = tree && hasChange && !s.placedOn ? tree : null;
  const holder = onto ? await checkRunBranchVia(s.top, worktree, onto, { task: s.task, byChange: s.recorded, rewrites: !s.branch, runsOwn: takesOver?.path }, deps.cliPost) : null;
  // The start takes that worktree over only from the checkout it was made from (`cast ws acquire` looks in no other), and
  // from inside it would detach it, or find this very command at work there: either way it would refuse, partway.
  if (takesOver) {
    const inside = holds(takesOver.path, process.cwd());
    const { gitTry } = await import("./wipSnapshot.js");
    const elsewhere = !same(takesOver.root, s.top) && (await gitTry(takesOver.path, ["symbolic-ref", "--quiet", "--short", "HEAD"])) === onto;
    if (inside || elsewhere) {
      throw new Error(`${takesOver.path} is the worktree an earlier run of this change made, which the run takes over, and this command runs ${inside ? "inside it" : "in another checkout"}: run it again from ${takesOver.root}`);
    }
  }
  if (holder && "detach" in holder) will.push(`detach your worktree ${holder.tree} from ${onto} at the same commit`);
  else if (holder) {
    will.push(`release worktree ${holder.release}, which an ended run left holding ${onto}`);
    unchecked.push("whether the server can list every live run on this machine, which releasing a worktree asks");
  }

  const earlier = worktree ? earlierRunTree(tree?.path ?? "", hasChange && !s.placedOn ? onto : null) : null;
  // A named branch's own commit; a session's change is frozen into a new one only once the run starts.
  let tip: string | null = null;
  if (s.branch) {
    const { gitTry } = await import("./wipSnapshot.js");
    const { landsBranch, nothingBeyondMain, originCommit, originHas, startsFromOrigin } = await import("./workflow/originBranch.js");
    tip = await gitTry(s.top, ["rev-parse", "--verify", "--quiet", `refs/heads/${s.branch}`]);
    if (!tip && !(await originHas(s.top, s.branch))) throw new Error(`No branch ${s.branch} here or on origin`);
    if (landsBranch(s.graph)) {
      // The commit the run starts from: origin's when this checkout has none or a superseded one (branchHead), and
      // always for a pull request placed on another machine, which fetches it from origin.
      const remote = await originCommit(s.top, s.branch);
      const fromOrigin = remote && (!tip || (s.pr && s.placedOn) || (await startsFromOrigin(s.top, s.branch, tip, remote, holder?.tree ?? earlier)));
      const from = fromOrigin ? remote : tip;
      const nothing = from ? await nothingBeyondMain(s.top, s.branch, from) : null;
      if (nothing) throw new Error(nothing);
    }
  }
  if (s.placedOn) {
    if (s.branch && !s.pr) {
      const { pushRefusalOf } = await import("./workflow/placedChange.js");
      const refusal = await pushRefusalOf(s.top, s.branch, holder?.tree ?? earlier);
      if (refusal) throw new Error(refusal);
    }
    if (hasChange && !s.pr) unchecked.push("whether origin takes the push of the change's branch");
    unchecked.push(`${s.placedOn.name}'s own checkout: whether a worktree there holds the branch`);
  } else if (earlier && worktree && hasChange) {
    const { runHandsVia } = await import("./lineTrialBranch.js");
    const aside = await checkEarlierTree(worktree, earlier, onto!, tip ? [tip] : [], s.task ?? worktree, tree!.root, runHandsVia((route, body) => deps.cliPost(route, body)));
    if (aside) {
      const left = uncommitted(earlier);
      will.push(`release the earlier run's worktree ${earlier}${aside.on ? ` from ${aside.on}` : ", which is on no branch and holds nothing of its own"}${left ? `, committing there what it left uncommitted (${left})` : ""}`);
      if (aside.busy.length) unchecked.push(`whether what runs in the earlier run's worktree ${earlier} stops: ${aside.busy.slice(0, 5).join(", ")}`);
    }
  }
  if (!s.task) unchecked.push(s.recorded ? "whether the server records the change, and a task where the run needs one" : "whether a task can be made for the change");
  if (!s.branch && hasChange) unchecked.push("whether the change can be committed onto its branch");
  if (hasChange) unchecked.push("whether the run's worktree can be made and its setup passes");
  unchecked.push("whether the server takes the run (its machine's room, the team's live flow)");
  return { will, unchecked };
}
