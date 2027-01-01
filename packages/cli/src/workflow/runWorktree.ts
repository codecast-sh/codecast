/**
 * A line run's worktree is its branch checked out (runner.ts runSlug). A run
 * parked at its card or a hold for days can outlive that checkout, to a disk
 * sweep or a cleanup by hand, while the branch keeps every commit. So a run puts
 * the checkout back on its own branch before each station that may ask
 * `cast ws path` for it: on Oct 24 the trees of 35 runs waiting at their cards
 * were removed, and each failed at Eval the moment its Ship answer resumed it.
 * `cast land prune` frees the branch name too and keeps its head under
 * refs/codecast/land-archive/<branch> (land/prune.ts); the branch comes back
 * from there (ct-68695 and ct-62158 failed at Eval on Nov 5 with both gone).
 * A line run starts with its branch alone (lineTrialBranch.ts freshRunBranch),
 * so the first station that uses the tree makes it here too, and a station
 * that does not use it never makes it (usesRunTree).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { c } from "../colors.js";
import { execFileSync, spawnSync } from "../proc.js";
import { keepStationLogs } from "../workspace/recordHold.js";
import type { PersistedWorkspaceState } from "../workspace/contract.js";
import type { MadeCopy } from "./runOwnCopy.js";
import type { WorkflowGraph, WorkflowNode } from "./types.js";

const NAMES_TREE = /\$(?:worktree\b|\{worktree\})/;

/**
 * Whether `node` works in the run's tree: an isolated station, the subject's
 * own (it freezes the change again from the tree), one whose script or prompt
 * names `$worktree`, or a fan-out to such a station. Only these put the tree
 * back (runner.ts), so a run waiting at Queue holds a branch and no tree: 300+
 * waiting runs each held a 3.4 GB tree built at Start (Nov 20).
 */
export function usesRunTree(node: WorkflowNode, graph: WorkflowGraph): boolean {
  if (node.isolated || node.backend === "subject" || NAMES_TREE.test(`${node.script ?? ""}\n${node.prompt ?? ""}`)) return true;
  if (node.type !== "parallel_fanout") return false;
  return graph.edges.some((e) => {
    const to = e.from === node.id ? graph.nodes.get(e.to) : undefined;
    return !!to && to.type !== "parallel_fanout" && usesRunTree(to, graph);
  });
}

export type RunWorktreeRestore = "present" | "restored" | "no_branch" | "taken";

/**
 * A run's checkout, from the context it runs with, back before a station (runner.ts driveRun and runNodeLoop). Returns
 * why the run cannot go on when its branch is checked out in another worktree: a newer run of the change took the
 * branch after this one ended (runBranch.ts claimRunBranch releases an ended run's tree), and this run was resumed
 * after. That run carries the change now; this one stopping says so, where its station would fail "Workspace not
 * found" (Union's ct-111141, resumed three minutes after ct-111239 took codecast/ma-listings). Null otherwise.
 */
export async function restoreRunTree(cwd: string, context: Record<string, string>): Promise<string | null> {
  const worktree = context["worktree"];
  if (!worktree) return null;
  const branch = context["branch"] || `codecast/${worktree}`;
  try {
    // A change run's stations run no dev server of their own, so its tree takes no port (ct-101923).
    const { readFrozenChange } = await import("./flowChangeFile.js");
    const done = await restoreRunWorktree(cwd, worktree, branch, {
      noPorts: !!readFrozenChange(context["run_dir"]),
      onMade: async (copy) => (await import("./runOwnCopy.js")).markRunCopy(cwd, context["run_id"], copy),
    });
    if (done === "restored") console.log(`${c.dim}Made worktree ${worktree} on ${branch}${c.reset}`);
    if (done === "taken") {
      const { worktreeOf } = await import("../lineTrialBranch.js");
      const holder = worktreeOf(cwd, branch);
      return `this run's worktree ${worktree} is gone and its branch ${branch} is checked out in ${holder ? path.basename(holder) : "another worktree"}, where a newer run of this change took it after this one ended: that run carries the change, so this one cannot go on`;
    }
  } catch (err) {
    const said = (err as Error).message;
    // A tree that stands without its setup would let the station work in half an install, so the run stops here.
    if (await standsWithoutSetup(cwd, worktree)) return `the setup of this run's worktree ${worktree} did not finish: ${said}`;
    // The station that needs a tree that is not there still fails with its own error; the run is not stopped here.
    console.error(`${c.yellow}Could not put worktree ${worktree} back on ${branch}: ${said}${c.reset}`);
  }
  return null;
}

