// `cast usage key set|rm|ls`: the keys the daemon's usage readers use, one per
// provider profile (usageKeys.ts). The key is read from a hidden prompt or
// stdin, never from an argument, and no line of output carries it. Loaded
// lazily by the command in usageCommand.ts.

import { collectClaudeProviderProfileDirs } from "./claudeProfileInventory.js";
import { GATEWAY_PROVIDERS, classifyGateway, isGatewayProvider, readProfileBaseUrl, type GatewayProvider } from "./gatewayProfile.js";
import { promptHiddenSecret } from "./hiddenSecret.js";
import { limitsGuidanceTip } from "./limitsTip.js";
import { isUsageKey, listUsageKeys, removeUsageKey, setUsageKey } from "./usageKeys.js";

/** A refusal with a message safe to print: it never holds a key. */
export class UsageKeyError extends Error {}

export interface KeyCliDeps {
  profiles: () => Promise<{ id: string; dir: string }[]>;
  /** A secret from the hidden prompt, or the first line of piped stdin. */
  readKey: (prompt: string) => Promise<string>;
  log: (line: string) => void;
  /** The one-line offer of the limits guidance, or null (limitsTip.ts). */
  tip?: () => string | null;
}

export const defaultKeyCliDeps: KeyCliDeps = {
  profiles: async () => (await collectClaudeProviderProfileDirs()).map((p) => ({ id: p.profile.id, dir: p.dir })),
  readKey: (prompt) => promptHiddenSecret(prompt),
  log: (line) => console.log(line),
  tip: () => limitsGuidanceTip(),
};

export async function runKeySet(profile: string, opts: { provider?: string }, deps: KeyCliDeps): Promise<void> {
  const found = (await deps.profiles()).find((p) => p.id === profile);
  if (!found) throw new UsageKeyError(`no provider profile named "${profile}" on this machine`);
  // The endpoint names the gateway the profile spends on. A key for the other gateway would go to a
  // usage URL the profile never uses, so only an endpoint that names none takes --provider.
  const classified = classifyGateway(readProfileBaseUrl(found.dir));
  if (opts.provider !== undefined && !isGatewayProvider(opts.provider)) {
    throw new UsageKeyError(`unknown provider "${opts.provider}": use ${GATEWAY_PROVIDERS.join(" or ")}`);
  }
  if (opts.provider !== undefined && classified && opts.provider !== classified) {
    throw new UsageKeyError(`"${profile}" points at ${classified}, not ${opts.provider}: drop --provider, or set the key on a profile that uses ${opts.provider}`);
  }
  const provider = (opts.provider as GatewayProvider | undefined) ?? classified;
  if (!provider) throw new UsageKeyError(`cannot tell which gateway "${profile}" uses: pass --provider ${GATEWAY_PROVIDERS.join("|")}`);
  const key = (await deps.readKey(`${provider} usage key for ${profile}: `)).trim();
  if (!isUsageKey(key)) throw new UsageKeyError("that does not look like a key (printable characters, no spaces, 8 to 512 long)");
  setUsageKey(profile, provider, key);
  deps.log(`Saved the ${provider} usage key for ${profile}. The daemon reads it on its next poll (every few minutes).`);
  const tip = deps.tip?.();
  if (tip) deps.log(tip);
}

export async function runKeyRm(profile: string, deps: KeyCliDeps): Promise<void> {
  deps.log(removeUsageKey(profile) ? `Removed the usage key for ${profile}.` : `No usage key was set for ${profile}.`);
}

export interface KeyRow {
  profile: string;
  provider: GatewayProvider | "other";
  key_set: boolean;
  profile_found: boolean;
}

export async function runKeyLs(deps: KeyCliDeps, json: boolean): Promise<void> {
  const keys = new Map(listUsageKeys().map((k) => [k.profile, k.provider]));
  const profiles = await deps.profiles();
  const rows: KeyRow[] = profiles.map((p) => ({
    profile: p.id,
    provider: keys.get(p.id) ?? classifyGateway(readProfileBaseUrl(p.dir)) ?? "other",
    key_set: keys.has(p.id),
    profile_found: true,
  }));
  for (const [profile, provider] of keys) {
    if (!profiles.some((p) => p.id === profile)) rows.push({ profile, provider, key_set: true, profile_found: false });
  }
  rows.sort((a, b) => a.profile.localeCompare(b.profile));
  if (json) return deps.log(JSON.stringify(rows, null, 2));
  if (!rows.length) return deps.log("No provider profiles on this machine.");
  const width = Math.max(...rows.map((r) => r.profile.length)) + 2;
  const pwidth = Math.max(...rows.map((r) => r.provider.length)) + 2;
  for (const r of rows) {
    deps.log(`${r.profile.padEnd(width)}${r.provider.padEnd(pwidth)}${r.key_set ? "set" : "not set"}${r.profile_found ? "" : "  (profile not found)"}`);
  }
}
