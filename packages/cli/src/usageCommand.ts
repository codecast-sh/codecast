// `cast usage` — the active Claude account's limit windows and what happens
// to a session on this machine if it hits one. Reads the daemon's usage cache
// (~/.codecast/cc-usage.json, refreshed every ~5 minutes) — nothing here
// touches the provider — and applies the same predicates the web meters and
// the auto-switch decision use, so "N accounts with headroom" is exactly the
// set auto-switch would choose from.
//
// Written for an agent as much as a human: a session about to start a long
// autonomous stretch can check its room and reset time first, instead of
// discovering the wall as a failed tool call.

import {
  UNSAVED_LOGIN_NAME,
  USAGE_WARN_PERCENT,
  describeLimitRecovery,
  formatAgo,
  formatCountdown,
  mergeReadings,
  nextPressuredReset,
  switchTargets,
  isUsageExhausted,
  isWindowRolled,
  isWindowUnmeasured,
  labeledUsageWindows,
  livePercent,
  needsAccount,
  poolRunway,
  type AccountPlacement,
  type CcUsage,
  type ProviderPool,
  type RecoveryMode,
  type Runway,
} from "@codecast/shared/contracts";
import { Command } from "commander";
import { accountTokenInfo, activeAccountSummary, launchProfileName, listProfiles, readActiveCredential, readUsageCache } from "./ccAccounts.js";
import { poolShown } from "./poolDisplay.js";
import type { UsageRetryState } from "./usageRetry.js";

export interface UsageProfile extends AccountPlacement {
  name: string;
  email?: string;
  active?: boolean;
  usage?: CcUsage;
  // The daemon's poll is backing off for this account (429 or repeated
  // failures). Local to this machine — the heartbeat can't carry it, see the
  // UsageCache comment in ccAccounts.ts.
  retry?: UsageRetryState;
  // What decides whether auto-switch may land on it (fallbackProfiles), so the
  // accounts this command counts as headroom are the ones auto-switch would pick.
  login_expired_at?: number;
  access_refused_at?: number;
  setup_token?: { expires_at: number } | null;
  reserved_for?: string;
  // A copy of a teammate's account from the pool: its meter is the server's (withServerPoolMeters).
  pool_share_id?: string;
  // Who shared it, as the server named them to this machine.
  pool_contributor?: string;
  pool_hidden?: boolean;
  pool_label?: string;
  // Why the server's pool meter could not be read for this copy.
  pool_unread?: string;
}

export interface RecoveryFlags {
  auto_switch: boolean;
  auto_continue: boolean;
  // Which of the four recovery modes the machine is in. Optional so an older
  // server (flags only) still produces a report.
  mode?: RecoveryMode;
}

export interface UsageWindowLine {
  label: string;
  percent: number; // as of now (0 once rolled)
  resets_at?: number;
  rolled: boolean;
}

/** A window of an account row. `percent` is null for a window that rolled after the last reading: its new period is unmeasured, which is not 0%. */
export interface AccountWindowLine extends Omit<UsageWindowLine, "percent"> {
  percent: number | null;
}

export interface UsageReport {
  now: number;
  active: {
    name: string;
    email?: string;
    fetched_at?: number;
    /** Same rule as the `--all` rows: "unknown" when the reading is missing, stale or failed, and then no window carries a percent. */
    reading: "known" | "unknown";
    reason?: string;
    windows: AccountWindowLine[];
    extra?: {
      enabled: boolean;
      percent: number;
      limit?: number;
      used?: number;
      spend_limit_reached?: boolean;
    };
    // Why the reading may be older than the poll interval suggests.
    retry?: UsageRetryState;
  } | null;
  /** The worst measured window of the active account; null when its reading is unknown. */
  worst: number | null;
  /** No live window has room left. Null when the active account's reading is unknown. */
  exhausted: boolean | null;
  // Earliest future reset among the active account's windows at or above the
  // warn threshold — "when does the pressure ease".
  next_reset?: number;
  /** In the order the switcher gives, ignoring model-scoped weeks and accounts auto-switch tried recently, so the server can still skip one. `worst` is what the `--all` rows say: null, with `reading: "unknown"`, for an account whose reading is missing, stale or failed. */
  fallbacks: { name: string; email?: string; worst: number | null; reading: "known" | "unknown" }[];
  recovery: RecoveryFlags | null; // null when the server could not be asked
  /** Every other provider's accounts (Codex, ...) in the `--all` row shape. Absent when this machine has none. */
  providers?: AccountUsageRow[];
}

// Where a meter turns orange in the web (usageTone): the point at which a
// long autonomous stretch should plan around the reset. Defined with the
// shared recovery sentence, which reads it too.
export { USAGE_WARN_PERCENT };

/** This machine's saved profiles joined with the daemon's usage cache. The
 * active login need not be a saved profile — it still has a cache entry, so
 * it is synthesized as one when no profile covers it. */
