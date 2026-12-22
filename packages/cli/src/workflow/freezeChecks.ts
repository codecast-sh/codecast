// The reasons a change cannot be frozen or put in its run's worktree that reading alone finds, apart from the freeze
// (flowChange.ts) so `cast flow run` asks them before it makes anything (flowStartChecks.ts).
import type { RunHands } from "../lineTrialBranch.js";
import { gitTry } from "../wipSnapshot.js";

type Left = Array<{ path: string; why: string }>;

/** Why a session's previewed change has no file to freeze, or null when it has. */
export function nothingToFreeze({ session, paths, held, leftOut }: { session: string; paths: string[]; held: Left; leftOut: Left }): string | null {
  if (paths.length) return null;
  return `Session ${session} wrote nothing here that can go in a change${held.length ? ` (held: ${held.map((h) => `${h.path}, ${h.why}`).join("; ")})` : ""}${leftOut.length ? ` (left out: ${leftOut.map((l) => `${l.path}, ${l.why}`).join("; ")})` : ""}`;
}

/**
 * Throw why an earlier run's tree on another branch cannot be set aside for `branch` (putChangeInWorktree), reading
 * only. Returns the branch it is on and the processes in it that setting it aside stops, or refuses on when they do
 * not stop; null when it is on `branch` already.
 */
export async function checkEarlierTree(slug: string, earlier: string, branch: string, hands?: RunHands): Promise<{ on: string; busy: string[] } | null> {
  const on = await gitTry(earlier, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (on === branch) return null;
  if (!on) throw new Error(onNoBranchWords(slug, earlier, branch));
  const { treeAtWork } = await import("../lineTrialBranch.js");
  return { on, busy: (await treeAtWork(earlier, hands)).busy.map((p) => `${p.command || "?"} ${p.pid}`) };
}
export const onNoBranchWords = (slug: string, earlier: string, branch: string) =>
  `The run's worktree ${earlier} is on no branch, so it cannot go onto the change's branch ${branch}: keep what it holds on a branch, release it (cast ws destroy ${slug}), then run this change again`;
