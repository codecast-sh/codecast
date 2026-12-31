/**
 * A change run takes its branch only when no other run is on it (ct-98893).
 * `cast flow run` names a change's branch and worktree after the change or its
 * task (runNames.ts), and a branch can be checked out by another run's
 * worktree: one started with `--branch` on it. On Nov 21 a session bound to
 * ct-98846 froze other edits onto codecast/change-ct-98846 while the live run
 * of ct-98880 had that branch checked out, replacing the commit it was
 * reviewing, and only then failed "already used by worktree". So every check
 * runs before anything moves, and the run is refused when:
 * - a run of the same task is live: it reads the branch again itself when its
 *   subject ends its turn, and a second freeze would move the branch and reset
 *   its tree under it;
 * - another worktree holding the branch is not a run's (a person's, an
 *   agent's) and not the caller's own, or is a live run's, or one too young to
 *   tell (its run may still be being created), or one whose liveness or
 *   processes cannot be read: no process or session signal proves nobody
 *   commits there next;
 * - any process works in that worktree: each is named by pid and command, and
 *   none is stopped, since a detached dev server looks like a run's leftover;
 * - that worktree holds uncommitted files: a process list is no proof nobody
 *   edits it, an ended run's leftovers are not this change's to push, and the
 *   caller's own may be meant for the branch;
 * - a freeze, which replaces the branch's commits, would replace commits no
 *   freeze of this run made that the checkout lacks.
 * Only then is a clean worktree an ended run left holding the branch released
 * (lineTrialBranch.ts freeBranch), so a rerun after a failed run needs no hand
 * cleanup, and the caller's own clean worktree (not the main checkout) is
 * detached at the same commit, its files untouched, and the caller told: an
 * agent shipping its own branch no longer `git switch --detach`es first
 * (ct-102064).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "../proc.js";
import { isPidAlive } from "../pidAlive.js";
import { readFrozenChange, readPlacedChange, writeFrozenChange, type FrozenChange } from "./flowChangeFile.js";
import { readRebaseChain } from "./rebaseRecord.js";
import { startsOf } from "./runNames.js";
import { lineRunsRoot, runTreeNames, runTreesOf, runsWorkingIn } from "./runDirs.js";
import { liveRunIdsOf, localRunnerIds, type LiveRunsOnDevice } from "./liveRuns.js";
import type { RunHands } from "../lineTrialBranch.js";

/** What the server and this machine say about live runs. Either read may throw when it cannot be told. */
export type RunLiveness = {
  /** The worktree names live runs on this machine work in, each with its run's status (of `name` alone, when that is all
   *  that was read); null when that cannot be told. */
  trees(name: string): Promise<ReadonlyMap<string, string> | null>;
  /** The status of `task`'s newest run while it is pending, running or paused, else null. */
  taskRun(task: string): Promise<string | null>;
};

/** A worktree made this recently may belong to a run the server does not list yet (pending, or not yet created). */
export const YOUNG_TREE_MS = 3 * 60_000;

// A check only reads: without this, `git status` rewrites the index of the tree it looks at.
const readOnly = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: "0" });
const git = (cwd: string, args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: readOnly() });
  return r.status === 0 ? (r.stdout ?? "").trim() : null;
};
const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** The live trees of `repo` from the server's live runs on this machine, each with its run's status. */
export function liveTreeStates(repo: string, data: LiveRunsOnDevice | null | undefined): Map<string, string> | null {
  const ids = liveRunIdsOf(data);
  if (!ids) return null;
  const states = new Map<string, string>();
  for (const id of ids) {
    const status = data?.runs?.find((r) => String(r.run_id) === id)?.status ?? "running";
    for (const tree of runTreesOf(repo, [id])) states.set(tree, status);
  }
  return states;
}

/** `task`: refuse while a run of it is live. `ref`: what the messages call the change (else the task). `runsOwn`: the run's worktree where an earlier run made it, when that is not under `repo`; it holds the branch for this run. */
type ClaimOpts = { runsOwn?: string; task?: string; ref?: string; rewrites: boolean; live: RunLiveness; hands?: RunHands; now?: number; cwd?: string; processes?: Reader };

