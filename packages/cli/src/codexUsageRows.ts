// Codex accounts as `cast usage` rows. Nothing here reads Codex or its
// backend: the daemon already keeps a per-account snapshot
// (~/.codecast/codex-usage-accounts.json, refreshed on the usage cadence by
// refreshCodexUsageSnapshots, the same file the web header meter's heartbeat
// payload comes from), and this turns that file plus the profile index into
// the row shape every provider shares.
//
// Loaded lazily by usageCommand: Codex's account module is not on the boot
// graph of an ordinary `cast` start.

import { isUsageExhausted } from "@codecast/shared/contracts";
import { codexUsageKey, activeCodexSummary, decodeCodexAuth, heardCodexLimits, readProfileAuth, readProfileIndex, readUsageCache } from "./codexAccounts.js";
import type { CodexUsageSnapshot } from "./codexUsage.js";
import type { UsageRetryState } from "./usageRetry.js";
import { assessReading, usageSlots, withoutPercents, type AccountUsageRow } from "./usageCommand.js";

export interface CodexUsageProfile {
  name: string;
  email?: string;
  plan?: string;
  active?: boolean;
  usage?: CodexUsageSnapshot;
  /** The daemon's last failed probe of this account (codex-usage-accounts.json, backend_retries). */
  retry?: UsageRetryState;
  /** Whether the saved login still holds ChatGPT tokens. Only that bit is read from the login file, never a token. Unset: not known. */
  loginUsable?: boolean;
}

/** Saved Codex profiles joined with the daemon's snapshots. The live login need
 * not be a saved profile (the daemon saves it on its next tick), so it is
 * synthesized when none covers it. A machine without Codex gets []. */
export function loadLocalCodexUsageProfiles(): CodexUsageProfile[] {
  try {
    const { accounts, backend_retries: retries } = readUsageCache();
    const active = activeCodexSummary();
    const index = readProfileIndex();
    const activeKey = codexUsageKey(active, index);
    // A cloud host has no probed meter, only what Codex said there as turns ran.
    const heard = heardCodexLimits();
    const activeUsage = (key: string) => (heard && heard.fetched_at > (accounts[key]?.fetched_at ?? 0) ? heard : accounts[key]);
    const profiles: CodexUsageProfile[] = [];
    let coversActive = false;
    for (const [name, meta] of Object.entries(index.profiles)) {
      const key = codexUsageKey(meta, index) ?? "";
      const isActive = !!activeKey && key === activeKey;
      if (isActive) coversActive = true;
      const usage = isActive ? activeUsage(key) : accounts[key];
      // The probe's live plan beats the claim saved with the profile.
      profiles.push({
        name, email: meta.email, plan: usage?.plan_type ?? meta.plan, active: isActive, usage, retry: retries?.[key],
        loginUsable: isActive ? active.usable : decodeCodexAuth(readProfileAuth(name)).usable,
      });
    }
    profiles.sort((a, b) => a.name.localeCompare(b.name));
    if (activeKey && !coversActive) {
      const usage = activeUsage(activeKey);
      profiles.push({ name: "(active login)", email: active.email, plan: usage?.plan_type, active: true, usage, retry: retries?.[activeKey], loginUsable: active.usable });
    }
    return profiles;
  } catch {
    // A corrupt index is not a reason to fail `cast usage`: list what is readable.
    return [];
  }
}

const NO_LOGIN_REASON = "the saved login no longer holds ChatGPT tokens (signed out or an API key), sign in to Codex again";

export function buildCodexUsageRows(profiles: CodexUsageProfile[], now: number): AccountUsageRow[] {
  return profiles.map((p) => {
    const usage = p.usage;
    const read = assessReading(usage, now, { failure: p.retry, noun: "probe", emptyReason: "the Codex reading carries no limit windows" });
    // A dead login outranks the snapshot it left behind: the daemon stopped
    // probing the account, so nothing refreshes it. No snapshot at all says so,
    // a snapshot with no window in it and one that failed or went stale say why.
    const reason = p.loginUsable === false ? NO_LOGIN_REASON
      : !usage ? "no Codex usage reading yet, the daemon reads it every few minutes"
        : read.reason;
    const status: AccountUsageRow["status"] = p.active ? "active"
      : p.loginUsable === false ? "login expired"
        : reason ? "no data"
          : isUsageExhausted(usage, now) ? "exhausted" : "headroom";
    const known = !reason;
    return {
      provider: "codex",
      name: p.name,
      email: p.email,
      active: !!p.active,
      status,
      switch_target: false,
      has_room: known ? !isUsageExhausted(usage, now) : null,
      worst: known ? read.worst : null,
      // Whatever made the row unknown (a dead login included), its windows carry no number.
      windows: known ? read.windows : withoutPercents(read.windows),
      ...(known ? usageSlots(usage, now) : {}),
      reading: known ? "known" : "unknown",
      ...(reason ? { reason } : {}),
      ...(known && usage?.credits ? { credits: usage.credits } : {}),
      fetched_at: usage?.fetched_at,
    };
  });
}
