// The CLI routes for a role's settings (`cast role failover|autonomy|limits|authority|reports`), kept out of http.ts,
// which may not grow.
import type { HttpRouter } from "convex/server";
import { api } from "../_generated/api";
import { registerCliRoute } from "./cliRoute";

export function registerRoleSettingRoutes(http: HttpRouter): void {
  // Whether the failover may move it (roleFailover.ts).
  registerCliRoute(http, "/cli/role/failover", async (ctx, body) => ctx.runMutation((api as any).roleFailover.setStaysPut, body));
  // The switch (org-staffing.md S23.1) and the limits. /trust and /caps stay one
  // release for older CLIs; both pairs run the same mutation.
  registerCliRoute(http, "/cli/role/autonomy", async (ctx, body) => ctx.runMutation(api.orgRoles.setTrust, body));
  registerCliRoute(http, "/cli/role/trust", async (ctx, body) => ctx.runMutation(api.orgRoles.setTrust, body));
  registerCliRoute(http, "/cli/role/limits", async (ctx, body) => ctx.runMutation(api.orgRoles.setCaps, body));
  registerCliRoute(http, "/cli/role/caps", async (ctx, body) => ctx.runMutation(api.orgRoles.setCaps, body));
  registerCliRoute(http, "/cli/role/authority", async (ctx, body) => ctx.runMutation((api as any).orgRoles.setAuthority, body));
  registerCliRoute(http, "/cli/role/reports", async (ctx, body) => ctx.runMutation(api.orgRoles.setReports, body));
}
