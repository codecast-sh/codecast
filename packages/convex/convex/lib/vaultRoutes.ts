// Vault (docs/architecture/vault.md, convex/secrets.ts): `cast vault`. Only
// read answers with values, and redaction-values for a daemon from before
// redaction-digests; the rest with metadata.
import { VAULT_DEVICE_HEADER, VAULT_TRIGGER_HEADER } from "@codecast/shared/contracts/secretRules";
import type { HttpRouter } from "convex/server";
import { api } from "../_generated/api";
import { registerCliRoute } from "./cliRoute";
import { redactionReply } from "./redactionPages";

export function registerVaultRoutes(http: HttpRouter): void {
  const cliRoute = (path: string, handler: Parameters<typeof registerCliRoute>[2]) => registerCliRoute(http, path, handler);
  cliRoute("/cli/vault/list", async (ctx, body) => ctx.runQuery((api as any).secrets.list, body));
  cliRoute("/cli/vault/show", async (ctx, body) => ctx.runQuery((api as any).secrets.show, body));
  cliRoute("/cli/vault/events", async (ctx, body) => ctx.runQuery((api as any).secrets.events, body));
  cliRoute("/cli/vault/create", async (ctx, body) => ctx.runAction((api as any).secrets.create, body));
  cliRoute("/cli/vault/rotate", async (ctx, body) => ctx.runAction((api as any).secrets.rotate, body));
  cliRoute("/cli/vault/refresh", async (ctx, body) => ctx.runAction((api as any).secrets.refresh, body));
  cliRoute("/cli/vault/update", async (ctx, body) => ctx.runMutation((api as any).secrets.updateMeta, body));
  cliRoute("/cli/vault/read", async (ctx, body, request) => {
    const from = { device_id: request.headers.get(VAULT_DEVICE_HEADER) ?? undefined, trigger: request.headers.get(VAULT_TRIGGER_HEADER) ?? undefined };
    return ctx.runAction((api as any).secrets.cliRead, { ...body, ...from });
  });
  cliRoute("/cli/vault/request", async (ctx, body) => ctx.runMutation((api as any).secrets.request, body));
  cliRoute("/cli/vault/fulfill", async (ctx, body) => ctx.runAction((api as any).secrets.fulfill, body));
  cliRoute("/cli/vault/rm", async (ctx, body) => ctx.runMutation((api as any).secrets.remove, body));
  for (const [path, fn] of [["ask-first", "setAskFirst"], ["touch-id", "setTouchId"]]) cliRoute(`/cli/vault/${path}`, async (ctx, body) => ctx.runMutation((api as any).secrets[fn], body));
  cliRoute("/cli/vault/restrict", async (ctx, body) => ctx.runMutation((api as any).vaultAccess.setAccess, body));
  cliRoute("/cli/vault/admins-only", async (ctx, body) => ctx.runMutation((api as any).vaultAccess.setAdminsOnly, body));
  cliRoute("/cli/vault/admins-only-preview", async (ctx, body) => ctx.runQuery((api as any).vaultAccess.adminsOnlyPreview, body));
  cliRoute("/cli/vault/versions", async (ctx, body) => ctx.runQuery((api as any).secrets.versions, body));
  cliRoute("/cli/vault/restore", async (ctx, body) => ctx.runAction((api as any).secrets.restore, body));
  cliRoute("/cli/vault/redaction-values", (ctx, body, request) => redactionReply(ctx, body, request, "values"));
  cliRoute("/cli/vault/redaction-digests", (ctx, body, request) => redactionReply(ctx, body, request, "digests"));
  cliRoute("/cli/vault/redaction-version", async (ctx, body) => ctx.runQuery((api as any).secrets.redactionVersion, body));
}