/** The worktree that holds the run's branch and what claimRunBranch does with it: an ended run's released, or the caller's own detached. */
export type BranchHolder = { tree: string; release: string } | { tree: string; detach: true };

/** The worktree with `branch` checked out, or null. One whose directory is gone (`prunable`) holds it for nobody: claimRunBranch prunes it. */
function holderOf(repo: string, branch: string): string | null {
  const entry = (git(repo, ["worktree", "list", "--porcelain"]) ?? "").split("\n\n").map((e) => e.split("\n"))
    .find((lines) => lines.includes(`branch refs/heads/${branch}`) && !lines.some((l) => /^prunable( |$)/.test(l)));
  return entry?.find((l) => l.startsWith("worktree "))?.slice("worktree ".length) ?? null;
}

/**
 * Throw why `branch` is not free for the run whose worktree is `slug` (null for a task not made yet, which has no
 * tree), reading only: `cast flow run --dry-run` and the start both ask it. `rewrites`: the run freezes its change onto
 * the branch (a session's or the checkout's edits) rather than running the branch as it stands. `cwd`: where the caller
 * works (process.cwd()), whose own worktree alone a claim may detach. Returns the worktree a claim moves off the
 * branch, or null.
 */
export async function checkRunBranch(repo: string, slug: string | null, branch: string, opts: ClaimOpts): Promise<BranchHolder | null> {
  const now = opts.now ?? Date.now();
  const worktrees = real(path.join(repo, ".codecast", "worktrees"));
  const ownTree = slug ? path.join(worktrees, slug) : null;
  if (opts.task) {
    const state = await opts.live.taskRun(opts.task).catch((err: Error) => {
      throw new Error(`Whether a run of ${opts.task} is still live cannot be told (${err.message.split("\n")[0]}): run this again once the server answers`);
    });
    if (state) throw new Error(`A run of ${opts.task} is live (${state}); it reads the branch again when you end your turn — don't start it again`);
  }
  const ref = opts.ref ?? opts.task;
  if (ref) {
    // A tree made moments ago that no run has started from yet is a run on its way to the server.
    const starting = ownTree && young(ownTree, now) && !ranSince(path.join(lineRunsRoot(repo), slug!), madeAt(ownTree));
    // No run of the task exists yet, only a worktree a `cast flow run` made: it may be on its way to the server, or the
    // command that made it was stopped (a killed hang, jx79aq0:973), so say which tells them apart and when this passes.
    if (starting) {
      const { age, wait } = youngTreeTimes(ownTree!, now);
      throw new Error(`A run of ${ref} may be starting: its worktree ${slug} was made ${age}s ago and no run of it exists yet. ${startingAdvice(`for ${ref}`, wait)}`);
    }
  }
  if (git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]) === null) return null;
  const holder = holderOf(repo, branch);
  let found: BranchHolder | null = null;
  if (holder && real(holder) !== ownTree && !(opts.runsOwn && real(holder) === real(opts.runsOwn))) {
    const name = path.dirname(real(holder)) === worktrees ? path.basename(holder) : null;
    if (!name || !runTreeNames(repo).has(name)) {
      refuseUnlessCallersOwn(repo, holder, branch, opts.cwd ?? process.cwd());
      found = { tree: holder, detach: true };
    } else {
      const trees = await opts.live.trees(name).catch(() => null);
      if (!trees) throw new Error(`${branch} is checked out by worktree ${name}, and whether the run there is still live cannot be told (the server did not answer): run this again, or release it with cast ws destroy ${name}`);
      const state = trees.get(name);
      if (state) throw new Error(`${branch} is checked out by worktree ${name}, where a run is live (${state}): wait for that run to end, or stop it, then run this change again`);
      // Listed by no run, only too young to tell: a run on its way, or the tree of a command that was stopped.
      if (young(holder, now)) {
        const { age, wait } = youngTreeTimes(holder, now);
        throw new Error(`${branch} is checked out by worktree ${name}, made ${age}s ago, where a run may be starting: no run there is listed yet. ${startingAdvice(`on ${branch}`, wait)}`);
      }
      // Asked before what is in it: one that must stay keeps its files and processes whatever they are.
      const { releaseKeepReason } = await import("../worktreeGc.js");
      const kept = await releaseKeepReason(repo, holder);
      if (kept) throw (await import("./freezeChecks.js")).keptTree(holder, branch, kept);
      await refuseTreeProcesses(repo, name, real(holder), branch, opts.processes ?? treeProcesses);
      const shown = uncommitted(holder);
      if (shown) {
        throw new Error(`${branch} is checked out by worktree ${name}, which an ended run left with uncommitted files (${shown}): commit what belongs on ${branch} there and remove the rest, or release it with cast ws destroy ${name}, then run this again`);
      }
      found = { tree: holder, release: name };
    }
  }
  if (opts.rewrites) {
    const tip = git(repo, ["rev-parse", `refs/heads/${branch}`])!;
    // An earlier run of the same change may have worked under another name: its task's on a machine that knows no changes.
    const names = new Set([...(slug ? [slug] : []), ...(ref ? startsOf(repo, ref).map((c) => c.worktree) : [])]);
    if (![...names].some((n) => frozenTips(repo, n).has(tip)) && !inCheckout(repo, tip)) {
      throw new Error(`${branch} holds commits no run of ${ref ?? "this change"} froze (its tip ${tip.slice(0, 10)}), and freezing this change onto it would replace them: run that branch itself (cast flow run --branch ${branch}), or move it aside (git branch -m ${branch} <new name>) and run this again`);
    }
  }
  return found;
}

