/**
 * The runs live on this machine, as the daemon and `cast land` both read them:
 * the server's running and paused runs here (a run at a card, or one a restart
 * left without a runner) and every run a live runner here holds. A run waiting
 * at a hold or a card has no process in its tree and can sit idle for days, so
 * only this set tells whether a run tree may go (worktreeGc.ts, land/scan.ts).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { liveRunnerPid, runnerPidFile } from "./runResume.js";

export type LiveRunsOnDevice = { runs?: Array<{ run_id: string; status: string; current_node_id: string | null; updated_at: number; restart_at?: number | null; attempt?: number }>; failed?: string[] };

/** Whether a run is pending, running or paused, on whichever machine; null when that cannot be read. */
export type RunLive = (runId: string) => Promise<boolean | null>;

/** RunLive as the server answers it through `post`. A run it no longer has is over. */
export const runLiveVia = (post: (route: string, body: Record<string, any>, opts?: { throwOnError?: boolean }) => Promise<any>): RunLive => async (runId) => {
  const read = await post("/cli/workflow-runs/list", { run_id: runId, limit: 1, slim: true }, { throwOnError: true }).catch(() => null);
  return Array.isArray(read?.runs) ? ["pending", "running", "paused"].includes(String(read.runs[0]?.status ?? "")) : null;
};

// The server answers at most this many runs of a status (workflow_runs.liveRunsForDevice).
export const LIVE_RUNS_PAGE = 100;

/** The server's live runs on this machine, or null when it cannot be asked or did not answer. */
export async function readLiveRunsOnDevice(): Promise<LiveRunsOnDevice | null> {
  const log = console.log;
  console.log = console.error;
  try {
    const { convexClient } = await import("../remote/convexClient.js");
    const { deviceId } = await import("../remote/device.js");
    const convex = await convexClient({ timeoutMs: 30_000 });
    const data = await convex.client.mutation(convex.api.workflow_runs.liveRunsForDevice, { api_token: convex.token, device: deviceId() });
    return data && !("error" in data) ? data : null;
  } catch {
    return null;
  } finally {
    console.log = log;
  }
}

/** The ids of the live runs, or null when the server could not say or its answer may be cut short. */
export function liveRunIdsOf(data: LiveRunsOnDevice | null | undefined): Set<string> | null {
  if (!data?.runs) return null;
  for (const status of ["running", "paused"]) if (data.runs.filter((r) => r.status === status).length >= LIVE_RUNS_PAGE) return null;
  const ids = new Set(data.runs.map((r) => String(r.run_id)));
  for (const id of localRunnerIds()) ids.add(id);
  return ids;
}

/** The runs a live runner on this machine holds, read from their pid files alone. */
export function localRunnerIds(): Set<string> {
  const ids = new Set<string>();
  try {
    for (const f of fs.readdirSync(path.dirname(runnerPidFile("run")))) {
      const id = f.endsWith(".pid") ? f.slice(0, -4) : null;
      if (id && liveRunnerPid(id)) ids.add(id);
    }
  } catch { /* no runner has run here */ }
  return ids;
}
