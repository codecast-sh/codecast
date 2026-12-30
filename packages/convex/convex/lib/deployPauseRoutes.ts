// Deploy controls and the handoff from the signing Mac to a Linux release machine.
import type { HttpRouter } from "convex/server";
import { api } from "../_generated/api";
import { registerCliRoute } from "./cliRoute";

export function registerDeployPauseRoutes(http: HttpRouter): void {
  registerCliRoute(http, "/cli/deploys/queue-finalize", async (ctx, body) => ctx.runMutation(api.deployTargetRequest.queueFinalize, body), { forwardDeviceId: true });
  registerCliRoute(http, "/cli/deploys/release-token", async (ctx, body) => (await import("../releaseToken")).giveReleaseToken(ctx, body));
  registerCliRoute(http, "/cli/deploys/pause/status", async (ctx, body) => ctx.runQuery(api.deployPause.status, body));
  registerCliRoute(http, "/cli/deploys/pause", async (ctx, body) => ctx.runMutation(api.deployPause.pause, body));
  registerCliRoute(http, "/cli/deploys/pause/lift", async (ctx, body) => ctx.runMutation(api.deployPause.lift, body));
  registerCliRoute(http, "/cli/deploys/pause/grant", async (ctx, body) => ctx.runMutation(api.deployPause.grant, body));
  registerCliRoute(http, "/cli/deploys/rollback", async (ctx, body) => ctx.runMutation(api.deployRollback.rollback, body));
}