/**
 * Make `branch` free for the run whose worktree is `slug`, or throw why it is not, having moved nothing
 * (checkRunBranch). Returns a line saying what it released or detached, or null.
 */
export async function claimRunBranch(repo: string, slug: string | null, branch: string, opts: ClaimOpts): Promise<string | null> {
  const holder = await checkRunBranch(repo, slug, branch, opts);
  // A worktree whose directory is gone still holds its branch until pruned; that one is nobody's.
  git(repo, ["worktree", "prune"]);
  if (!holder) return null;
  if ("detach" in holder) {
    const detach = holder.tree;
    if (git(detach, ["switch", "-q", "--detach"]) === null) throw new Error(`${branch} is checked out in ${detach}, and switching that worktree off it failed: run git switch --detach there, then run this again`);
    return `Detached your worktree ${detach} from ${branch} at the same commit (it had nothing uncommitted) so the run can check the branch out: a commit made there now is on no branch, so push one with git push origin HEAD:refs/heads/${branch}`;
  }
  const { release } = holder;
  // Clean, so nothing is committed on the way: freeBranch only takes the tree away, its branch left as it was.
  const { freeBranch } = await import("../lineTrialBranch.js");
  await freeBranch(repo, release, branch, `the run in ${release}`, opts.hands);
  return `Released worktree ${release}, which an ended run left holding ${branch}`;
}

/** A process whose working directory is in a tree, and when it started (ms; 0 when that cannot be read). */
export type TreeProcess = { pid: number; command: string; startedAt: number };

/**
 * Refuse while any process works in an ended run's worktree `tree` (named `name`), naming each by pid and command and
 * whether it started before or after the run ended, with the `kill` a person may choose to run (ct-102477 said only "a
 * process still works in it"). None is stopped here: a deliberately detached process (a dev server, a daemon, a tmux
 * server first started there) looks the same as one the run left behind.
 */
