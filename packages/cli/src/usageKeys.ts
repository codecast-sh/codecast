// The keys the usage readers use, one per provider profile. A reader has its
// own key, set here and nowhere else: the daemon never reads a Claude provider
// profile's token (#507), so a profile whose gateway has a usage endpoint
// needs the person to hand that endpoint a key of its own, which may be the
// same value they gave the profile.
//
// ~/.codecast/usage-keys.json, mode 0600, `{ version: 1, keys: { <profile id>: { provider, key } } }`.
// Only the daemon's reader (gatewayUsage.ts) reads a key value, for one
// request to the gateway's fixed usage URL. Everything else (listing, rows,
// the CLI output) goes through listUsageKeys, which has no value to leak.
// The Vault is not a source: a read there needs a server-side purpose and an
// audit entry per read.

import * as fs from "fs";
import * as path from "path";
import { isClaudeProviderProfileId } from "@codecast/shared/contracts/modelOptions";
import { atomicWriteFile } from "./atomicWrite.js";
import { defaultConfigDir } from "./config/configDir.js";
import { isGatewayProvider, type GatewayProvider } from "./gatewayProfile.js";

export interface UsageKeyEntry {
  provider: GatewayProvider;
  key: string;
  /** When the key was set (epoch ms): a reading older than this was made with an earlier key. */
  set_at?: number;
}

export function usageKeysPath(): string {
  return path.join(defaultConfigDir(), "usage-keys.json");
}

/** A value that can be a Bearer token: printable ASCII with no space, a sensible length. */
export function isUsageKey(key: unknown): key is string {
  return typeof key === "string" && /^[\x21-\x7e]{8,512}$/.test(key);
}

/** Every stored key with its value: for the daemon's reader only. An unreadable file or entry is no key. */
export function readUsageKeys(): Record<string, UsageKeyEntry> {
  const out: Record<string, UsageKeyEntry> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(usageKeysPath(), "utf8")) as { keys?: Record<string, unknown> };
    for (const [profile, entry] of Object.entries(parsed?.keys ?? {})) {
      const e = entry as Partial<UsageKeyEntry> | null;
      if (e && typeof e === "object" && isGatewayProvider(e.provider) && isUsageKey(e.key)) {
        out[profile] = { provider: e.provider, key: e.key, ...(typeof e.set_at === "number" && Number.isFinite(e.set_at) ? { set_at: e.set_at } : {}) };
      }
    }
  } catch {}
  return out;
}

/** Which profiles have a key and for which provider, sorted by profile. No value. */
export function listUsageKeys(): { profile: string; provider: GatewayProvider; set_at?: number }[] {
  return Object.entries(readUsageKeys())
    .map(([profile, e]) => ({ profile, provider: e.provider, ...(e.set_at !== undefined ? { set_at: e.set_at } : {}) }))
    .sort((a, b) => a.profile.localeCompare(b.profile));
}

function write(keys: Record<string, UsageKeyEntry>): void {
  atomicWriteFile(usageKeysPath(), JSON.stringify({ version: 1, keys }, null, 2), { mode: 0o600 });
}

/** Store the key for a profile, replacing any earlier one. Throws without echoing the value. */
export function setUsageKey(profile: string, provider: GatewayProvider, key: string, now: number = Date.now()): void {
  if (!isClaudeProviderProfileId(profile)) throw new Error("not a provider profile id");
  if (!isUsageKey(key)) throw new Error("that does not look like a key");
  write({ ...readUsageKeys(), [profile]: { provider, key, set_at: now } });
}

/** Remove a profile's key. False when there was none. */
export function removeUsageKey(profile: string): boolean {
  const keys = readUsageKeys();
  if (!keys[profile]) return false;
  delete keys[profile];
  write(keys);
  return true;
}
