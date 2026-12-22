// Claude provider profiles as `cast usage` rows. The daemon's reader
// (gatewayUsage.ts) has already asked each gateway that has a usage key, so
// this joins the profiles on this machine with the key file (which profile has
// one, never its value) and what the daemon wrote: percents, resets and
// reasons, never a token, a key or an endpoint. The provider comes from the
// profile's endpoint here, so a row names its gateway before the daemon has
// read anything. Loaded lazily by usageCommand.

import { formatAgo, isWindowRolled, isWindowUnmeasured, livePercent } from "@codecast/shared/contracts";
import { collectClaudeProviderProfileDirs } from "./claudeProfileInventory.js";
import { classifyGateway, readProfileBaseUrl, type GatewayProvider } from "./gatewayProfile.js";
import { NO_USAGE_KEY_REASON, readGatewayCache, type GatewayReading, type GatewayWindow } from "./gatewayUsage.js";
import { usageSlots, withoutPercents, type AccountUsageRow, type AccountWindowLine } from "./usageCommand.js";
import { listUsageKeys } from "./usageKeys.js";

/** A reading older than six polls is not a reading of now (the daemon is down, or its polls keep failing to land). */
export const GATEWAY_READING_STALE_MS = 30 * 60 * 1000;

const NOT_READ_YET = "not read by the daemon yet";

export interface GatewayRowProfile {
  id: string;
  /** What the profile's endpoint is, or null for any other endpoint. */
  provider: GatewayProvider | null;
}

// A window that rolled after the reading has no percent: its new period is unread (the rule the switcher and the other rows share).
const line = (label: string, w: GatewayWindow, fetchedAt: number, now: number): AccountWindowLine => ({
  label,
  percent: isWindowUnmeasured(w, fetchedAt, now) ? null : livePercent(w, now),
  resets_at: w.resets_at,
  rolled: isWindowRolled(w, now),
});

/** A row with no reading. `via` goes on a Claude provider profile's row and on no other, so the caller names it: there is no default. */
export function unknownRow(id: string, provider: string, reason: string, { via, hint }: { via?: "claude-profile"; hint?: string } = {}): AccountUsageRow {
  return {
    provider,
    ...(via ? { via } : {}),
    name: id,
    active: false,
    status: "no data",
    switch_target: false,
    has_room: null,
    worst: null,
    windows: [],
    reading: "unknown",
    reason,
    ...(hint ? { hint } : {}),
  };
}

/**
 * A reading that carries no failure, as a row: its windows, or the reason it is
 * unknown (no windows, or one that rolled after the reading). Shared with the
 * external sources' rows (externalUsageRows.ts), so every reader's row follows
 * one rule. `via` is set on a Claude provider profile's row.
 */
export function readingRow(
  id: string,
  provider: string,
  r: Pick<GatewayReading, "fetched_at" | "session" | "weekly" | "monthly" | "quota">,
  now: number,
  via?: "claude-profile",
): AccountUsageRow {
  const windows = [
    ...(r.session ? [line("Session (5h)", r.session, r.fetched_at, now)] : []),
    ...(r.weekly ? [line("Week (7d)", r.weekly, r.fetched_at, now)] : []),
    ...(r.monthly ? [line("Month", r.monthly, r.fetched_at, now)] : []),
    ...(r.quota ?? []).map((w) => line("Quota", w, r.fetched_at, now)),
  ];
  if (!windows.length) return unknownRow(id, provider, "the reading carries no limit windows", { via });
  const measured = windows.flatMap((w) => (w.percent === null ? [] : [w.percent]));
  const worst = measured.length ? Math.max(...measured) : null;
  // Same rule as every other row: one unmeasured window makes the row unknown unless a live window is already at its limit.
  const unmeasured = windows.filter((w) => w.percent === null).map((w) => w.label);
  if (unmeasured.length && !(worst !== null && worst >= 100)) {
    const row = unknownRow(id, provider, `${[...new Set(unmeasured)].join(", ")} reset after the last reading (${formatAgo(now - r.fetched_at)}), so ${unmeasured.length > 1 ? "their" : "its"} usage is not measured yet`, { via });
    return { ...row, windows: withoutPercents(windows), fetched_at: r.fetched_at };
  }
  return {
    provider,
    ...(via ? { via } : {}),
    name: id,
    active: false,
    status: worst !== null && worst >= 100 ? "exhausted" : "headroom",
    switch_target: false,
    has_room: !(worst !== null && worst >= 100),
    worst,
    windows,
    ...usageSlots(r, now),
    reading: "known",
    fetched_at: r.fetched_at,
  };
}

/**
 * One row per provider profile. A profile with no usable reading is listed with
 * no windows and the reason: no reader for its endpoint, usage not read on a
 * remote device, no usage key set (with the command that sets one), not read
 * yet, a failed or unexpected read, or a stale one. `keys` maps a profile to
 * the provider of its usage key and when it was set: all that is taken from the key file.
 */
export function buildGatewayUsageRows(
  profiles: GatewayRowProfile[],
  keys: Record<string, { provider: GatewayProvider; set_at?: number }>,
  cache: Record<string, GatewayReading>,
  now: number,
  ctx: { remote: boolean },
): AccountUsageRow[] {
  return profiles.map(({ id, provider: byEndpoint }) => {
    const keyed = keys[id]?.provider;
    const provider = keyed ?? byEndpoint;
    const unknown = (reason: string, hint?: string) => unknownRow(id, provider ?? "other", reason, { via: "claude-profile", hint });
    if (!provider) return unknown("no usage reader for this profile's endpoint");
    if (ctx.remote) return unknown("usage is not read on a remote device");
    if (!keyed) return unknown(NO_USAGE_KEY_REASON, `cast usage key set ${id}`);
    const r = cache[id];
    // The daemon's last word predates the key (or the key's provider): nothing has been read with it yet.
    // A reading or refusal older than the key was made with an earlier key.
    const setAt = keys[id]?.set_at;
    if (!r || r.provider !== provider || r.reason === NO_USAGE_KEY_REASON || (setAt !== undefined && r.fetched_at < setAt)) return unknown(NOT_READ_YET);
    if (r.reason) return unknown(r.reason);
    if (now - r.fetched_at > GATEWAY_READING_STALE_MS) return unknown("the last reading is stale, the daemon has not refreshed it");
    return readingRow(id, provider, r, now, "claude-profile");
  });
}

export async function loadLocalGatewayUsageRows(now: number): Promise<AccountUsageRow[]> {
  const profiles = (await collectClaudeProviderProfileDirs()).map((p): GatewayRowProfile => ({ id: p.profile.id, provider: classifyGateway(readProfileBaseUrl(p.dir)) }));
  if (!profiles.length) return [];
  const keys = Object.fromEntries(listUsageKeys().map((k) => [k.profile, { provider: k.provider, ...(k.set_at !== undefined ? { set_at: k.set_at } : {}) }]));
  const { isRemoteDevice } = await import("./remote/device.js");
  return buildGatewayUsageRows(profiles, keys, readGatewayCache().profiles, now, { remote: isRemoteDevice() });
}
