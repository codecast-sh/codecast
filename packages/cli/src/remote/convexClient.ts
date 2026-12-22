/**
 * A Convex client, its api_token and the generated api, from the local config.
 *
 * A leaf on purpose. `cast git-credential` runs on every fetch and every push
 * on a cloud host, and it reaches Convex through here: the fast path in
 * fastPath.ts loads this module and nothing else of remote/cli.ts, whose own
 * graph is the whole remote move flow. remote/cli.ts re-exports it, so every
 * other caller keeps the one import it already had.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "../config/configDir.js";
import { bearerFromStored } from "../bearerToken.js";
import { activeServer, conversationTargets } from "../servers/active.js";

export async function convexClient(opts: { timeoutMs?: number; server?: { convexUrl: string; token: string }; conversationId?: string } = {}): Promise<{ client: any; token: string; api: any }> {
  const cfgPath = path.join(defaultConfigDir(), "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
  // The server this call is for: the caller's own (a daemon call about a session of an extra server), else the
  // one this `cast` process selected by folder rule or --server, else the default's from config.json.
  const chosen = opts.server ?? (opts.conversationId ? conversationTargets.of?.(opts.conversationId) : undefined) ?? (activeServer.current ? { convexUrl: activeServer.current.url, token: activeServer.current.token } : undefined);
  const token = chosen ? chosen.token : cfg.auth_token ? bearerFromStored(cfg.auth_token) : cfg.auth_token;
  const { ConvexHttpClient } = await import("convex/browser");
  const apiMod: any = await import("../../../convex/convex/_generated/api.js" as any);
  const { timeoutMs } = opts;
  const client = new ConvexHttpClient(chosen?.convexUrl ?? cfg.convex_url, timeoutMs
    ? { fetch: ((url: any, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })) as typeof fetch }
    : undefined);
  return { client, token, api: apiMod.api };
}

/** The Convex address this machine's daemon and pushes use (config.json's, never a folder rule's extra server). */
export function convexUrlOf(): string {
  return JSON.parse(fs.readFileSync(path.join(defaultConfigDir(), "config.json"), "utf-8")).convex_url;
}

/**
 * A new token bound to `deviceId`, minted by a bound credential: this
 * machine's own unless `apiToken` (a presentation, `<secret>.<its device>`)
 * names another. Host provisioning mints the host's token this way, and a
 * machine whose device id moved mints its own with the token it carried over.
 * `timeoutMs` aborts a request the server never answers.
 */
export async function mintTokenForDevice(
  deviceId: string,
  label: string,
  opts: { apiToken?: string; timeoutMs?: number } = {},
): Promise<string> {
  const { client, token, api } = await convexClient({ timeoutMs: opts.timeoutMs });
  const apiToken = opts.apiToken;
  const minted = await client.mutation(api.apiTokens.mintForDevice, { api_token: apiToken ?? token, device_id: deviceId, label });
  return minted.token as string;
}
