// The CLI's code change routes (docs/architecture/changes.md CH16), kept out of http.ts, which may not grow.
// `/cli/changes/mark-deploy` is the deploy marker's, not this object's.
import type { HttpRouter } from "convex/server";
import { api } from "../_generated/api";
import { registerCliRoute } from "./cliRoute";

export function registerCodeChangeRoutes(http: HttpRouter): void {
  registerCliRoute(http, "/cli/code-changes/resolve", async (ctx, body) => ctx.runMutation(api.codeChanges.resolveFromCli, body));
  registerCliRoute(http, "/cli/code-changes/list", async (ctx, body) => ctx.runQuery(api.codeChanges.listFromCli, body));
  registerCliRoute(http, "/cli/code-changes/get", async (ctx, body) => ctx.runQuery(api.codeChanges.getFromCli, body));
  registerCliRoute(http, "/cli/code-changes/update", async (ctx, body) => ctx.runMutation(api.codeChanges.updateFromCli, body));
  registerCliRoute(http, "/cli/code-changes/link", async (ctx, body) => ctx.runMutation(api.codeChanges.linkFromCli, body));
  registerCliRoute(http, "/cli/code-changes/drop", async (ctx, body) => ctx.runMutation(api.codeChanges.dropFromCli, body));
  registerCliRoute(http, "/cli/code-changes/note", async (ctx, body) => ctx.runMutation(api.codeChanges.noteFromCli, body));
  registerCliRoute(http, "/cli/code-changes/switch", async (ctx, body) => ctx.runMutation(api.systemConfig.setChangeSwitch, body));
  registerCliRoute(http, "/cli/code-changes/replaced", async (ctx, body) => ctx.runMutation(api.codeChanges.replacedFromCli, body));
}
