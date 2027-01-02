// The CLI routes for our own CI runner (ciVerdicts.ts, ciLeases.ts), kept out of http.ts, which may not grow.
import type { HttpRouter } from "convex/server";
import { api, internal } from "../_generated/api";
import { registerCliRoute } from "./cliRoute";

export function registerCiRoutes(http: HttpRouter): void {
  // Our own CI runner's verdict per commit (ciVerdicts.ts): logs upload through /cli/images/upload-url first.
  registerCliRoute(http, "/cli/ci/record", async (ctx, body) => ctx.runMutation(api.ciVerdicts.record, body));
  for (const r of ["show", "log"] as const) registerCliRoute(http, `/cli/ci/${r}`, async (ctx, body) => ctx.runQuery(api.ciVerdicts[r], body));
  // Every runner verdict since a time, a page at a time, for `cast ci failures` (ciFailures.ts).
  registerCliRoute(http, "/cli/ci/failures", async (ctx, body) => ctx.runQuery(api.ciFailures.runs, body));
  // Which pool host runs a commit's CI (ciLeases.ts): enqueue what landed on main, claim one sha, heartbeat, finish.
  for (const r of ["enqueue", "claim", "heartbeat", "finish", "release"] as const) registerCliRoute(http, `/cli/ci/lease/${r}`, async (ctx, body) => ctx.runMutation(api.ciLeases[r], body));
  registerCliRoute(http, "/cli/ci/gate", async (ctx, body) => ctx.runMutation(api.ciLeases.gate, body));
  // How long approved changes wait in the repository's own merge queue (ciClog.ts).
  registerCliRoute(http, "/cli/ci/queue", async (ctx, body) => ctx.runMutation(api.ciClog.reportQueue, body));
  registerCliRoute(http, "/cli/ci/request", async (ctx, body) => ctx.runMutation(api.ciLeases.request, body));
  registerCliRoute(http, "/cli/ci/request/end", async (ctx, body) => ctx.runMutation(api.ciLeases.giveUp, body));
  // Posts the commit's stored state to GitHub within this request (ciPost.ts): no scheduled job.
  registerCliRoute(http, "/cli/ci/post", async (ctx, body) => ctx.runAction(internal.ciPost.now, body));
  // Which machines may speak for the CI (ciRunners.ts).
  registerCliRoute(http, "/cli/ci/runners", async (ctx, body) => ctx.runQuery(api.ciRunners.list, body));
  registerCliRoute(http, "/cli/ci/runners/set", async (ctx, body) => ctx.runMutation(api.ciRunners.set, body));
  registerCliRoute(http, "/cli/ci/lease/register-pool", async (ctx, body) => ctx.runMutation(api.ciLeases.registerPool, body));
  registerCliRoute(http, "/cli/ci/lease/pending", async (ctx, body) => ctx.runQuery(api.ciLeases.pending, body));
  // The Ship-to-Live page's rows, one route per table (shipToLive.ts, read by scripts/ship-to-live/fetch.ts).
  for (const r of ["runs", "grants", "ciLeases", "deploys"] as const) registerCliRoute(http, `/cli/ship-to-live/${r}`, async (ctx, body) => ctx.runQuery(api.shipToLive[r], body));
}