export function loadLocalUsageProfiles(credential: string | null = readActiveCredential()): UsageProfile[] {
  const { accounts: cache, retries } = readUsageCache();
  // "active" here is the account sessions run on: the launch profile after a
  // token switch, else the keychain login (fallbacks exclude it, meters lead
  // with it).
  const launch = launchProfileName();
  const profiles: UsageProfile[] = listProfiles(credential).map((p) => ({
    name: p.name,
    email: p.email,
    active: launch ? p.name === launch : p.active,
    usage: cache[p.uuid || p.email || ""],
    retry: retries?.[p.uuid || p.email || ""],
    login_expired_at: p.login_expired_at,
    access_refused_at: p.access_refused_at,
    setup_token: accountTokenInfo(p.name),
    reserved_for: p.reserved_for,
    ...(p.pool_share_id ? { pool_share_id: p.pool_share_id, pool_contributor: p.pool_contributor, pool_hidden: p.pool_hidden, pool_label: p.pool_label } : {}),
  }));
  const active = activeAccountSummary(credential);
  const activeKey = active?.uuid || active?.email;
  if (active && activeKey && !profiles.some((p) => p.active)) {
    profiles.push({
      name: UNSAVED_LOGIN_NAME,
      email: active.email,
      active: true,
      usage: cache[activeKey],
      retry: retries?.[activeKey],
    });
  }
  return profiles;
}

/** One of this machine's accounts as the server ranks it (accountPool.poolMetersForDevice, read through poolUsageOverlay). */
export interface PoolMeter extends AccountPlacement {
  name: string;
  usage: CcUsage | null;
  /** Whose reading it is: the share of a pool copy, the address of a login saved here. */
  pool_share_id?: string;
  email?: string;
}

/** This machine's profiles with each pool copy's meter taken from the server,
 * the one home of that rule: the daemon here polls a copy only while its
 * fleet runs on it (ccUsagePoll.ts), and auto-switch ranks copies on the
 * server's overlay. A copy the server leaves out is one this person may no
 * longer draw, so it is left out here too. When the server could not be
 * asked, each copy says why it has no meter. An account saved here is read from
 * both (mergeReadings): a session refused on another machine is news this
 * one's meter does not have, which a newer reading of the week alone leaves
 * standing. A reading is taken
 * for the account it names and never for a profile name alone, which can be on
 * another account since the machine last reported. */
export function withServerPoolMeters(profiles: UsageProfile[], meters: readonly PoolMeter[] | { error: string }, now = Date.now()): UsageProfile[] {
  if ("error" in meters) return profiles.map((p) => (p.pool_share_id ? { ...p, pool_unread: meters.error } : p));
  const address = (email?: string) => email?.trim().toLowerCase();
  return profiles.flatMap((p) => {
    const m = meters.find((x) => p.pool_share_id
      ? x.pool_share_id === p.pool_share_id && x.name === p.name
      : !x.pool_share_id && !!p.email && address(x.email) === address(p.email));
    if (!m) return p.pool_share_id ? [] : [p];
    const placed = { ...(m.on_machines !== undefined ? { on_machines: m.on_machines } : {}), ...(m.kept ? { kept: true } : {}) };
    if (!p.pool_share_id) {
      const usage = mergeReadings(p.usage, m.usage, now);
      return [{ ...p, ...placed, ...(usage ? { usage } : {}) }];
    }
    const { retry: _local, usage: _local2, ...rest } = p;
    return [{ ...rest, ...placed, ...(m.usage ? { usage: m.usage } : {}) }];
  });
}

/** loadLocalUsageProfiles with what the server knows of each account (withServerPoolMeters). */
export async function loadUsageProfiles(): Promise<UsageProfile[]> {
  const profiles = loadLocalUsageProfiles();
  if (!profiles.some((p) => p.email)) return profiles;
  let meters: PoolMeter[] | { error: string };
  try {
    const { convexClient } = await import("./remote/convexClient.js");
    const { deviceId } = await import("./remote/device.js");
    const b = await convexClient({ timeoutMs: 10_000 });
    const rows = await b.client.query("accountPool:poolMetersForDevice", { api_token: b.token, device_id: deviceId() });
    meters = Array.isArray(rows) ? rows : { error: "the server did not accept this machine's sign-in" };
  } catch (err) {
    meters = { error: String((err as Error)?.message ?? err).split("\n")[0]! };
  }
  return withServerPoolMeters(profiles, meters);
}

/** The person's accounts per provider with their pace, from the server (usageHistory.pool): what the web's runway reads. */
export async function loadProviderPools(): Promise<ProviderPool[]> {
  try {
    const { convexClient } = await import("./remote/convexClient.js");
    const b = await convexClient({ timeoutMs: 10_000 });
    return (await b.client.query("usageHistory:pool", { api_token: b.token })) ?? [];
  } catch {
    // The rows stand without it: an older server, or none reachable.
    return [];
  }
}