async function standsWithoutSetup(cwd: string, name: string): Promise<boolean> {
  try {
    const repoRoot = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const { readState } = await import("../workspace/contract.js");
    const { ownCheckout } = await import("../worktreeLegacy.js");
    const state = readState(repoRoot, name);
    return !!state && setupUnfinished(state) && ownCheckout(state.path);
  } catch {
    return false;
  }
}

/**
 * Ready `branch` to be checked out again after its worktree's directory went: back from the ref `cast land prune` kept
 * when the name was freed, and off git's list of worktrees. "no_branch" when neither exists, "taken" when another
 * worktree has it checked out. A run's tree and an isolated session's (isolatedStart.ts) both come back through here.
 */
export async function branchForRemovedTree(repoRoot: string, branch: string): Promise<"free" | "no_branch" | "taken"> {
  const git = (...args: string[]) => execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const has = (ref: string) => { try { git("show-ref", "--verify", "--quiet", ref); return true; } catch { return false; } };
  if (!has(`refs/heads/${branch}`)) {
    const { ARCHIVE_REF_PREFIX } = await import("../land/prune.js");
    if (!has(`${ARCHIVE_REF_PREFIX}${branch}`)) return "no_branch";
    git("branch", branch, `${ARCHIVE_REF_PREFIX}${branch}`);
  }
  // git refuses to check a branch out again while it still lists the removed directory as its worktree.
  const { pruneWorktrees } = await import("../workspace/acquireLeftovers.js");
  await pruneWorktrees(repoRoot);
  // A branch checked out in another worktree is another run's now (restoreRunTree): git would refuse it anyway.
  const { worktreeOf } = await import("../lineTrialBranch.js");
  return worktreeOf(repoRoot, branch) ? "taken" : "free";
}

/**
 * Whether a workspace's setup never came to its end, by its record. An acquire that failed or was killed leaves its tree
 * where the machine's never-touch list covers it, a whole checkout with half an install. A record that is broken with a
 * contract had its setup finished and failed a check after it.
 */
const setupUnfinished = (state: PersistedWorkspaceState | null) => state?.state === "creating" || (state?.state === "broken" && !state.contract);

/**
 * Put the run's worktree `name` back on `branch` when its directory is gone, and run the setup again in one whose setup
 * never finished, removing nothing from it; `cwd` is the run's checkout. `onMade` gets the tree only when git made it
 * here: another session may have made it since this looked, or an attempt before this one, and then it is "present".
 */
export async function restoreRunWorktree(cwd: string, name: string, branch: string, opts: { noPorts?: boolean; onMade?: (copy: MadeCopy) => Promise<void> } = {}): Promise<RunWorktreeRestore> {
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  // The root `cast ws path` resolves from a station's directory, so the checkout lands where it looks.
  const repoRoot = git("rev-parse", "--show-toplevel");
  const { readState } = await import("../workspace/contract.js");
  const tree = readState(repoRoot, name)?.path ?? path.join(repoRoot, ".codecast", "worktrees", name);
  if (fs.existsSync(tree)) {
    // A folder a killed `git worktree add` left is no worktree: git run in it reaches this checkout.
    const { halfMadeWorktree, ownCheckout } = await import("../worktreeLegacy.js");
    if (!ownCheckout(tree)) throw new Error(halfMadeWorktree(tree, name));
    if (!setupUnfinished(readState(repoRoot, name))) return "present";
  } else {
    const found = await branchForRemovedTree(repoRoot, branch);
    if (found !== "free") return found;
  }
  // An explicit branch with no start point attaches to the branch as it stands and never takes a warm pool slot cut from main.
  const { acquireWorkspace } = await import("../workspace/lifecycle.js");
  // The run is already under way, so a disk short of room does not keep its own tree from coming back.
  const { workspace, made } = await acquireWorkspace(repoRoot, name, { branch, skipPool: true, despiteDiskHold: true, ...(opts.noPorts ? { noPorts: true } : {}) });
  if (!made) return "present";
  await opts.onMade?.({ tree: workspace.path, made });
  return "restored";
}

