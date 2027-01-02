import { PREPARING_REPORT_MS } from "@codecast/shared/contracts/runStart";

/**
 * Report that this machine is still making the run's worktree while `work` runs: at once, then every `everyMs`. Without
 * it the server cannot tell a run waiting its turn in the materialize slot from one whose launcher died (ct-121887). A
 * report that fails is left to the next one, and none holds up `work` or its result.
 */
export async function reportingAlive<T>(report: () => Promise<unknown>, work: () => Promise<T>, everyMs = PREPARING_REPORT_MS): Promise<T> {
  const tell = () => { void Promise.resolve().then(report).catch(() => {}); };
  tell();
  const timer = setInterval(tell, everyMs);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}