async function refuseTreeProcesses(repo: string, name: string, tree: string, branch: string, read: Reader): Promise<void> {
  const procs = await read(tree);
  if (!procs) throw new Error(`${branch} is checked out by worktree ${name}, and which processes work in it could not be read (the machine may be busy): run this again, or release it with cast ws destroy ${name}`);
  if (!procs.length) return;
  const ended = runEndedAt(repo, name);
  const when = (p: TreeProcess) => (!ended || !p.startedAt ? "" : p.startedAt <= ended ? ", started before the run ended" : ", started after the run ended");
  const named = (p: TreeProcess) => `pid ${p.pid} (${p.command.length > 60 ? `${p.command.slice(0, 59)}…` : p.command}${when(p)})`;
  const one = procs.length === 1;
  throw new Error(`${branch} is checked out by worktree ${name}, and ${one ? "a process still works" : `${procs.length} processes still work`} in it: ${procs.map(named).join("; ")}. Stop ${one ? "it" : "them"} if ${one ? "it is" : "they are"} not needed (kill ${procs.map((p) => p.pid).join(" ")}), or release the worktree with cast ws destroy ${name}, then run this again`);
}

type Reader = (tree: string) => Promise<TreeProcess[] | null>;

/** When the run whose worktree is `name` last wrote its checkpoint (ms), or 0 when it never ran here. */
function runEndedAt(repo: string, name: string): number {
  const dir = path.join(lineRunsRoot(repo), name, "runs");
  try { return Math.max(0, ...fs.readdirSync(dir).map((f) => fs.statSync(path.join(dir, f)).mtimeMs)); } catch { return 0; }
}

/** Every process whose working directory is `tree` or under it, read by land/scan.ts and ps; null when they cannot be read. */
export async function treeProcesses(tree: string): Promise<TreeProcess[] | null> {
  const env = { ...process.env, LC_ALL: "C" };
  const { readProcessCwdEntries } = await import("../land/scan.js");
  const entries = await readProcessCwdEntries();
  if (!entries) return null;
  const pids = [...new Set(entries.filter((e) => e.pid && e.pid !== process.pid && (e.cwd === tree || e.cwd.startsWith(`${tree}/`))).map((e) => e.pid))];
  if (!pids.length) return [];
  const ps = (fields: string, ids: number[]) => spawnSync("ps", ["-o", fields, "-p", ids.join(",")], { encoding: "utf-8", timeout: 10_000, env }).stdout ?? "";
  // Elapsed time, [[dd-]hh:]mm:ss, since a start time is printed in a zone and form that differ by platform.
  const now = Date.now();
  const elapsed = (t: string) => { const [d, rest] = t.includes("-") ? t.split("-") : ["0", t]; return rest.split(":").map(Number).reduce((a, n) => a * 60 + n, 0) + Number(d) * 86_400; };
  const rows = ps("pid=,etime=,command=", pids).split("\n").flatMap((l) => {
    const m = /^\s*(\d+)\s+([\d:-]+)\s+(.*)$/.exec(l);
    return m ? [{ pid: Number(m[1]), startedAt: now - elapsed(m[2]) * 1000, command: m[3].trim() }] : [];
  });
  // One ps left out has ended, or ps was too slow to answer: while it lives it still works in the tree.
  const unread = pids.filter((pid) => !rows.some((r) => r.pid === pid) && isPidAlive(pid));
  return [...rows, ...unread.map((pid) => ({ pid, command: "its command could not be read", startedAt: 0 }))];
}

/**
 * Throw unless worktree `holder`, which no run made, is the caller's own (the worktree `cwd` is in) and may be switched
 * off `branch`: not the main checkout, which is everyone's, and nothing uncommitted, which may be meant for the branch.
 * Anyone else's worktree is theirs to switch: no process or session signal tells reliably that nobody commits there
 * next, and a commit made there after a detach lands on no branch.
 */
function refuseUnlessCallersOwn(repo: string, holder: string, branch: string, cwd: string): void {
  const main = git(repo, ["worktree", "list", "--porcelain"])?.split("\n")[0]?.replace(/^worktree /, "");
  if (main && real(main) === real(holder)) {
    throw new Error(`${branch} is checked out in the main checkout ${holder}: switch it off the branch there (git switch --detach), or run this change on another branch`);
  }
  const own = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!own || real(own) !== real(holder)) {
    throw new Error(`${branch} is checked out in ${holder}, which no run made: switch that worktree off it (git -C ${holder} switch --detach), or run this change on another branch`);
  }
  const shown = uncommitted(holder);
  if (shown) {
    throw new Error(`${branch} is checked out in your worktree ${holder}, with uncommitted files (${shown}): commit what belongs on ${branch} and switch it off the branch (git switch --detach), then run this again`);
  }
}