/** Each saved account's row with its provider's runway. */
export function withRunways(rows: AccountUsageRow[], pools: readonly ProviderPool[], now: number): AccountUsageRow[] {
  const runways = new Map(pools.map((p) => {
    const { line: _line, ...runway } = poolRunway(p, now);
    return [p.provider as string, runway];
  }));
  return rows.map((r) => (!r.source && runways.has(r.provider) ? { ...r, pool_runway: runways.get(r.provider)! } : r));
}

/** The runway in one line. With nothing to do about it, only how long the room lasts. */
export function describeRunway(r: Omit<Runway, "line">, provider: string, now: number): string {
  const room = `${r.with_room} of ${r.accounts} account${r.accounts === 1 ? "" : "s"} with room${r.unread ? ` (${r.unread} with no reading)` : ""}`;
  const back = r.room_at ? `the next reset that helps is in ${formatCountdown(r.room_at - now)}` : "no known reset helps";
  const add = needsAccount(r) ? `. Add an account: ${provider === "codex" ? "cast accounts codex add" : "Settings > Claude Accounts"}` : "";
  switch (r.state) {
    case "none": return "no account here may carry sessions";
    case "empty": return `no account has room; ${back}${add}`;
    case "unknown": return `no account is known to have room, and ${r.unread} of ${r.accounts} ${r.unread === 1 ? "has" : "have"} no reading`;
    case "short": return `${room}; at the last day's pace they run out in ${formatCountdown(r.dry_at! - now)}, and ${back}${add}`;
    case "measuring": return `${room}; the pace is still being measured`;
    case "lasts": return `${room}; at the last day's pace resets keep up for the next 7 days`;
  }
}

export function buildUsageReport(
  profiles: UsageProfile[],
  now: number,
  recovery: RecoveryFlags | null,
): UsageReport {
  const active = profiles.find((p) => p.active) ?? null;
  const usage = active?.usage;
  const read = active ? claudeReading(active, now) : null;
  const windows: AccountWindowLine[] = read?.windows ?? [];
  // Extra spend and the next reset come from the same snapshot as the windows: an unknown reading has neither.
  const extra = read?.reason ? undefined : usage?.extra;
  const extraNote =
    extra && ((extra.limit ?? 0) > 0 || (extra.used ?? 0) > 0)
      ? {
          enabled: extra.enabled,
          percent: extra.percent,
          limit: extra.limit,
          used: extra.used,
          spend_limit_reached: extra.spend_limit_reached,
        }
      : undefined;
  const next_reset = read?.reason ? undefined : nextPressuredReset(usage, now);
  return {
    now,
    active: active
      ? {
        ...poolShown(active), fetched_at: usage?.fetched_at,
        reading: read!.reason ? "unknown" : "known",
        ...(read!.reason ? { reason: read!.reason } : {}),
        windows, extra: extraNote, retry: active.retry,
      }
      : null,
    worst: read?.worst ?? null,
    // A reading that is missing, stale or failed says nothing about room, so exhausted is not "false" then.
    exhausted: !active ? false : read!.reason ? null : isUsageExhausted(usage, now),
    next_reset,
    fallbacks: switchTargets(profiles, active?.email, now).map((p) => {
      const reading = claudeReading(p, now);
      return { ...poolShown(p), worst: reading.worst, reading: reading.reason ? "unknown" : "known" };
    }),
    recovery,
  };
}

/** One sentence on what a limit hit means for sessions on this machine. The
 * words live in the shared contracts so the role page prints the same ones. */
export const describeRecovery = (r: UsageReport): string => describeLimitRecovery(r);

const pad = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length));

