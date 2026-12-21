// What a subject station (runner.ts executeSubjectNode) keeps of the brief it sent. A runner that stops while the
// station waits (a restart, a machine asleep) is resumed by its daemon at that station, and the station ran from its
// start again: ct-113672's Fix findings sent its session the same findings three times in one visit, each quoting the
// first review's panel stamp, and each cost the session a turn on a change that had not moved (ct-114674). So the
// station keeps the brief in the run's checkpoint while it waits, and a resumed one waits on it again.
import { c } from "../colors.js";
import { runWorktreePath } from "./subjectStation.js";

/** The brief as the checkpoint keeps it (`<node>.brief`): the visit it went in, when, the session's transcript length
 *  and delivery the wait under way counts from, and whether the hold told the session it holds (subjectHold.ts). */
export type BriefLeft = { visit: string; sentAt: number; count: number; at: number; delivery: boolean; told?: boolean };

const key = (nodeId: string) => `${nodeId}.brief`;

/** The brief the station already sent in this visit, or null when it sends one. A new attempt clears it with the
 *  visits (runResume.ts clearVisits), so `cast workflow resume` sends anew. */
export function briefLeft(context: Record<string, string>, nodeId: string): BriefLeft | null {
  try {
    const left = JSON.parse(context[key(nodeId)] ?? "null");
    return left && left.visit === (context[`${nodeId}.visits`] ?? "") && typeof left.sentAt === "number" && typeof left.count === "number" && typeof left.at === "number" ? left : null;
  } catch {
    return null;
  }
}

/** Keeps `first` in the context and the checkpoint, and each change to it after; `drop` once the station ends. */
export function keepBrief(context: Record<string, string>, nodeId: string, first: BriefLeft, checkpoint?: () => void) {
  let now = first;
  const keep = (more: Partial<BriefLeft>) => {
    now = { ...now, ...more };
    context[key(nodeId)] = JSON.stringify(now);
    checkpoint?.();
  };
  keep({});
  return { get now() { return now; }, keep, drop: () => { delete context[key(nodeId)]; } };
}

/** The run's worktree as a brief finds it (snapshotRunTree): the refreeze carries what the session changes there after. */
export async function recordBriefTree(cwd: string, context: Record<string, string>): Promise<void> {
  const tree = await runWorktreePath(cwd, context["worktree"]);
  if (!tree || !context["run_dir"]) return;
  const { snapshotRunTree } = await import("./flowChange.js");
  await snapshotRunTree(tree, context["run_dir"]).catch((err: Error) => {
    console.log(`${c.yellow}  could not record the run's worktree before the brief (${err.message.split("\n")[0]}): the refreeze carries every uncommitted file there${c.reset}`);
  });
}
