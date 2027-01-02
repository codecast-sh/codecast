// The reasons a change cannot be frozen or put in its run's worktree that reading alone finds, apart from the freeze
// (flowChange.ts) so `cast flow run` asks them before it makes anything (flowStartChecks.ts).
import type { RunHands } from "../lineTrialBranch.js";
import { gitTry } from "../wipSnapshot.js";

type Left = Array<{ path: string; why: string }>;

/** Why a run cannot take `branch`'s worktree `tree` over: it may not be released. */
export const keptWords = (tree: string, branch: string | null, why: string) =>
  `The worktree ${tree}${branch ? `, on ${branch},` : ""} cannot be released (${why}), so this run cannot take its place. Nothing in it was changed. Start the run on another machine (--device), or once that worktree may go`;

/** keptWords, as the start of a placed run tells it from every other refusal (placedChange.ts startPlacedChange). */
export class KeptTreeError extends Error {}
export const keptTree = (tree: string, branch: string | null, why: string) => new KeptTreeError(keptWords(tree, branch, why));

/** Throw when a file named to join a change (`cast flow refreeze --add`) has nothing to take, before any branch moves. */
export function refuseMissing(root: string, add: readonly string[], found: readonly string[]): void {
  const missing = add.filter((p) => !found.includes(p));
  if (missing.length) throw new Error(`Nothing was sent: ${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} no uncommitted change in ${root}. --add takes a changed file's exact path from the top of the repository`);
}

/** Why a session's previewed change has no file to freeze, or null when it has. */
export function nothingToFreeze({ session, paths, held, leftOut }: { session: string; paths: string[]; held: Left; leftOut: Left }): string | null {
  if (paths.length) return null;
  return `Session ${session} wrote nothing here that can go in a change${held.length ? ` (held: ${held.map((h) => `${h.path}, ${h.why}`).join("; ")})` : ""}${leftOut.length ? ` (left out: ${leftOut.map((l) => `${l.path}, ${l.why}`).join("; ")})` : ""}`;
}

/**
 * Throw when an earlier run's tree on no branch holds anything the run would lose by making it afresh: a file not
 * committed, or a commit neither under `tips` nor ever on origin's `branch`. Reads only.
 */
export async function refuseLooseTree(slug: string, earlier: string, branch: string, tips: string[]): Promise<void> {
  const { uncommitted } = await import("./runBranch.js");
  const { originHeld } = await import("./originBranch.js");
  const at = await gitTry(earlier, ["rev-parse", "HEAD"]);
  if (at && !uncommitted(earlier) && (await originHeld(earlier, branch, at, tips))) return;
  throw new Error(`The run's worktree ${earlier} is on no branch, so it cannot go onto the change's branch ${branch}: keep what it holds on a branch, release it (cast ws destroy ${slug}), then run this change again`);
}

/**
 * Throw when an earlier run's tree on `on`, another branch than the change's, holds an uncommitted file that sessions of
 * `task` alone are not known to have written: setting the tree aside commits what it holds there, and only the task's
 * own work is the run's to commit. Read from the transcripts as a session's change is (attributeEdits). Reads only.
 */
export async function refuseOthersLeftovers(earlier: string, on: string, task: string, hands?: RunHands): Promise<void> {
  const { uncommittedPaths } = await import("./runBranch.js");
  const paths = uncommittedPaths(earlier);
  if (!paths.length) return;
  const { attributeEdits } = await import("../land/attribute.js");
  const { attributionSince } = await import("../land/shipCheckout.js");
  const { sessionMatches } = await import("./flowChangeFile.js");
  let unread: string | null = null;
  const own = await (hands?.taskSessions?.(task) ?? Promise.reject(new Error("nobody to ask"))).catch((err: Error) => { unread = err.message.split("\n")[0]; return [] as string[]; });
  const { sessions } = attributeEdits(earlier, paths, { since: attributionSince(earlier, paths) });
  const others = paths.filter((p) => {
    const wrote = sessions.filter((s) => s.edits.has(p));
    return !wrote.length || wrote.some((s) => !own.some((id) => sessionMatches(s, id)));
  });
  if (!others.length) return;
  const named = others.slice(0, 5).join(", ") + (others.length > 5 ? `, and ${others.length - 5} more` : "");
  throw new Error(`The run's worktree ${earlier} is on ${on} and holds ${others.length} uncommitted file${others.length === 1 ? "" : "s"} that no session of ${task} alone is known to have written (${named})${unread ? `; which sessions worked on ${task} could not be read: ${unread}` : ""}. The run would have to commit ${others.length === 1 ? "it" : "them"} to take the worktree over, so it did not start and nothing was changed: commit or move ${others.length === 1 ? "it" : "them"} first, or start the run on another machine (--device)`);
}

/**
 * Throw why an earlier run's tree on another branch, or on none, cannot be set aside for `branch`
 * (putChangeInWorktree), reading only. `repo` is the checkout it was made from, `tips` are commits the change is known
 * to hold. Returns the branch it is on (null for none) and the processes in it that setting it aside stops, or refuses
 * on when they do not stop; null when it is on `branch` already.
 */
export async function checkEarlierTree(slug: string, earlier: string, branch: string, tips: string[], task: string, repo: string, hands?: RunHands): Promise<{ on: string | null; busy: string[] } | null> {
  const on = await gitTry(earlier, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  // On the change's own branch the tree is reset to its tip rather than released, so a hold on the whole host lets it go on.
  const kept = on === branch ? (await import("../workspace/treePolicy.js")).heldItself(earlier) : await (await import("../worktreeGc.js")).releaseKeepReason(repo, earlier);
  if (kept) throw keptTree(earlier, on, kept);
  if (on === branch) return null;
  if (!on) await refuseLooseTree(slug, earlier, branch, tips);
  else await refuseOthersLeftovers(earlier, on, task, hands);
  const { treeAtWork } = await import("../lineTrialBranch.js");
  return { on, busy: (await treeAtWork(earlier, hands)).busy.map((p) => `${p.command || "?"} ${p.pid}`) };
}