export function renderUsageReport(r: UsageReport, c: Record<string, string>): string {
  const lines: string[] = [];
  if (!r.active) {
    lines.push(`${c.dim}No active Claude account with usage data yet — the daemon reports it within a few minutes.${c.reset}`);
    lines.push(describeRecovery(r));
    if (r.providers?.length) lines.push(renderAccountUsage(r.providers, r.now, c, { footer: false, headings: true }));
    return lines.join("\n");
  }
  const age = r.active.fetched_at ? ` ${c.dim}as of ${formatAgo(r.now - r.active.fetched_at)}${c.reset}` : "";
  lines.push(`${c.cyan}${r.active.name}${c.reset} ${r.active.email ?? ""}${age}`);
  if (r.active.reading === "unknown") {
    lines.push(`  ${c.dim}unknown: ${r.active.reason ?? "no reading"}${c.reset}`);
  } else for (const w of r.active.windows) {
    if (w.percent === null) {
      lines.push(`  ${pad(w.label, 14)} ${c.dim}unmeasured${c.reset}`);
      continue;
    }
    const tone = w.percent >= 100 ? c.red : w.percent >= USAGE_WARN_PERCENT ? c.yellow : w.percent >= 60 ? c.yellow : c.green;
    const pct = w.rolled ? `${c.dim}reset${c.reset}` : `${tone}${pad(`${Math.round(w.percent)}%`, 4)}${c.reset}`;
    const reset = w.resets_at && w.resets_at > r.now ? `${c.dim}resets in ${formatCountdown(w.resets_at - r.now)}${c.reset}` : "";
    lines.push(`  ${pad(w.label, 14)} ${pct} ${reset}`.trimEnd());
  }
  if (r.active.windows.length === 0 && r.active.reading === "known") lines.push(`  ${c.dim}no limit windows reported${c.reset}`);
  const extra = r.active.extra;
  if (extra) {
    const money = (n: number) =>
      n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
    const dollars =
      extra.limit != null && extra.used != null ? `${money(extra.used)} / ${money(extra.limit)}` : null;
    const tone = extra.spend_limit_reached || extra.percent >= 100 ? c.red : extra.enabled ? c.yellow : c.dim;
    const status = extra.spend_limit_reached
      ? "cap reached"
      : extra.enabled
        ? `${Math.round(extra.percent)}% used`
        : "off";
    lines.push(`  ${pad("Extra spend", 14)} ${tone}${dollars ?? status}${c.reset}${dollars ? ` ${c.dim}${status}${c.reset}` : ""}`.trimEnd());
  }
  const retry = r.active.retry;
  if (retry) {
    // The numbers above are the last GOOD reading. Without this line a stuck
    // poll is invisible: the meters simply stop moving and read as headroom.
    const when =
      retry.retry_at > r.now ? `next try in ${formatCountdown(retry.retry_at - r.now)}` : "next try on the coming poll";
    const streak = retry.failures > 1 ? ` ${c.dim}(${retry.failures} in a row)${c.reset}` : "";
    const named = retry.retry_after ? " as the endpoint asked" : "";
    lines.push(`  ${c.yellow}usage poll failing${c.reset}${streak} ${c.dim}${retry.reason} · ${when}${named}${c.reset}`);
  }
  lines.push(describeRecovery(r));
  if (r.providers?.length) lines.push(renderAccountUsage(r.providers, r.now, c, { footer: false, headings: true }));
  return lines.join("\n");
}

/** One limit window as a row reports it: percent used as of now (0 once the window has rolled) and the reset, epoch ms. */
export interface UsageSlot {
  percent: number;
  resets_at?: number;
}

/** One account's row in `cast usage --all`, the same shape for every provider.
 * `provider` says whose account it is, `session` / `weekly` / `monthly` are the
 * windows it has (a provider without one leaves the key out), and `windows`
 * keeps the labeled list the Claude rows always had. A row whose reading failed,
 * is missing, or has gone stale says `reading: "unknown"` with a `reason` and
 * carries no percent at all (`worst` null, every `windows[].percent` null, no
 * `session` / `weekly` / `monthly`): a planner must treat it as neither spent nor free.
 * A window that rolled after the last reading is unmeasured (`percent: null`
 * in `windows`, left out of the slots), the switcher's rule
 * (`switchUsagePercent`) applied to every labeled window, the model-scoped
 * weeks included: a row is stricter than the switcher where one of those
 * rolled. One unmeasured window makes the row
 * unknown, unless another live window is already at its limit (the row is then
 * known and exhausted, whatever the unmeasured one holds). A poll or probe that
 * failed after the last reading makes it unknown too, as does a login that no
 * longer works. `status` is "no data" for those rows, never "headroom".
 * `reading` overrides `has_room`: it is null on an unknown row, except a Claude
 * account the daemon has not read at all, which keeps the `true` it always had.
 *
 * The rows are not one pool. A consumer of the old Claude-only semantics (the
 * accounts auto-switch and `cast accounts use` can choose from) filters on
 * `provider === "claude"` and no `source`, or on `switch_target`: a row with a
 * `source` was read from a usage source the person registered, and is never one
 * of the saved logins, even when the source maps to the Claude agent. */
