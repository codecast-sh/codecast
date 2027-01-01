export type SchedAccent = "running" | "attention" | "paused" | "normal";
export function schedAccent(task: { status: string; last_run_failed?: boolean; last_run_needs_attention?: boolean }): SchedAccent {
  if (task.status === "running") return "running";
  if (task.status === "failed" || task.last_run_failed || task.last_run_needs_attention) return "attention";
  if (task.status === "paused" || task.status === "completed") return "paused";
  return "normal";
}

/** The accent a row wears while its run goes, as a running row's does: the run goes before a failed last run, and the red mark is
 *  back once the run ends. A paused trigger whose run goes on keeps its paused look. */
export const accentWhileRunning = (accent: SchedAccent, runLive: boolean): SchedAccent => (runLive && accent === "attention" ? "paused" : accent);