type Post = (route: string, body: Record<string, any>, opts?: { throwOnError?: boolean }) => Promise<any>;

/** What the server says of live runs, read through `post`. `byChange`: a task's run that carries a change is not its task's to answer for. */
function livenessVia(repo: string, post: Post, byChange = false): RunLiveness {
  return {
    trees: async () => {
      const { deviceId } = await import("../remote/device.js");
      return liveTreeStates(repo, await post("/cli/workflow-runs/live-on-device", { device: deviceId() }).catch(() => null));
    },
    taskRun: async (task) => {
      const read = await post("/cli/workflow-runs/list", { task_id: task, limit: 1, slim: true });
      if (!Array.isArray(read?.runs)) throw new Error(read?.error ?? "no answer");
      const status = String(read.runs[0]?.status ?? "");
      // A task can have several changes: a run that carries one is that change's to hold, which the start asks next.
      if (byChange && (read.runs[0]?.change_short_id || read.runs[0]?.change_id)) return null;
      return ["pending", "running", "paused"].includes(status) ? status : null;
    },
  };
}

/**
 * The live runs working in worktree `name`, by asking for each run with a checkpoint there. The live-on-device route a
 * claim reads also fails the person's stranded pending runs, which a dry run may not do.
 */
async function liveRunsIn(repo: string, name: string, post: Post): Promise<Map<string, string>> {
  const { deviceId } = await import("../remote/device.js");
  const [here, local] = [deviceId(), localRunnerIds()];
  const states = await Promise.all([...new Set(runsWorkingIn(repo, name).map((r) => r.runId))].map(async (id) => {
    const read = await post("/cli/workflow-runs/list", { run_id: id, limit: 1, slim: true }, { throwOnError: true });
    if (!Array.isArray(read?.runs)) throw new Error("no answer");
    const run = read.runs[0];
    if (run && run.runner_device === here && ["running", "paused"].includes(String(run.status))) return String(run.status);
    return local.has(id) ? "running" : null;
  }));
  const live = states.find((s) => s);
  return new Map(live ? [[name, live]] : []);
}

/** checkRunBranch as `cast flow run` asks it, its liveness read from the server through `post`, by queries alone. */
export async function checkRunBranchVia(repo: string, slug: string | null, branch: string, opts: { task?: string; ref?: string; byChange?: boolean; rewrites: boolean; cwd?: string; runsOwn?: string }, post: Post): Promise<BranchHolder | null> {
  return checkRunBranch(repo, slug, branch, { ...opts, live: { ...livenessVia(repo, post, opts.byChange), trees: (name) => liveRunsIn(repo, name, post) } });
}

/** claimRunBranch as `cast flow run` asks it (and a placed run's machine, placedChange.ts), its liveness and hands read from the server through `post`. */
export async function claimRunBranchVia(repo: string, slug: string | null, branch: string, opts: { task?: string; ref?: string; byChange?: boolean; rewrites: boolean; cwd?: string }, post: Post): Promise<string | null> {
  const { runHandsVia } = await import("../lineTrialBranch.js");
  return claimRunBranch(repo, slug, branch, { ...opts, live: livenessVia(repo, post, opts.byChange), hands: runHandsVia((route, body) => post(route, body)) });
}

/**
 * The worktree an earlier run of this change made (`cast ws path` printed `earlierPath`), read before its branch moves,
 * or null. When it is on `resets`, the branch the run is about to move under it, uncommitted work there refuses: the
 * reset that follows would drop it. One on another branch (an earlier run's) keeps it and is released
 * (flowChange.ts putChangeInWorktree).
 */
export function earlierRunTree(earlierPath: string, resets: string | null): string | null {
  const earlier = earlierPath && fs.existsSync(earlierPath) ? earlierPath : null;
  if (!earlier || !resets || git(earlier, ["symbolic-ref", "--quiet", "--short", "HEAD"]) !== resets) return earlier;
  if (git(earlier, ["status", "--porcelain", "--untracked-files=no"])) {
    throw new Error(`The run's worktree ${earlier} holds uncommitted work from an earlier run; finish or clear it before running this change again`);
  }
  return earlier;
}