export interface AccountUsageRow {
  provider: string;
  /** Set on a Claude provider profile's row: the account is the profile, not a saved login. */
  via?: "claude-profile";
  /** Set on a row read through a registered usage source (`cast usage source`): the name it was registered under. */
  source?: string;
  name: string;
  email?: string;
  active: boolean;
  /** What decides whether a session can land on it now, most binding first. */
  status: "active" | "reserved" | "login expired" | "access refused" | "exhausted" | "no data" | "headroom";
  /** Whether auto-switch would pick it (fallbackProfiles), the same set `cast usage` counts. Always false off Claude. */
  switch_target: boolean;
  /** Where auto-switch would put it among the switch targets, 1 first: the order the default report's fallbacks follow. It ignores model-scoped weeks and accounts auto-switch tried recently, so the server can still skip a target ranked here. Absent on a row that is not a target. */
  switch_rank?: number;
  /** No window is pegged right now, so a parked session continued here can run.
   * Overridden by `reading`: when that is "unknown" there is no answer, whatever
   * this says (null on an unknown row, except a Claude account never read, which
   * stays `true` for old consumers). */
  has_room: boolean | null;
  /** The worst measured window; null on an unknown row. */
  worst: number | null;
  windows: AccountWindowLine[];
  session?: UsageSlot;
  weekly?: UsageSlot;
  monthly?: UsageSlot;
  reading: "known" | "unknown";
  /** Why the reading is unknown. */
  reason?: string;
  /** The command that would give an unknown row a reading. */
  hint?: string;
  credits?: { has_credits: boolean; unlimited?: boolean; balance?: string };
  fetched_at?: number;
  reserved_for?: string;
  /** When this provider's accounts run out together at the last day's pace, over all of the person's machines: the same on
   * every row of the provider. Absent when the server could not be asked, and on a row read through a usage source. */
  pool_runway?: Omit<Runway, "line">;
}

/** The session / weekly / monthly slots of a reading, each as of `now`. A key is left out when the provider has no such window. */
export function usageSlots(
  usage: { fetched_at: number; session?: UsageSlot; weekly?: UsageSlot; monthly?: UsageSlot } | undefined | null,
  now: number,
): Pick<AccountUsageRow, "session" | "weekly" | "monthly"> {
  const out: Pick<AccountUsageRow, "session" | "weekly" | "monthly"> = {};
  for (const k of ["session", "weekly", "monthly"] as const) {
    const w = usage?.[k];
    // A window that rolled after the reading has no percent to report.
    if (w && !isWindowUnmeasured(w, usage!.fetched_at, now)) out[k] = { percent: livePercent(w, now), ...(w.resets_at != null ? { resets_at: w.resets_at } : {}) };
  }
  return out;
}

/** An unknown row lists its windows but carries no number read from the reading it distrusts, neither a percent nor a reset time: the one place that rule lives. */
export function withoutPercents(windows: AccountWindowLine[]): AccountWindowLine[] {
  return windows.map(({ resets_at: _stale, ...w }) => ({ ...w, percent: null }));
}

/** What a stored reading says as of `now`, for any provider: the windows with
 * unmeasured ones carrying no percent, and why the row is unknown when it is.
 * `failure` is the daemon's last failed poll or probe of the account (a
 * failure the reading is newer than does not count: that reading is what came
 * after it). `noun` names the failing step in the reason. */
export function assessReading(
  usage: CcUsage | undefined | null,
  now: number,
  opts: { failure?: UsageRetryState; noun: string; emptyReason: string },
): { windows: AccountWindowLine[]; reason?: string; worst: number | null } {
  if (!usage) return { windows: [], worst: null };
  const labeled = labeledUsageWindows(usage);
  const lines = labeled.map((w) => ({
    label: w.label,
    resets_at: w.resets_at,
    rolled: isWindowRolled(w, now),
    percent: isWindowUnmeasured(w, usage.fetched_at, now) ? null : livePercent(w, now),
  }));
  const unmeasured = lines.filter((w) => w.percent === null).map((w) => w.label);
  // A failure with no timestamp counts as newer than the reading: a note that cannot be dated must not hide itself.
  const failure = opts.failure && (opts.failure.failures ?? 1) > 0 && !(opts.failure.failed_at <= usage.fetched_at) ? opts.failure : undefined;
  const reason = failure
    ? `the last ${opts.noun} failed: ${failure.reason}, and the reading is ${formatAgo(now - usage.fetched_at)}`
    : lines.length === 0 ? opts.emptyReason
      : unmeasured.length > 0 && !isUsageExhausted(usage, now)
        ? `${unmeasured.join(", ")} reset after the last reading (${formatAgo(now - usage.fetched_at)}), so ${unmeasured.length > 1 ? "their" : "its"} usage is not measured yet`
        : undefined;
  // An unknown row carries no percent anywhere, so nothing on it reads as a number to plan around.
  if (reason) return { windows: withoutPercents(lines), reason, worst: null };
  // `worst` is the account's own session and week, as `worstUsagePercent` and `isUsageExhausted` read it, and null when neither is measured:
  // a model-scoped week is listed but caps only its model, and never decides `worst`.
  const own = [usage.session, usage.weekly].flatMap((w) => (w && !isWindowUnmeasured(w, usage.fetched_at, now) ? [livePercent(w, now)] : []));
  return { windows: lines, worst: own.length === 0 ? null : Math.max(...own) };
}

