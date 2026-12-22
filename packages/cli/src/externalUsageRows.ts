// Registered usage sources as `cast usage` rows. The daemon's reader
// (externalUsage.ts) has already asked each source; this joins the sources on
// this machine (name, URL, mapping, never a key) with what the daemon wrote:
// percents, resets, labels and reasons. Loaded lazily by usageCommand.
//
// What a source maps to decides its rows:
//
// - an agent client (`--agent codex`): one row per account the source reports,
//   under that agent's heading, named by the source's label. These rows are
//   additional. They never replace or merge with the accounts the built-in
//   readers show for the same agent.
// - a provider profile (`--profile go`): the profile's one row. The source's
//   single account is it, or the account whose id is the profile's name.
//
// Precedence for one profile: its own usage key (`cast usage key set`) wins. The
// built-in reader keeps the profile's row and the source is listed as not used,
// with the command that would let it be. A profile with no usage key takes the
// source's reading in place of its "no usage key set" row. A source and a profile
// that is gone, an agent this build does not know, a source the file holds but
// the policy refuses: each is a row that says so, never a missing one.
//
// Every row of a source carries `source`, the name it was registered under.

import { LOCAL_AGENT_CLIENTS } from "@codecast/shared/contracts";
import { collectClaudeProviderProfileDirs } from "./claudeProfileInventory.js";
import { GATEWAY_READING_STALE_MS, readingRow, unknownRow } from "./gatewayUsageRows.js";
import { readExternalCache, type ExternalAccount, type ExternalReading } from "./externalUsage.js";
import { listUsageKeys } from "./usageKeys.js";
import { listUsageSources, type UsageSourceInfo } from "./usageSources.js";
import type { AccountUsageRow } from "./usageCommand.js";

const NOT_READ_YET = "not read by the daemon yet";
/** The source answered with a window that had already reset: its own answer is old. */
export const STALE_ANSWER = "the source reported a window that had already reset, so its answer is old";

export const isKnownAgentClient = (id: string): boolean => Object.hasOwn(LOCAL_AGENT_CLIENTS, id);
export const knownAgentClients = (): string[] => Object.keys(LOCAL_AGENT_CLIENTS);

/** Why a source's mapping points at nothing on this machine, or null when it points at something. */
export function mappingProblem(s: Pick<UsageSourceInfo, "maps_to">, profileIds: ReadonlySet<string>): string | null {
  const { kind, id } = s.maps_to;
  if (kind === "agent") return isKnownAgentClient(id) ? null : `unknown agent client "${id}" (known: ${knownAgentClients().join(", ")})`;
  return profileIds.has(id) ? null : `provider profile "${id}" is not on this machine`;
}

export interface ExternalRowInputs {
  sources: UsageSourceInfo[];
  /** The file holding the sources could not be read. */
  unreadable?: string;
  cache: Record<string, ExternalReading>;
  /** The provider profiles on this machine. */
  profileIds: ReadonlySet<string>;
  /** The profiles that have a usage key of their own. */
  keyedProfiles: ReadonlySet<string>;
}

const tagged = (row: AccountUsageRow, source: string): AccountUsageRow => ({ ...row, source });
const SOURCE_FIX = (name: string) => `cast usage source rm ${name}`;

/**
 * The rows of every registered source, and the built-in rows with a profile's
 * "no usage key set" row replaced by its source's. `builtIn` is the gateway
 * rows (gatewayUsageRows.ts). Returns the built-in rows first, then the rest.
 */
