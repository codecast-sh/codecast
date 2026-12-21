// Removing a worktree refuses while a live run on this machine works in it (runDirs.ts treesOfRun): sessions destroy
// their trees as routine cleanup once their change lands, while the run that landed it still waits at Go live for
// the deploy, sometimes for hours.
import { runsWorkingIn } from "../workflow/runDirs.js";

/** The live runs on this machine: the server's, with every run a live runner here holds; the runners alone when the
 *  server cannot say. */
async function liveRunIdsHere(): Promise<ReadonlySet<string>> {
  const { liveRunIdsOf, localRunnerIds, readLiveRunsOnDevice } = await import("../workflow/liveRuns.js");
  return liveRunIdsOf(await readLiveRunsOnDevice()) ?? localRunnerIds();
}

/** Why worktree `name` may not be removed now, or null when no live run works in it. The server is asked only when a
 *  run's checkpoint names the tree. */
export async function runsUsingWorkspace(repoRoot: string, name: string, liveRunIds: () => Promise<ReadonlySet<string>> = liveRunIdsHere): Promise<string | null> {
  const named = runsWorkingIn(repoRoot, name);
  if (!named.length) return null;
  const live = await liveRunIds();
  const runs = named.filter((r) => live.has(r.runId));
  if (!runs.length) return null;
  const shown = runs.map((r) => (r.taskId ? `${r.taskId} (run ${r.runId})` : `run ${r.runId}`));
  return `refused: ${name} is in use by ${runs.length > 1 ? "live runs" : "a live run"}: ${shown.join(", ")}. Removing it now fails every read the run makes there, and a run waits at Go live for hours after it lands. Destroy it once the run has ended (cast workflow show ${runs[0].taskId ?? runs[0].runId}), or pass --despite-runs to remove it anyway.`;
}