/** One Claude account's reading as of `now`: its windows and why the reading is unknown, if it is. */
function claudeReading(p: UsageProfile, now: number): ReturnType<typeof assessReading> {
  const read = assessReading(p.usage, now, { failure: p.retry, noun: "poll", emptyReason: "the reading carries no limit windows" });
  if (p.usage) return read;
  const reason = p.pool_unread
    ? `the pool meter could not be read from the server: ${p.pool_unread}`
    : p.retry ? `no usage reading, the poll is failing: ${p.retry.reason}` : "no usage reading from the daemon yet";
  return { ...read, reason };
}

/** Every saved account with its windows, from the daemon's cache: what `cast usage` says for the active one, for all of them. */
export function buildAccountUsage(profiles: UsageProfile[], now: number): AccountUsageRow[] {
  const activeEmail = profiles.find((p) => p.active)?.email;
  // The server's order: it ranks on the snapshot alone and never sees a failing poll.
  const rank = new Map(switchTargets(profiles, activeEmail, now).map((p, i) => [p.name, i + 1]));
  return profiles.map((p) => {
    const tokenLive = !!p.setup_token && p.setup_token.expires_at > now;
    const read = claudeReading(p, now);
    const reason = read.reason;
    const status: AccountUsageRow["status"] = p.active ? "active"
      : p.reserved_for ? "reserved"
        : p.access_refused_at ? "access refused"
          : p.login_expired_at && !tokenLive ? "login expired"
            : reason ? "no data"
              : isUsageExhausted(p.usage, now) ? "exhausted"
                : "headroom";
    return {
      provider: "claude",
      ...poolShown(p),
      active: !!p.active,
      status,
      switch_target: rank.has(p.name),
      ...(rank.has(p.name) ? { switch_rank: rank.get(p.name) } : {}),
      // An account the daemon has never read keeps the `true` it always had.
      has_room: reason && (p.usage || p.retry) ? null : !isUsageExhausted(p.usage, now),
      worst: read.worst,
      windows: read.windows,
      ...(reason ? {} : usageSlots(p.usage, now)),
      reading: reason ? "unknown" : "known",
      ...(reason ? { reason } : {}),
      fetched_at: p.usage?.fetched_at,
      ...(p.reserved_for ? { reserved_for: p.reserved_for } : {}),
    };
  });
}

// A usage source mapped to Claude lists its accounts apart from the saved logins: they are not switch targets and the login group's count and hints leave them out.
const CLAUDE_SOURCE_GROUP = "claude (usage sources)";
const PROVIDER_TITLES: Record<string, string> = { claude: "Claude", codex: "Codex", [CLAUDE_SOURCE_GROUP]: "Claude (usage sources)" };
const groupOf = (r: AccountUsageRow): string => (r.source && r.provider === "claude" ? CLAUDE_SOURCE_GROUP : r.provider);

/** One account's line: name, each window's percent and reset, then its status; an unknown reading says why instead of showing a bar. */
function accountLine(r: AccountUsageRow, width: number, now: number, c: Record<string, string>): string {
  const windows = r.reading === "unknown"
    ? `${c.dim}unknown: ${r.reason ?? "no reading"}${r.hint ? `. Fix: ${r.hint}` : ""}${c.reset}`
    : r.windows.map((w) => {
      if (w.percent === null) return `${w.label} ${c.dim}unmeasured${c.reset}`;
      const tone = w.percent >= 100 ? c.red : w.percent >= USAGE_WARN_PERCENT ? c.yellow : c.green;
      const pct = w.rolled ? `${c.dim}reset${c.reset}` : `${tone}${Math.round(w.percent)}%${c.reset}`;
      const reset = !w.rolled && w.resets_at && w.resets_at > now ? ` ${c.dim}${formatCountdown(w.resets_at - now)}${c.reset}` : "";
      return `${w.label} ${pct}${reset}`;
    }).join(`${c.dim} · ${c.reset}`);
  const tone = r.status === "active" ? c.cyan : r.status === "headroom" ? c.green : r.status === "exhausted" || r.status === "login expired" || r.status === "access refused" ? c.red : c.dim;
  const age = r.fetched_at ? ` ${c.dim}${formatAgo(now - r.fetched_at)}${c.reset}` : "";
  const via = r.source ? ` ${c.dim}via ${r.source}${c.reset}` : "";
  return `${r.active ? "●" : "○"} ${pad(r.name, width)} ${windows}  ${tone}${r.status}${c.reset}${age}${via}`;
}

/** The listing, grouped by provider with Claude first. Only the Claude group
 * carries the auto-switch count and the `cast accounts use` / continue hints:
 * they speak for Claude's saved accounts, and a spent row of another provider is
 * not a reason to wait or a target to switch to. A machine with one provider
 * prints no headings, as before. */