export function buildExternalUsageRows(
  builtIn: AccountUsageRow[],
  inp: ExternalRowInputs,
  now: number,
  ctx: { remote: boolean },
): AccountUsageRow[] {
  const replaced = new Map<string, AccountUsageRow>();
  const extra: AccountUsageRow[] = [];
  if (inp.unreadable) extra.push(unknownRow("(usage sources)", "other", inp.unreadable, undefined, undefined));
  const builtInOf = (profile: string) => builtIn.find((r) => r.via === "claude-profile" && r.name === profile);
  const claimed = new Set<string>();

  for (const s of inp.sources) {
    // A row about the source's own setup says how to remove it. A row about a reading that is missing or failed does not.
    const unknown = (reason: string, provider = "other", via?: "claude-profile", name = s.name, fix = false): AccountUsageRow =>
      tagged(unknownRow(name, provider, reason, fix ? SOURCE_FIX(s.name) : undefined, via), s.name);
    if (s.problem) { extra.push(unknown(s.problem, "other", undefined, s.name, true)); continue; }
    const gone = mappingProblem(s, inp.profileIds);
    if (gone) { extra.push(unknown(gone, "other", undefined, s.name, true)); continue; }
    if (ctx.remote) { extra.push(unknown("usage is not read on a remote device", s.maps_to.kind === "agent" ? s.maps_to.id : "other")); continue; }
    const profile = s.maps_to.kind === "profile" ? s.maps_to.id : null;
    const home = profile ? builtInOf(profile) : undefined;
    const provider = profile ? home?.provider ?? "other" : s.maps_to.id;
    const via = profile ? "claude-profile" as const : undefined;
    if (profile && inp.keyedProfiles.has(profile)) {
      extra.push(unknown(`profile "${profile}" is read through its own usage key, which wins: cast usage key rm ${profile} to read this source instead`, provider, via, s.name, true));
      continue;
    }
    if (profile && claimed.has(profile)) {
      extra.push(unknown(`another source already reads profile "${profile}"`, provider, via, s.name, true));
      continue;
    }
    if (profile) claimed.add(profile);
    const r = inp.cache[s.name];
    const rowName = profile ?? s.name;
    const put = (row: AccountUsageRow) => (profile ? replaced.set(profile, row) : extra.push(row));
    // The daemon's last word predates the source's last change: it was read with an earlier URL, key or mapping.
    if (!r || (s.set_at !== undefined && r.fetched_at < s.set_at)) { put(unknown(NOT_READ_YET, provider, via, rowName)); continue; }
    if (r.reason || !r.accounts) { put(unknown(r.reason ?? "no reading", provider, via, rowName)); continue; }
    if (now - r.fetched_at > GATEWAY_READING_STALE_MS) { put(unknown("the last reading is stale, the daemon has not refreshed it", provider, via, rowName)); continue; }
    if (profile) {
      const mine: ExternalAccount | undefined = r.accounts.length === 1 ? r.accounts[0] : r.accounts.find((a) => a.id === profile);
      put(mine?.stale ? unknown(STALE_ANSWER, provider, via, rowName) : mine ? tagged(readingRow(profile, provider, { ...mine, fetched_at: r.fetched_at }, now, via), s.name) : unknown(`the source reports ${r.accounts.length} accounts and none has the id "${profile}"`, provider, via, rowName));
      continue;
    }
    for (const a of r.accounts) extra.push(a.stale ? unknown(STALE_ANSWER, provider, undefined, a.label) : tagged(readingRow(a.label, provider, { ...a, fetched_at: r.fetched_at }, now), s.name));
  }
  return [...builtIn.map((row) => (row.via === "claude-profile" ? replaced.get(row.name) ?? row : row)), ...extra, ...[...replaced].filter(([p]) => !builtInOf(p)).map(([, row]) => row)];
}

/** The built-in gateway rows with the registered sources joined in, from what this machine holds. */
export async function loadExternalUsageRows(builtIn: AccountUsageRow[], now: number): Promise<AccountUsageRow[]> {
  const { sources, unreadable } = listUsageSources();
  if (!sources.length && !unreadable) return builtIn;
  const profileIds = new Set((await collectClaudeProviderProfileDirs()).map((p) => p.profile.id));
  const { isRemoteDevice } = await import("./remote/device.js");
  return buildExternalUsageRows(builtIn, {
    sources,
    ...(unreadable ? { unreadable } : {}),
    cache: readExternalCache().sources,
    profileIds,
    keyedProfiles: new Set(listUsageKeys().map((k) => k.profile)),
  }, now, { remote: isRemoteDevice() });
}
