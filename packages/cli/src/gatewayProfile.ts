// What a Claude provider profile says about which subscription gateway it
// points at. Only the endpoint: a profile's token (ANTHROPIC_AUTH_TOKEN,
// ANTHROPIC_API_KEY) is never read here or anywhere in the usage readers. The
// endpoint is not a secret, and claudeProfileInventory.ts already parses the
// same file. A usage reader has its own key, set with `cast usage key set`
// (usageKeys.ts).

import * as fs from "fs";
import * as path from "path";

export const GATEWAY_PROVIDERS = ["opencode-go", "kimi"] as const;
export type GatewayProvider = (typeof GATEWAY_PROVIDERS)[number];

export const isGatewayProvider = (v: unknown): v is GatewayProvider => GATEWAY_PROVIDERS.includes(v as GatewayProvider);

const MAX_SETTINGS_BYTES = 1024 * 1024;

const GATEWAYS: { provider: GatewayProvider; host: string; prefix: string }[] = [
  { provider: "opencode-go", host: "opencode.ai", prefix: "/zen/go" },
  { provider: "kimi", host: "api.kimi.com", prefix: "/coding" },
];

/** The gateway a profile's ANTHROPIC_BASE_URL names, or null. Exact host, a whole path segment, https, no embedded credentials. */
export function classifyGateway(baseUrl: string | undefined): GatewayProvider | null {
  if (!baseUrl) return null;
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  const hit = GATEWAYS.find((g) => g.host === u.hostname.toLowerCase());
  if (!hit) return null;
  return u.pathname === hit.prefix || u.pathname.startsWith(`${hit.prefix}/`) ? hit.provider : null;
}

/** A profile's ANTHROPIC_BASE_URL from its settings.json env, or undefined. The one field read; nothing else of the file is kept or returned. */
export function readProfileBaseUrl(dir: string): string | undefined {
  try {
    const file = path.join(dir, "settings.json");
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) return undefined;
    const env = (JSON.parse(fs.readFileSync(file, "utf8")) as { env?: { ANTHROPIC_BASE_URL?: unknown } | null }).env;
    const url = env?.ANTHROPIC_BASE_URL;
    return typeof url === "string" && url.trim() ? url.trim() : undefined;
  } catch {
    return undefined;
  }
}
