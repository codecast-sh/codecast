// `cast ws destroy` refuses a worktree a live run on this machine works in. Sessions destroy their trees as routine
// cleanup once their change lands, while the run that landed it still waits at Go live for the deploy, sometimes for
// hours: ct-114604's session destroyed the checkout its run started from, every read the wait made failed from then
// on, and the run stopped at Deploy stuck though its deploy had gone live.
import * as path from "node:path";
import { readState } from "./contract.js";
import { WORKTREES_DIR } from "./lifecycle.js";
import { runsWorkingIn } from "../workflow/runDirs.js";

/** The live runs on this machine: the server's, with every run a live runner here holds; the runners alone when the
 *  server cannot say. */
async function liveRunIdsHere(): Promise<Iterable<string>> {
  const { liveRunIdsOf, localRunnerIds, readLiveRunsOnDevice } = await import("../workflow/liveRuns.js");
  return liveRunIdsOf(await readLiveRunsOnDevice()) ?? localRunnerIds();
}

/** Why workspace `name` may not be destroyed now, or null when no live run works in it. */
export async function runsUsingWorkspace(repoRoot: string, name: string, liveRunIds: () => Promise<Iterable<string>> = liveRunIdsHere): Promise<string | null> {
  const tree = readState(repoRoot, name)?.path ?? path.join(repoRoot, WORKTREES_DIR, name);
  const runs = runsWorkingIn(repoRoot, tree, await liveRunIds());
  if (!runs.length) return null;
  const named = runs.map((r) => (r.taskId ? `${r.taskId} (run ${r.runId})` : `run ${r.runId}`));
  const show = runs[0].taskId ?? runs[0].runId;
  return `refused: ${name} is in use by ${runs.length > 1 ? "live runs" : "a live run"}: ${named.join(", ")}. Removing it now fails every read the run makes there, and a run waits at Go live for hours after it lands. Destroy it once the run has ended (cast workflow show ${show}), or pass --despite-runs to remove it anyway.`;
}
