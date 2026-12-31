// The CLI routes for workflow runs (`cast flow`, `cast workflow`, and the runner's own calls), kept out of http.ts,
// which may not grow.
import type { HttpRouter } from "convex/server";
import { api } from "../_generated/api";
import { registerCliRoute } from "./cliRoute";

export function registerWorkflowRunRoutes(http: HttpRouter): void {
  registerCliRoute(http, "/cli/workflow-runs/create", async (ctx, body) => ctx.runMutation(api.workflow_runs.createFromCli, body));
  registerCliRoute(http, "/cli/workflow-runs/placement", async (ctx, body) => ctx.runQuery(api.runPlacement.check, body));
  registerCliRoute(http, "/cli/workflow-runs/get", async (ctx, body) => ctx.runMutation(api.workflow_runs.getForDaemon, body));
  registerCliRoute(http, "/cli/workflow-runs/progress", async (ctx, body) => ctx.runMutation(api.workflow_runs.updateProgress, body));
  registerCliRoute(http, "/cli/workflow-runs/preparing", async (ctx, body) => ctx.runMutation(api.workflow_runs.reportPreparing, body));
  registerCliRoute(http, "/cli/workflow-runs/move-branch", async (ctx, body) => ctx.runMutation(api.workflow_runs.moveBranch, body));
  registerCliRoute(http, "/cli/workflow-runs/admit", async (ctx, body) => ctx.runMutation(api.workflow_runs.admitToStation, body));
  registerCliRoute(http, "/cli/workflow-runs/gate", async (ctx, body) => ctx.runMutation(api.workflow_runs.pauseAtGate, body));
  registerCliRoute(http, "/cli/workflow-runs/poll-gate", async (ctx, body) => ctx.runMutation(api.workflow_runs.pollGateResponse, body));
  registerCliRoute(http, "/cli/workflow-runs/live-on-device", async (ctx, body) => ctx.runMutation(api.workflow_runs.liveRunsForDevice, body));
  registerCliRoute(http, "/cli/workflow-runs/set-primary", async (ctx, body) => ctx.runMutation(api.workflow_runs.setPrimarySession, body));
  registerCliRoute(http, "/cli/workflow-runs/respond-gate", async (ctx, body) => ctx.runMutation(api.workflow_runs.respondToGateFromCli, body));
  // `cast workflow reask`: a run's decision asked again by the stations as they are now.
  registerCliRoute(http, "/cli/workflow-runs/reask", async (ctx, body) => ctx.runMutation(api.workflow_runs.reaskFromCli, body));
  registerCliRoute(http, "/cli/workflow-runs/resume", async (ctx, body) => ctx.runMutation(api.failedRunResume.resumeFromCli, body));
  registerCliRoute(http, "/cli/workflow-runs/ingest", async (ctx, body) => ctx.runMutation(api.workflow_runs.ingestSnapshot, body));
  registerCliRoute(http, "/cli/workflow-runs/graph", async (ctx, body) => ctx.runMutation(api.flowLibrary.attachRunGraph, body));
  registerCliRoute(http, "/cli/workflow-runs/by-external", async (ctx, body) => ctx.runQuery(api.workflow_runs.getByExternalRun, body));
  // the-line.md L8: `cast workflow runs [--task|--plan]`, one list across workflows.
  registerCliRoute(http, "/cli/workflow-runs/list", async (ctx, body) => ctx.runQuery(api.workflow_runs.listRunsFromCli, body));
  registerCliRoute(http, "/cli/workflow-runs/cancel", async (ctx, body) => ctx.runMutation(api.workflow_runs.cancelFromCli, body));
}