export function renderAccountUsage(
  rows: AccountUsageRow[],
  now: number,
  c: Record<string, string>,
  opts: { footer?: boolean; headings?: boolean } = {},
): string {
  if (!rows.length) return `${c.dim}No saved profiles. Save the current login with:${c.reset} cast accounts save <name>`;
  const groups = new Map<string, AccountUsageRow[]>();
  for (const r of [...rows.filter((x) => groupOf(x) === "claude"), ...rows.filter((x) => groupOf(x) !== "claude")]) {
    groups.set(groupOf(r), [...(groups.get(groupOf(r)) ?? []), r]);
  }
  // A list with no Claude group still names its provider: bare rows read as Claude accounts.
  const headings = opts.headings ?? (groups.size > 1 || !groups.has("claude"));
  const out: string[] = [];
  for (const [provider, group] of groups) {
    if (out.length) out.push("");
    if (headings) out.push(`${c.cyan}${PROVIDER_TITLES[provider] ?? (group[0]!.via ? `${provider} (Claude profiles)` : provider)}${c.reset}`);
    const width = Math.max(...group.map((r) => r.name.length)) + 1;
    out.push(...group.map((r) => accountLine(r, width, now, c)));
    const runway = group.find((r) => r.pool_runway)?.pool_runway;
    if (runway) out.push(`${needsAccount(runway) ? c.yellow : c.dim}Runway: ${describeRunway(runway, provider, now)}${c.reset}`);
    if (provider !== "claude" || opts.footer === false) continue;
    const targets = group.filter((r) => r.switch_target);
    // Each target says what it is: an account the daemon has not read is still a target, just not one with known headroom.
    const kinds = [...new Set(targets.map((r) => r.status))].join(" or ") || "headroom";
    out.push(`${c.dim}${targets.length} of ${group.length} accounts are auto-switch targets now (${kinds}, reachable, not reserved)${c.reset}`);
    // The account in use comes first: a person may have just chosen it, and a
    // continue restarts parked sessions onto it. Naming another account here
    // moves every machine off that choice.
    const active = group.find((r) => r.active);
    // The first target in the switcher's order, the same account the default report names as best.
    const best = [...targets].sort((a, b) => (a.switch_rank ?? Infinity) - (b.switch_rank ?? Infinity))[0];
    const bestName = best && best.reading === "unknown" ? `${best.name} (no usage reading)` : best?.name;
    if (active?.reading === "known" && active.has_room) out.push(`${c.dim}Sessions parked on a limit continue now on ${active.name}, the account in use, workers included:${c.reset} cast accounts continue --yes --include-subagents`);
    // An account in use with no reading (never read, stale or failed) is neither spent nor free: no claim about where sessions go.
    else if (best && (!active || active.has_room === false)) out.push(`${c.dim}${active ? `${active.name} is spent; s` : "S"}essions parked on a limit continue now on ${bestName}, workers included:${c.reset} cast accounts use ${best.name} --continue --yes --include-subagents`);
  }
  return out.join("\n");
}

/** Every provider's accounts in one list: Claude's saved accounts first, then
 * the rest. The other providers are read lazily from what the daemon already
 * keeps (never from the provider), so a plain `cast` start pays nothing for them. */
export async function buildAllProviderUsage(
  profiles: UsageProfile[],
  now: number,
  opts: { codex?: import("./codexUsageRows.js").CodexUsageProfile[]; gateway?: AccountUsageRow[]; external?: boolean } = {},
): Promise<AccountUsageRow[]> {
  return [...buildAccountUsage(profiles, now), ...(await buildOtherProviderUsage(now, opts))];
}

/** The non-Claude rows alone: what `cast usage` appends under the active Claude account. */
export async function buildOtherProviderUsage(
  now: number,
  opts: { codex?: import("./codexUsageRows.js").CodexUsageProfile[]; gateway?: AccountUsageRow[]; external?: boolean } = {},
): Promise<AccountUsageRow[]> {
  const { buildCodexUsageRows, loadLocalCodexUsageProfiles } = await import("./codexUsageRows.js");
  const local = !opts.gateway;
  const gateway = opts.gateway ?? (await (await import("./gatewayUsageRows.js")).loadLocalGatewayUsageRows(now));
  // The registered usage sources join the rows read from this machine, not rows a caller passed in.
  const withSources = local && opts.external !== false ? await (await import("./externalUsageRows.js")).loadExternalUsageRows(gateway, now) : gateway;
  return [...buildCodexUsageRows(opts.codex ?? loadLocalCodexUsageProfiles(), now), ...withSources];
}

/** The report with the other providers' accounts under `providers`, when this machine has any. */
export async function withOtherProviders(
  report: UsageReport,
  opts: { codex?: import("./codexUsageRows.js").CodexUsageProfile[]; gateway?: AccountUsageRow[]; external?: boolean } = {},
): Promise<UsageReport> {
  const providers = await buildOtherProviderUsage(report.now, opts);
  return providers.length ? { ...report, providers } : report;
}