/** Stop the typecheck watchers rooted in `tree` and give them a few seconds to exit (check.ts stopWatchersAndWait). */
async function stopTreeWatchers(tree: string): Promise<void> {
  const { stopWatchersAndWait } = await import("../check.js");
  const stopped = await stopWatchersAndWait(tree);
  if (stopped.length) console.log(`${c.dim}Stopped ${stopped.length} typecheck watcher${stopped.length === 1 ? "" : "s"} in ${path.basename(tree)}${c.reset}`);
}

/**
 * Whether a run is over for good, so nothing will ask for its worktree again: it reached its end, and its landing step
 * did not fail on the way there, since "Rebase and land" takes such a run up again (convex workflow_runs landAgainCore).
 */
export function runOver(outcome: string | undefined, outcomes: Record<string, string>): boolean {
  return outcome === "completed" && !["ship", "merge"].some((id) => outcomes[id] !== undefined && outcomes[id] !== "success");
}

/**
 * A run that ended takes its checkout with it: it made the tree, so it
 * removes it, and with it the tree's port slot. Whatever the tree holds
 * uncommitted is first committed onto the run's own branch
 * (worktreeGc.ts commitRunLeftovers), which stays, so a resume or
 * `cast ws acquire` puts the same content back (restoreRunWorktree). On Nov 22
 * the trees of a day's unlanded runs held all 40 port slots of a line host and
 * every run after them failed with "no free port" (ct-99146). A tree a process
 * still sits in is kept; so is one off its run's branch, or on a change
 * frozen for the run, that holds work main lacks (worktreeGc.ts contentKeepReason), which the daemon's sweep shows to
 * the run's task. A run waiting at a gate never gets here: its runner waits
 * with it, and a runner that dies there is resumed, restoring the tree before
 * the next station that uses it (usesRunTree).
 * On a machine whose hold keeps every worktree, only the one this run made goes, once it is `over` for good and
 * nothing in it is lost (runOwnCopy.ts); `tell` gets the line that says what went, or why it stays. One that stays for
 * the moment, as when a process could not be read or git gave no answer, is tried again later (runCopyLater.ts), whose line goes to the work in `about`.
 * So is one of a run that `stopped`, should the server complete that run without a runner.
 */
