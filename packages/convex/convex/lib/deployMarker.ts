// What a deploy marker says (docs/architecture/deploys.md DP1): the shape recordDeployMarker (deploys.ts) records as a
// deploy, and every path that reports one (a GitHub run or status, a push, a live reader, a backfill) builds.

import type { Doc, Id } from "../_generated/dataModel";

export type DeployMarker = {
  workspace: string;
  team_id?: Id<"teams">;
  project_id?: Id<"projects">;
  /** The surface or environment the marker names. */
  target: string;
  sha?: string;
  version?: string;
  repository?: string;
  source: string;
  source_id?: Id<"event_sources">;
  event_id?: Id<"external_events">;
  url?: string;
  previous_sha?: string;
  commits?: NonNullable<Doc<"deploys">["commits"]>;
  /** The fixes it carried, when the marker knows them (a flow run's own task); the history's rule adds the rest. */
  carries?: Doc<"deploys">["carries"];
  /** The personal flow run whose end recorded it (lib/runDeploy.ts): always a deploy of its own, one per run. */
  ship_run?: Id<"workflow_runs">;
  /** A deploy recorded after the fact (a backfill): no trigger fires for it. */
  quiet?: true;
  started_by?: Doc<"deploys">["started_by"];
  /** What the marker says happened: live (the default), still running, failed, or cancelled before it went out. */
  status?: "live" | "running" | "failed" | "cancelled";
  /**
   * The Actions run the marker reports (its id, `/attempts/N` for a rerun): such a marker speaks only for that run's
   * deploy, and a deploy already tied to another run is never its match.
   */
  workflow_run?: string;
  /** The run's name named `sha`: it corrects the run's head an earlier delivery recorded before GitHub filled the name in. */
  sha_named?: true;
  /** The run was started by a workflow_dispatch, the way codecast sends a deploy (deployDispatch.send). */
  dispatched?: true;
  /** When what it reports began (a run's start), when that is earlier than `at`: a new deploy's created_at. */
  started_at?: number;
  note?: string;
  /** Its GitHub run ended without a runner taking any job: it failed having tried nothing (deploySendHold.ts deployRan). */
  no_runner?: true;
  /** Uncommitted files under the target's sources that went out with the sha. */
  dirty?: number;
  ship_pass_id?: Id<"ship_passes">;
  /** The deploy the marker finishes (dp-N), when the deploy path knows it: its sha is what actually went out. */
  deploy?: string;
  /** The hostname of the machine that pushed. */
  machine?: string;
  /** Which push path sent it. The dev watcher's pushes are dev pushes (recordDevPush), never markers. */
  pushed_via?: "deploy.sh";
  /** Names the push put on the target and took off it (`fn:`, `http:`, `index:`, `table:`). */
  adds?: string[];
  drops?: string[];
  /** When the push's diff read prod (adderOf), by the server's clock. */
  changes_read_at?: number;
  /**
   * The marker reports a push its deploy path just made (`cast ship mark`, a ship pass's deploy step), not a report of
   * a deploy already made (a live reader, a GitHub status, a backfill, a past deploy).
   */
  push?: boolean;
  at: number;
};