/**
 * `cast usage key set|rm|ls`: the key each provider profile's usage reader
 * uses, which is its own and never the profile's token. Mounted on `cast usage`
 * from index.ts. The action code is loaded when a key command runs.
 */
export function usageKeyCommand(deps?: import("./usageKeyCli.js").KeyCliDeps): Command {
  const run = (fn: (m: typeof import("./usageKeyCli.js"), d: import("./usageKeyCli.js").KeyCliDeps) => Promise<void>) => async () => {
    const m = await import("./usageKeyCli.js");
    try {
      await fn(m, deps ?? m.defaultKeyCliDeps);
    } catch (err) {
      if (!(err instanceof m.UsageKeyError)) throw err;
      console.error(err.message);
      process.exitCode = 1;
    }
  };
  const key = new Command("key").description("The key each provider profile's usage reader uses (never the profile's own token): set, rm, ls");
  key.command("set <profile>")
    .description("Store the usage key for a provider profile. It is read from a hidden prompt or stdin, never from an argument")
    .option("--provider <provider>", "opencode-go or kimi (default: the gateway the profile's endpoint is)")
    .allowExcessArguments(false)
    .action((profile: string, o: { provider?: string }) => run((m, d) => m.runKeySet(profile, o, d))());
  key.command("rm <profile>").description("Remove a profile's usage key").allowExcessArguments(false)
    .action((profile: string) => run((m, d) => m.runKeyRm(profile, d))());
  key.command("ls").description("Each provider profile, its provider and whether a usage key is set (never the key)").option("--json", "machine-readable").allowExcessArguments(false)
    .action((o: { json?: boolean }) => run((m, d) => m.runKeyLs(d, o.json === true))());
  return key;
}

/**
 * `cast usage source add|rm|ls`: the HTTP usage sources the daemon reads
 * (usageSources.ts), each mapped to an agent client or a provider profile.
 * Mounted on `cast usage` from index.ts. The action code is loaded when a
 * source command runs.
 */
export function usageSourceCommand(deps?: import("./usageSourceCli.js").SourceCliDeps): Command {
  const run = (fn: (m: typeof import("./usageSourceCli.js"), d: import("./usageSourceCli.js").SourceCliDeps) => Promise<void>) => async () => {
    const m = await import("./usageSourceCli.js");
    try {
      await fn(m, deps ?? m.defaultSourceCliDeps);
    } catch (err) {
      if (!(err instanceof m.UsageSourceError)) throw err;
      console.error(err.message);
      process.exitCode = 1;
    }
  };
  const source = new Command("source").description("HTTP usage sources the daemon reads for an agent or a provider profile: add, rm, ls");
  source.command("add <name> <url>")
    .description("Register a usage source: https, or http://localhost for an adapter on this machine. The key is read from a hidden prompt, stdin or a file, never from an argument")
    .option("--agent <client>", "the agent client its accounts belong to (codex, opencode, ...)")
    .option("--profile <profile>", "the Claude provider profile it reads")
    .option("--key", "read the key it needs from a hidden prompt or piped stdin")
    .option("--key-file <path>", "read the key from the first line of a file")
    .allowExcessArguments(false)
    .action((name: string, url: string, o: import("./usageSourceCli.js").SourceAddOptions) => run((m, d) => m.runSourceAdd(name, url, o, d))());
  source.command("rm <name>").description("Remove a usage source").allowExcessArguments(false)
    .action((name: string) => run((m, d) => m.runSourceRm(name, d))());
  source.command("ls").description("Each usage source, what it maps to and whether a key is set (never the key)").option("--json", "machine-readable").allowExcessArguments(false)
    .action((o: { json?: boolean }) => run((m, d) => m.runSourceLs(d, o.json === true))());
  return source;
}

/** Commander prints an unknown option as typed, `--key=<value>` included. A value is never echoed, so a key typed that way stays out of the terminal and its scrollback. */
const hideOptionValues = (c: Command): Command => {
  c.configureOutput({ outputError: (str, write) => write(str.replace(/(--[\w-]+=)[^\s'"]*/g, "$1<hidden>")) });
  c.commands.forEach(hideOptionValues);
  return c;
};

/**
 * `cast usage`'s subcommands (`key`, `source`), mounted on the `usage` command.
 * Positional options are on, so `--json` after `source ls` or `key ls` reaches
 * that subcommand and not the `usage` command's own `--json`, which takes it
 * first otherwise and runs the report.
 */
export function mountUsageSubcommands(
  usage: Command,
  deps: { key?: import("./usageKeyCli.js").KeyCliDeps; source?: import("./usageSourceCli.js").SourceCliDeps } = {},
): Command {
  return hideOptionValues(usage.enablePositionalOptions().addCommand(usageKeyCommand(deps.key)).addCommand(usageSourceCommand(deps.source)));
}