export async function releaseEndedRunTree(cwd: string, context: Record<string, string>, opts: { over?: boolean; stopped?: boolean; tell?: (text: string) => Promise<void>; about?: import("./runCopyLater.js").CopyAbout; checks?: Parameters<typeof import("./runOwnCopy.js").removeRunCopy>[3] } = {}): Promise<void> {
  const name = context["worktree"];
  if (!name) return;
  try {
    const repoRoot = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const { readState } = await import("../workspace/contract.js");
    const tree = readState(repoRoot, name)?.path ?? path.join(repoRoot, ".codecast", "worktrees", name);
    const { heldReason } = await import("../workspace/treePolicy.js");
    const held = heldReason(tree);
    if (held) {
      const { removeRunCopy, runCopyRecord } = await import("./runOwnCopy.js");
      const runId = context["run_id"];
      if (!opts.over || !runId || !fs.existsSync(tree) || !fs.existsSync(runCopyRecord(cwd, runId))) {
        console.log(`${c.dim}Kept worktree ${name}: ${held}${c.reset}`);
        if (opts.stopped && !opts.over && runId && fs.existsSync(tree)) (await import("./runCopyLater.js")).noteLaterCopy(runCopyRecord(cwd, runId), opts.about, Date.now(), true);
        return;
      }
      // The run's own typecheck watchers work in the tree, and would keep it.
      await stopTreeWatchers(tree);
      // Noted before the try: one cut short would leave no word of it, and is met again by the note.
      const { dropLaterCopy, noteLaterCopy, TRY_DAYS } = await import("./runCopyLater.js");
      const begins = noteLaterCopy(runCopyRecord(cwd, runId), opts.about);
      const done = (await removeRunCopy(cwd, runId, tree, { begins, ...opts.checks }))!;
      const later = !done.removed && !!done.again;
      if (!later) dropLaterCopy(runId);
      const text = done.removed ? done.line : done.partly ? done.why : `Kept the run's own copy ${tree}: ${done.why}. The machine: ${held}.${later ? ` It is tried again later, for ${TRY_DAYS} days.` : ""}`;
      console.log(`${c.dim}${text}${c.reset}`);
      await opts.tell?.(text);
      return;
    }
    // Nobody asks the tree's typecheck watchers again once its run is over, and each holds gigabytes of the
    // machine's typecheck budget until its 45-minute idle exit (ct-115006). Their tsc works in the tree, so they
    // go before the look at what sits in it, or they alone would keep it.
    await stopTreeWatchers(tree);
    if (!fs.existsSync(tree)) return;
    const { readProcessCwds } = await import("../land/scan.js");
    const cwds = await readProcessCwds();
    if (!cwds || cwds.some((p) => p === tree || p.startsWith(`${tree}/`))) {
      console.log(`${c.dim}Kept worktree ${name}: ${cwds ? "a running process sits in it" : "could not read which processes sit in it"}${c.reset}`);
      return;
    }
    const { commitRunLeftovers, contentKeepReason, releaseTree } = await import("../worktreeGc.js");
    const message = `Left uncommitted when the run${context["task_id"] ? ` on ${context["task_id"]}` : ""} ended${context["run_id"] ? ` (run ${context["run_id"]})` : ""}`;
    const off = await commitRunLeftovers(tree, name, message, context["run_dir"]);
    const reason = off ? await contentKeepReason(tree, repoRoot) : null;
    if (reason) {
      // Kept for its work, not for a server: an ended run's tree holds no port (ct-101923).
      const { releaseWorkspacePorts } = await import("../workspace/portRelease.js");
      const freed = await releaseWorkspacePorts(repoRoot, name).catch(() => false);
      console.log(`${c.dim}Kept worktree ${name}: ${reason} (${off})${freed ? "; its ports are free" : ""}${c.reset}`);
      return;
    }
    await releaseTree(repoRoot, tree);
    console.log(`${c.dim}Released worktree ${name}; its branch ${off ? "stays" : `codecast/${name} holds all of it`}${c.reset}`);
  } catch (err) {
    console.error(`${c.yellow}Could not release worktree ${name}: ${(err as Error).message.split("\n")[0]}${c.reset}`);
  }
}

/**
 * When an acquire finds every port slot taken (workspace/lifecycle.ts), the trees runs left behind give theirs up
 * first, as releaseEndedRunTree has them do at a run's end: the backfill for trees kept before it did (about 25 kept
 * change-ct-* trees held a laptop's slots on Nov 26, ct-101923). A run's tree is spared while its run is live, while it
 * is a few minutes old (its run may not be listed yet), or while a process sits in it; when either read fails, none is
 * touched. The names whose ports it freed.
 */
