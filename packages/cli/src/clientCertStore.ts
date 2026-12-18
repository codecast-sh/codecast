// The client certificate (mTLS identity) this machine presents to a self-hosted
// server whose proxy asks for one (nginx `ssl_verify_client`, Cloudflare
// Access mTLS, Caddy client auth), read from its own file next to the sign-in.
//
// The file holds where the identity lives, not the identity: the paths of a
// PEM certificate and key, or of a .p12, plus the passphrase that opens the
// .p12 or an encrypted key. It is written 0600 (clientCertCommand.ts), kept
// apart from config.json for the same reason access-headers.json is, and read
// only by the one installer (accessHeadersNet.ts through clientCertNet.ts).
// Key material is read from the files when a request needs it, so a certificate
// renewed in place is picked up without a restart.
//
// Shape: { "version": 1, "servers": { "<origin>": { "cert", "key" } or { "p12" }, "passphrase"? } }.
// A server is its exact origin (scheme, host, port), so an identity stored for
// one origin can never be presented to another, whatever convex_url says later.
//
// A leaf: node builtins and the shared origin rule only, because the process
// entry loads it before anything else (bench/bootGraph.guard.test.ts).

import * as path from "node:path";
import { originOf } from "@codecast/shared/contracts/accessHeaders";
import { defaultConfigDir } from "./config/configDir.js";

export const CLIENT_CERTS_FILE = "client-certs.json";

/** Where one origin's identity is. Absolute paths; `passphrase` opens the .p12 or an encrypted key. */
export type ClientCertEntry = { cert: string; key: string; passphrase?: string } | { p12: string; passphrase?: string };

/** The identities to present, by the origin they belong to. */
export type ClientCertsByOrigin = ReadonlyMap<string, ClientCertEntry>;

export function clientCertsPath(configDir: string = defaultConfigDir()): string {
  return path.join(configDir, CLIENT_CERTS_FILE);
}

/** Whether `origin` (as originOf writes it) can carry a client certificate: only TLS can. */
export function isCertOrigin(origin: string): boolean {
  return origin.startsWith("https://");
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

/** One stored row, or null when it is neither a cert and key nor a .p12. */
function parseEntry(row: unknown): ClientCertEntry | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  const passphrase = text(r.passphrase);
  const p12 = text(r.p12);
  const cert = text(r.cert);
  const key = text(r.key);
  if (p12 && !cert && !key) return { p12, ...(passphrase !== undefined ? { passphrase } : {}) };
  if (cert && key && !p12) return { cert, key, ...(passphrase !== undefined ? { passphrase } : {}) };
  return null;
}

/** The file as stored: every https origin whose row is complete. A missing, unreadable or malformed file is empty, never an error. */
export function parseClientCerts(raw: string): Map<string, ClientCertEntry> {
  const out = new Map<string, ClientCertEntry>();
  try {
    const servers = (JSON.parse(raw) as { servers?: unknown })?.servers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return out;
    for (const [url, row] of Object.entries(servers as Record<string, unknown>)) {
      const origin = originOf(url);
      const entry = origin && isCertOrigin(origin) ? parseEntry(row) : null;
      if (origin && entry) out.set(origin, entry);
    }
  } catch {}
  return out;
}

/** The text to write: origins sorted, so two writes of one set are the same bytes. */
export function serializeClientCerts(servers: ClientCertsByOrigin): string {
  const sorted: Record<string, ClientCertEntry> = {};
  for (const origin of [...servers.keys()].sort()) sorted[origin] = { ...servers.get(origin)! };
  return JSON.stringify({ version: 1, servers: sorted }, null, 2) + "\n";
}
