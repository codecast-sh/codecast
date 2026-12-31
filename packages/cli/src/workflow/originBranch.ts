// Origin's copy of a run's named branch, and where a run of that branch starts: a local branch origin has superseded
// (behind it, or a tip origin held before the author force-pushed past it) starts from origin's tip.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isAncestor } from "../land/replay.js";
import { git, gitTry } from "../wipSnapshot.js";
import type { WorkflowGraph } from "./types.js";

/** Origin's tip of `branch`, fetched now; empty when origin has no such branch or cannot be reached. */
export async function originTip(root: string, branch: string): Promise<string> {
  const remoteRef = `refs/remotes/origin/${branch}`;
  await git(root, ["fetch", "--quiet", "origin", `+${branch}:${remoteRef}`]).catch(() => "");
  return git(root, ["rev-parse", "--verify", "--quiet", remoteRef]).catch(() => "");
}

/** What origin holds under `ref` now, "" when it has no such ref, or null when it cannot be asked. */
async function askOrigin(root: string, ref: string): Promise<string | null> {
  const said = await gitTry(root, ["ls-remote", "origin", ref]);
  return said === null ? null : said.split(/\s/)[0];
}

/** Whether originTip would find a commit for `branch`, moving no ref: origin's branch or tag of that name, else a tip last fetched. */
export async function originHas(root: string, branch: string): Promise<boolean> {
  return !!(await askOrigin(root, `refs/heads/${branch}`)) || !!(await askOrigin(root, `refs/tags/${branch}`))
    || (await gitTry(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`])) !== null;
}

/** Origin's tip of `branch` now, its commits in this checkout's object store so they can be compared, no ref moved; "" when origin has no such branch, null when it cannot be read. */
export async function originCommit(root: string, branch: string): Promise<string | null> {
  const tip = await askOrigin(root, `refs/heads/${branch}`);
  const here = async () => (await gitTry(root, ["cat-file", "-e", `${tip}^{commit}`])) !== null;
  if (!tip || (await here())) return tip;
  await gitTry(root, ["fetch", "--quiet", "--no-write-fetch-head", "--refmap=", "origin", `refs/heads/${branch}`]);
  return (await here()) ? tip : null;
}

/**
 * Whether every commit of `sha` is one origin's `branch` holds or once held, as far as this checkout knows: under one of
 * `tips`, or under a tip the branch was ever fetched or pushed at here (the remote-tracking reflog, all of it). The last
 * fetched tip alone does not tell: any session's `git fetch` in a shared checkout moves it on, and a superseded tip then
 * read as unpushed (ct-116779). A commit the checkout lacks, or a history git cannot read, says no.
 */
export async function originHeld(root: string, branch: string, sha: string, tips: string[]): Promise<boolean> {
  const log = (await gitTry(root, ["reflog", "show", "--format=%H", `refs/remotes/origin/${branch}`])) ?? "";
  const held = [...new Set([...tips, ...log.split("\n")])].filter(Boolean);
  // --ignore-missing passes over a tip since pruned, and would read a missing `sha` as held, so that is asked first.
  if ((await gitTry(root, ["cat-file", "-e", `${sha}^{commit}`])) === null) return false;
  return (await gitTry(root, ["rev-list", "--max-count=1", "--ignore-missing", sha, "--not", ...held])) === "";
}

/**
 * Whether `branch` here once stood on origin's `remote` tip or past it and now stands at `sha`: the branch was rewound
 * on purpose (a reset dropping a commit already pushed), and origin's copy would bring back what was dropped.
 */
export async function rewoundFrom(root: string, branch: string, sha: string, remote: string): Promise<boolean> {
  const stood = new Set(((await gitTry(root, ["reflog", "show", "-n", "50", "--format=%H", `refs/heads/${branch}`])) ?? "").split("\n").filter(Boolean));
  for (const was of stood) if (was !== sha && (await isAncestor(root, remote, was).catch(() => false))) return true;
  return false;
}

/**
 * Whether origin's `remote` tip of `branch` is a newer copy of `sha`, so taking it drops nothing only this checkout
 * has: `sha` is under it, or origin once held `sha` (a tip this checkout fetched or pushed, in its remote-tracking
 * reflog) and was rewritten past it since, by the change's author rebasing and pushing from elsewhere. Never when the
 * branch here was rewound off it (rewoundFrom). A commit the checkout lacks, or a reflog git cannot read, says no.
 */
export async function originSupersedes(root: string, branch: string, sha: string, remote: string): Promise<boolean> {
  return !(await rewoundFrom(root, branch, sha, remote)) && (await originHeld(root, branch, sha, [remote]));
}

/** A branch here holds commits origin never had: moving it to origin's tip would drop them. */
export class UnpushedCommitsError extends Error {}

/** Throw UnpushedCommitsError when the local `branch` holds commits origin never had, so going on from origin's `tip` would leave them out. */
export async function refuseUnpushed(root: string, branch: string, tip: string, fetched = ""): Promise<void> {
  const local = ((await gitTry(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) ?? "").trim();
  if (local && local !== tip && !(await originHeld(root, branch, local, [tip, fetched]))) {
    throw new UnpushedCommitsError(`${branch} here has commits origin does not (its tip ${local.slice(0, 10)}): moving it to origin's ${tip.slice(0, 10)} would drop them. Push them (git push origin ${branch}) or set them aside on another branch, then run this again`);
  }
}

/**
 * Bring origin's `branch` into the local branch of that name. A plain `fetch origin +b:b` is refused while a worktree
 * has `b` checked out (the run's own worktree does), so the tip is fetched alone and the ref moved with update-ref.
 * Origin's copy may be rewritten (each refreeze of a session's change force-pushes it), so the local branch may move
 * anywhere origin has been; what it never does is drop commits that only exist here (originHeld), which refuse the move
 * with UnpushedCommitsError.
 *
 * The tip is read from a ref this call alone writes. FETCH_HEAD is one file per checkout, so another session's fetch
 * landing between this one and its read handed the run that fetch's commit (ct-117427: main's own, for a PR's).
 */
export async function fetchBranch(root: string, branch: string): Promise<string> {
  const ref = (name: string) => git(root, ["rev-parse", "--verify", "--quiet", name]).then((s) => s.trim()).catch(() => "");
  // Read before the fetch: a clone's default refspec makes `fetch origin <ref>` move refs/remotes/origin/<branch> too.
  const fetched = await ref(`refs/remotes/origin/${branch}`);
  const mine = `refs/cast/fetch/${randomUUID()}`;
  let tip: string;
  try {
    await git(root, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", `+refs/heads/${branch}:${mine}`]);
    tip = await git(root, ["rev-parse", "--verify", `${mine}^{commit}`]);
  } finally {
    // Also when the fetch failed: it may have written the ref first. Deleting one that is not there is no error.
    await gitTry(root, ["update-ref", "-d", mine]);
  }
  await refuseUnpushed(root, branch, tip, fetched);
  await git(root, ["update-ref", `refs/heads/${branch}`, tip]);
  await git(root, ["update-ref", `refs/remotes/origin/${branch}`, tip]);
  return tip;
}

/** Whether a worktree other than `own` has `branch` checked out (the main checkout included). */
async function heldElsewhere(root: string, branch: string, own?: string | null): Promise<boolean> {
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const list = (await gitTry(root, ["worktree", "list", "--porcelain"])) ?? "";
  return list.split("\n\n").some((entry) => {
    const tree = /^worktree (.+)$/m.exec(entry)?.[1];
    return !!tree && entry.split("\n").includes(`branch refs/heads/${branch}`) && (!own || real(tree) !== real(own));
  });
}

/** Whether a run of `branch`, here at `head`, starts from origin's tip instead (branchHead). */
export async function startsFromOrigin(root: string, branch: string, head: string, remoteTip: string, own?: string | null): Promise<boolean> {
  return head !== remoteTip && !(await heldElsewhere(root, branch, own)) && (await originSupersedes(root, branch, head, remoteTip));
}

/**
 * The commit a run of a named branch starts from, the local branch moved to it. A branch pushed from another machine
 * has no local ref here; without one, the worktree the run makes would create the branch fresh from this checkout's
 * HEAD, and the change would vanish (a rebase of it onto the default branch is empty, which reads as "already
 * landed"). A local branch origin has superseded (behind origin, or a tip origin held before the author rebased and
 * force-pushed it from another worktree) starts from origin's tip: run from the stale copy, the PR station found
 * origin holding commits the run never had and stopped the run (ct-102399, ct-102339, ct-101957). A local branch with
 * commits of its own keeps them, and so does one checked out in a worktree other than `own` (the run's own earlier
 * tree, which the run resets to the change): moving it there would leave that checkout showing a staged revert of the
 * author's rebase. Empty when neither this checkout nor origin has the branch.
 */
export async function branchHead(root: string, branch: string, own?: string | null): Promise<{ head: string; remote_tip: string }> {
  const remote_tip = await originTip(root, branch);
  let head = await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).catch(() => "");
  if (!head && remote_tip) {
    await git(root, ["branch", "--quiet", "--no-track", branch, remote_tip]);
    head = remote_tip;
  } else if (head && remote_tip && (await startsFromOrigin(root, branch, head, remote_tip, own))) {
    await git(root, ["update-ref", `refs/heads/${branch}`, remote_tip, head]);
    head = remote_tip;
  }
  return { head, remote_tip };
}

/** The commit branchHead would start a run of `branch` from, read without moving a ref; "" when neither this checkout nor origin has the branch. */
export async function branchStart(root: string, branch: string): Promise<string> {
  const remote = (await originCommit(root, branch)) || "";
  const head = (await gitTry(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) || "";
  return !head || (remote && (await startsFromOrigin(root, branch, head, remote))) ? remote : head;
}

/** Origin's default branch as it stands now, else as last fetched here; "" when this checkout knows none. */
export async function defaultBranchTip(root: string): Promise<string> {
  const main = ((await gitTry(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])) || "origin/main").replace(/^origin\//, "");
  return (await originCommit(root, main)) || (await gitTry(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${main}`])) || "";
}

/** Whether a flow takes a finished branch and lands it, so a branch with no commits gives it nothing to do. A segment that only checks, judges or deploys a branch may well be given one main already holds. */
export function landsBranch(graph: Pick<WorkflowGraph, "takes" | "kind" | "shipped">): boolean {
  return !!graph.takes?.includes("branch") && (graph.kind === "line" || !!graph.shipped?.includes("ship"));
}

/**
 * Why a run that lands `branch` has nothing to land from `tip`, or null: origin's default branch, asked now, already
 * holds it. Run anyway, its stations would test and review main's own commit and Land would report it landed. Moves no
 * ref. Null too when this checkout knows no default branch of origin's, or git cannot compare the two.
 */
export async function nothingBeyondMain(root: string, branch: string, tip: string): Promise<string | null> {
  const main = ((await gitTry(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])) || "origin/main").replace(/^origin\//, "");
  const on = await defaultBranchTip(root);
  if (!on || !(await isAncestor(root, tip, on).catch(() => false))) return null;
  return `${branch} has no commits that ${main} lacks (${main} already holds its tip, ${tip.slice(0, 10)}), so there is nothing to test or land. If the change has landed, it is done; otherwise commit it on ${branch}, push it, and run this again`;
}