export async function releaseEndedRunTreePorts(repoRoot: string, liveRunIds?: () => Promise<ReadonlySet<string> | null>, now = Date.now()): Promise<string[]> {
  const { listStates } = await import("../workspace/contract.js");
  const { runTreeNames, runTreesOf } = await import("./runDirs.js");
  const runs = runTreeNames(repoRoot);
  const held = listStates(repoRoot).filter((s) => runs.has(s.name) && !s.noPorts && Object.keys(s.ports).length > 0 && fs.existsSync(s.path));
  if (!held.length) return [];
  const { liveRunIdsOf, readLiveRunsOnDevice } = await import("./liveRuns.js");
  const ids = await (liveRunIds ? liveRunIds() : readLiveRunsOnDevice().then(liveRunIdsOf)).catch(() => null);
  const { readProcessCwds } = await import("../land/scan.js");
  const cwds = ids ? await readProcessCwds() : null;
  if (!ids || !cwds) return [];
  const live = runTreesOf(repoRoot, ids);
  const { young } = await import("./runBranch.js");
  const { releaseWorkspacePorts } = await import("../workspace/portRelease.js");
  const freed: string[] = [];
  for (const s of held) {
    const tree = fs.realpathSync(s.path);
    if (live.has(s.name) || young(tree, now) || cwds.some((p) => p === tree || p.startsWith(`${tree}/`))) continue;
    if (await releaseWorkspacePorts(repoRoot, s.name).catch(() => false)) freed.push(s.name);
  }
  return freed;
}

/**
 * A run that brought a preview up ($run_dir/preview.ran, prototype.cast's Preview station) and ended any way but the
 * Ship that already freed it (dropped, rejected, stopped, failed, or cut off mid-station) frees it here, through the
 * same free_preview the stations run (prototype/down.sh): the profile's preview_down from the run's worktree, in its
 * own process group, cut at five minutes. A runner holds its run to the end, so a card still waiting on its answer
 * keeps its preview.
 */
export async function freeRunPreview(cwd: string, context: Record<string, string>): Promise<boolean> {
  const dir = context["run_dir"];
  if (!dir || !fs.existsSync(path.join(dir, "preview.ran"))) return false;
  const [{ LINE_TEMPLATE_FILES }, { expandScriptVars }, { lineCommandEnv }] = await Promise.all([import("./templates.js"), import("./commandStation.js"), import("../lineProfile.js")]);
  const script = `${LINE_TEMPLATE_FILES["prototype/down.sh"]}\ndir=$run_dir\nfree_preview\n[ "$freed" = true ]\n`;
  keepStationLogs(script, dir);
  const r = spawnSync("bash", ["-c", expandScriptVars(script, context)], { cwd, env: { ...process.env, ...lineCommandEnv(context) }, encoding: "utf-8" });
  if (r.status === 0) {
    console.log(`${c.dim}Freed the run's preview${c.reset}`);
    return true;
  }
  if (fs.existsSync(path.join(dir, "preview.ran"))) console.error(`${c.yellow}Could not free the run's preview: see ${path.join(dir, "preview-down.log")}${c.reset}`);
  return false;
}

/**
 * Stop the run's workspace Chrome, if one runs. Called when each station ends
 * and when the run ends (runner.ts), so a browser a station started never
 * outlives it: a run parked at a gate, waiting on CI or at Go live, holds
 * none. Six parked change runs each held one at ~460% CPU on Nov 21 (ct-98941).
 * Reads the state file first, so a run with no browser pays one file read.
 */
export async function stopRunBrowser(cwd: string, context: Record<string, string>): Promise<boolean> {
  const worktree = context["worktree"];
  if (!worktree) return false;
  let repoRoot: string;
  try {
    repoRoot = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return false; // not a checkout: no workspace, so no browser
  }
  const { readState } = await import("../workspace/contract.js");
  if (!readState(repoRoot, worktree)?.chrome) return false;
  try {
    const { stopWorkspaceBrowser } = await import("../workspace/lifecycle.js");
    const stopped = await stopWorkspaceBrowser(repoRoot, worktree);
    if (stopped) console.log(`${c.dim}Stopped worktree ${worktree}'s Chrome${c.reset}`);
    return stopped;
  } catch (err) {
    console.error(`${c.yellow}Could not stop worktree ${worktree}'s Chrome: ${(err as Error).message}${c.reset}`);
    return false;
  }
}
