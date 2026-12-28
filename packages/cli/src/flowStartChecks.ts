// Every reason `cast flow run` may refuse to start that reading alone can find (ct-116700). The start asks it before it
// makes a task, a branch, a worktree or a run, and `--dry-run` asks the same function, so the two refuse in the same
// words. The steps that act (claimCheckoutRun, claimRunBranch, putChangeInWorktree, pushChangeBranch) still check for
// themselves as they act, since a branch can be taken between the two.
import * as fs from "node:fs";
import * as path from "node:path";
import type { FlowDeps } from "./flowCommand.js";
import type { WorkflowGraph } from "./workflow/types.js";
import type { previewSessionChange } from "./workflow/flowChange.js";

export type FlowStart = {
  top: string;
  graph: WorkflowGraph;
  /** The branch the run is on: named, a pull request's, or an earlier run's of the task. */
  branch?: string;
  /** The change is a pull request's, whose branch origin already has. */
  pr?: boolean;
  /** The task the run binds to; undefined for one the start makes. */
  task?: string;
  /** `task` was named by the caller, so nothing has read it yet. */
  taskNamed?: boolean;
  /** A session's change, as read. */
  preview?: Awaited<ReturnType<typeof previewSessionChange>> | null;
  carryUnpushed?: boolean;
  /** The checkout's own pass: its git directory. */
  checkoutGitDir?: string;
  /** The run goes to this other machine. */
  placedOn?: Placement | null;
  /** No machine was named and the change can go elsewhere: this machine's id, asked for its room like a named one. */
  here?: string;
  /** Start on the named machine though it is full. */
  insist?: boolean;
};

/** Where a run is handed to: `device_id` is what was asked for (a machine, or auto), `name` the machine the server chose. */
export type Placement = { device_id: string; name: string; from: string };

/** What a start that is not refused does to others' trees, and what only starting can find out. */
export type StartOutlook = {
  will: string[];
  unchecked: string[];
  /** The machine the run is handed to, null for this one: this one full sends it elsewhere. */
  placedOn: Placement | null;
  /** The server's line about the choice, or about the wait for room. */
  note?: string;
};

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

/** Whether a run is pending, running or paused, for the checkout's hold; null when that cannot be read. */
export const runLiveVia = (deps: Pick<FlowDeps, "cliPost">) => async (runId: string): Promise<boolean | null> => {
  const read = await deps.cliPost("/cli/workflow-runs/list", { run_id: runId, limit: 1, slim: true }).catch(() => null);
  return Array.isArray(read?.runs) ? ["pending", "running", "paused"].includes(String(read.runs[0]?.status ?? "")) : null;
};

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

  let placedOn = s.placedOn ?? null;
  let note: string | undefined;
  const target = placedOn?.device_id ?? s.here;
  if (target) {
    // The server's own answer, by the rule it places the run with (convex runPlacement.ts).
    const { graphToPushPayload } = await import("./workflow/runner.js");
    const { originOf } = await import("./workflow/placedChange.js");
    const { deviceId } = await import("./remote/device.js");
    const { nodes, serves } = graphToPushPayload(starts);
    const asked = deps.cliPost("/cli/workflow-runs/placement", {
      place_device: target,
      place_origin: originOf(s.top) ?? undefined,
      run_on_device: deviceId(),
      project_path: s.top,
      workflow_name: starts.name,
      // A role's own review backend takes its review station, as `cast workflow run` gives it.
      nodes: nodes.map((n) => ({ type: n.type, agent: n.id === reviewId && role?.review_backend ? String(role.review_backend).toLowerCase() : n.agent })),
      ...(serves ? { serves: true } : {}),
      ...(s.insist ? { insist: true } : {}),
    });
    // For this machine the answer only says where there is more room: what refuses it, the start itself says, since a
    // problem's run may go to its line's machines instead.
    const place = await (placedOn ? asked : asked.catch(() => null));
    if (place?.refusal && placedOn) throw new Error(`✗ The run cannot start on ${placedOn.name}: ${place.refusal}`);
    note = place?.waits ?? place?.note;
    if (placedOn) placedOn = { ...placedOn, name: place?.name ?? placedOn.name };
    else if (place?.waits || (place?.device && place.device !== target)) placedOn = { device_id: target, name: place.name ?? "a machine with room", from: "this one is full" };
  }

  if (s.checkoutGitDir) {
    const { checkoutRunRefusal } = await import("./workflow/checkoutRunHold.js");
    const held = await checkoutRunRefusal(s.checkoutGitDir, runLiveVia(deps));
    if (held) throw new Error(held);
  }

  const { runSlug } = await import("./workflow/runner.js");
  const { checkRunBranchVia, earlierRunTree, uncommitted } = await import("./workflow/runBranch.js");
  // A task not made yet has no branch or tree of its own.
  const worktree = s.task ? runSlug(s.graph, { task_id: s.task }, "run") : null;
  const onto = s.branch ?? (worktree ? `codecast/${worktree}` : null);
  const hasChange = !!(s.branch || s.preview || s.checkoutGitDir);
  // The worktree an earlier run of this change made, which this run takes over (a placed run's is on its own machine).
  const tree = worktree ? await workspaceTree(s.top, worktree) : null;
  const takesOver = tree && hasChange && !placedOn ? tree : null;
  const holder = onto ? await checkRunBranchVia(s.top, worktree, onto, { task: s.task, rewrites: !s.branch, runsOwn: takesOver?.path }, deps.cliPost) : null;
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

  const earlier = worktree ? earlierRunTree(tree?.path ?? "", hasChange && !placedOn ? onto : null) : null;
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
      const fromOrigin = remote && (!tip || (s.pr && placedOn) || (await startsFromOrigin(s.top, s.branch, tip, remote, holder?.tree ?? earlier)));
      const from = fromOrigin ? remote : tip;
      const nothing = from ? await nothingBeyondMain(s.top, s.branch, from) : null;
      if (nothing) throw new Error(nothing);
    }
  }
  if (placedOn) {
    if (s.branch && !s.pr) {
      const { pushRefusalOf } = await import("./workflow/placedChange.js");
      const refusal = await pushRefusalOf(s.top, s.branch, holder?.tree ?? earlier);
      if (refusal) throw new Error(refusal);
    }
    if (hasChange && !s.pr) unchecked.push("whether origin takes the push of the change's branch");
    unchecked.push(`${placedOn.name}'s own checkout: whether a worktree there holds the branch`);
  } else if (earlier && worktree && hasChange) {
    const { runHandsVia } = await import("./lineTrialBranch.js");
    const aside = await checkEarlierTree(worktree, earlier, onto!, tip ? [tip] : [], runHandsVia((route, body) => deps.cliPost(route, body)));
    if (aside) {
      const left = uncommitted(earlier);
      will.push(`release the earlier run's worktree ${earlier}${aside.on ? ` from ${aside.on}` : ", which is on no branch and holds nothing of its own"}${left ? `, committing there what it left uncommitted (${left})` : ""}`);
      if (aside.busy.length) unchecked.push(`whether what runs in the earlier run's worktree ${earlier} stops: ${aside.busy.slice(0, 5).join(", ")}`);
    }
  }
  if (!s.task) unchecked.push("whether a task can be made for the change");
  if (!s.branch && hasChange) unchecked.push("whether the change can be committed onto its branch");
  if (hasChange) unchecked.push("whether the run's worktree can be made and its setup passes");
  unchecked.push("whether the server takes the run (its machine's room, the team's live flow)");
  return { will, unchecked, placedOn, ...(note ? { note } : {}) };
}