/**
 * Make the run's worktree on the change a freeze put on its branch, the change recorded in `runDir` first. The freeze
 * has already moved the branch, so a start stopped in the worktree's setup (an install past its 20 minutes, jx7aarxv:280)
 * leaves the branch as this run's own freeze, and the retry takes it over (frozenTips) rather than refusing it as
 * commits no run of the change froze.
 */
export async function makeChangeWorktree(repo: string, runDir: string, slug: string, earlier: string | null, change: FrozenChange, task: string, acquire: () => Promise<void>, hands?: RunHands): Promise<void> {
  writeFrozenChange(runDir, change);
  const { putChangeInWorktree } = await import("./flowChange.js");
  await putChangeInWorktree(repo, slug, earlier, change, task, acquire, hands);
}

/** The files `tree` holds uncommitted, staged or not, ignored ones left out; a renamed file by both its names. */
export function uncommittedPaths(tree: string): string[] {
  const r = spawnSync("git", ["-C", tree, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: readOnly(), maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? (r.stdout ?? "").split("\0").filter(Boolean).map((l) => l.slice(3)) : ["(its status cannot be read)"];
}

/** uncommittedPaths in words, the first five named, or null when `tree` holds none. */
export function uncommitted(tree: string): string | null {
  const dirty = uncommittedPaths(tree);
  return dirty.length ? dirty.slice(0, 5).join(", ") + (dirty.length > 5 ? `, and ${dirty.length - 5} more` : "") : null;
}

/** When git added worktree `tree`: its `.git` file is written once, then; 0 when there is none. */
function madeAt(tree: string): number {
  try { return fs.statSync(path.join(tree, ".git")).mtimeMs; } catch { return 0; }
}

/** How old a young tree is and how long until it is no longer taken for a run on its way, both in whole seconds. */
function youngTreeTimes(tree: string, now: number): { age: number; wait: number } {
  const age = now - madeAt(tree);
  return { age: Math.round(age / 1000), wait: Math.max(1, Math.ceil((YOUNG_TREE_MS - age) / 1000)) };
}

/** What a caller refused over a young tree does next: it cannot be told whether the command that made it still runs. */
const startingAdvice = (of: string, wait: number) =>
  `If another cast flow run ${of} is still going, let it finish (cast workflow runs lists the run once it starts); if that command was stopped, run this again in ${wait}s`;

export function young(tree: string, now: number): boolean {
  const at = madeAt(tree);
  return at > 0 && now - at < YOUNG_TREE_MS;
}

/** Whether a run wrote its checkpoint in `runDir` (runResume.ts checkpointPath) at or after `since`. */
function ranSince(runDir: string, since: number): boolean {
  try { return fs.readdirSync(path.join(runDir, "runs")).some((f) => fs.statSync(path.join(runDir, "runs", f)).mtimeMs >= since); } catch { return false; }
}

/** Every tip a freeze of this run left its branch at: the change as frozen here or placed elsewhere, as origin had it, and each rebase of it. */
function frozenTips(repo: string, slug: string): Set<string> {
  const runDir = path.join(lineRunsRoot(repo), slug);
  const tips = new Set<string>();
  for (const change of [readFrozenChange(runDir), readPlacedChange(runDir)]) {
    for (const tip of [change?.tip, change?.frozen_tip, change?.remote_tip]) if (tip) tips.add(tip);
  }
  for (const link of readRebaseChain(runDir)) tips.add(link.from).add(link.to);
  return tips;
}

/** Whether the checkout's own history, or its upstream's, already holds `tip`: a freeze over it loses nothing. */
function inCheckout(repo: string, tip: string): boolean {
  return ["HEAD", "@{upstream}", "refs/remotes/origin/HEAD"].some((ref) =>
    spawnSync("git", ["-C", repo, "merge-base", "--is-ancestor", tip, ref], { stdio: "ignore" }).status === 0);
}
