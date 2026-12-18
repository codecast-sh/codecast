// The access headers this machine sends to a self-hosted server that sits
// behind an access proxy (Cloudflare Access service tokens, Pangolin access
// tokens), read from their own file next to the sign-in.
//
// They are kept apart from config.json on purpose: that file is printed by
// `cast config`, copied into diagnostics and edited by hand, and a service
// token must never ride along. This file is written 0600 (accessHeadersCommand.ts)
// and read only here, by the one installer (accessHeadersNet.ts) and by the
// transcript redactor, which must know the values to keep them out of a sync.
//
// Shape: { "version": 1, "servers": { "<origin>": [{ "name", "value" }] } }.
// A server is its exact origin (scheme, host, port), so a pair stored for one
// origin can never be sent to another, whatever convex_url says later.
//
// A leaf: node builtins and the shared rules only, because the process entry
// loads it before anything else (bench/bootGraph.guard.test.ts).

import * as fs from "node:fs";
import * as path from "node:path";
import { type AccessHeader, originOf, validateAccessHeaders } from "@codecast/shared/contracts/accessHeaders";
import { defaultConfigDir } from "./config/configDir.js";

export const ACCESS_HEADERS_FILE = "access-headers.json";

/** The pairs to send, by the origin they belong to. */
export type HeadersByOrigin = ReadonlyMap<string, readonly AccessHeader[]>;

export function accessHeadersPath(configDir: string = defaultConfigDir()): string {
  return path.join(configDir, ACCESS_HEADERS_FILE);
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Whether a token may be sent to `origin` (as originOf writes it): https, or a server on this machine. Anything else would cross the network in clear text. */
export function isSendableOrigin(origin: string): boolean {
  if (origin.startsWith("https://")) return true;
  return origin.startsWith("http://") && LOOPBACK_HOSTS.has(origin.slice("http://".length).replace(/:\d+$/, ""));
}

/** The file as stored: every origin that still validates and may be sent to, normalized. A hand-edited `http://` origin that is not on this machine is dropped, as `set` would have refused it. A missing, unreadable or malformed file is empty, never an error. */
export function parseAccessHeaders(text: string): Map<string, AccessHeader[]> {
  const out = new Map<string, AccessHeader[]>();
  try {
    const servers = (JSON.parse(text) as { servers?: unknown })?.servers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return out;
    for (const [url, rows] of Object.entries(servers as Record<string, unknown>)) {
      const origin = originOf(url);
      if (!origin || !isSendableOrigin(origin) || !Array.isArray(rows)) continue;
      const check = validateAccessHeaders(rows.map((r) => ({ name: String(r?.name ?? ""), value: String(r?.value ?? "") })));
      if (check.ok && check.headers.length > 0) out.set(origin, check.headers);
    }
  } catch {}
  return out;
}

export function readAccessHeaders(configDir?: string): Map<string, AccessHeader[]> {
  try {
    return parseAccessHeaders(fs.readFileSync(accessHeadersPath(configDir), "utf-8"));
  } catch {
    return new Map();
  }
}

/** The text to write: origins sorted, so two writes of one set are the same bytes. */
export function serializeAccessHeaders(servers: HeadersByOrigin): string {
  const sorted: Record<string, AccessHeader[]> = {};
  for (const origin of [...servers.keys()].sort()) sorted[origin] = (servers.get(origin) ?? []).map(({ name, value }) => ({ name, value }));
  return JSON.stringify({ version: 1, servers: sorted }, null, 2) + "\n";
}
