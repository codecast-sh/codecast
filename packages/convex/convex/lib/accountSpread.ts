// Which account a machine takes when it must leave the one it runs on. Every
// machine decides alone and from the same meters, so ranking by room alone
// sends them all to the same account: on 2026-12-28 nine machines sat on one
// and spent its 5 hour window in half an hour. Here a machine counts who is
// already on each account, moves still on their way included.
import type { Doc } from "../_generated/dataModel";
import { headroomScore, type CcUsage } from "@codecast/shared/contracts";
import { fleetAccount } from "../ccAccountsShared";

/** Past this, an account is a last resort however few machines are on it. */
export const ROOMY_PERCENT = 80;
/** How long a switch the server sent may take to show in the machine's heartbeat. */
export const MOVE_IN_FLIGHT_MS = 5 * 60 * 1000;

const key = (email?: string | null) => (email ?? "").trim().toLowerCase();

export type AccountChoice = {
  /** Machines on each account, by lowercased email. */
  machines?: ReadonlyMap<string, number>;
  /** Accounts kept for the machines this one belongs to (keptAccounts). */
  kept?: ReadonlySet<string>;
};

type MachineRow = Pick<Doc<"devices">, "device_id" | "cc_accounts" | "cc_auto_switch_state">;

/** The account a machine is on, or is being moved to. */
function accountOf(d: MachineRow, now: number): string {
  const state = d.cc_auto_switch_state;
  const at = state?.last_action_at ?? 0;
  if (now - at < MOVE_IN_FLIGHT_MS && at > (d.cc_accounts?.active_since ?? 0)) {
    const name = /^(?:switch|ahead):(.+)$/.exec(state?.last_action ?? "")?.[1];
    const email = name ? d.cc_accounts?.profiles.find((p) => p.name === name)?.email : undefined;
    if (email) return key(email);
  }
  return key(fleetAccount(d.cc_accounts, now).email);
}

/** How many of `devices`, leaving out the one that is choosing, are on each account. */
export function machinesByAccount(devices: readonly MachineRow[], choosing: string, now: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of devices) {
    if (d.device_id === choosing) continue;
    const email = accountOf(d, now);
    if (email) out.set(email, (out.get(email) ?? 0) + 1);
  }
  return out;
}

/** The accounts a person kept for the computers they sit at: narrowed to
 *  machines none of which is a cloud host. */
export function keptAccounts(
  shares: ReadonlyArray<Pick<Doc<"account_shares">, "email" | "team_id" | "device_ids">>,
  devices: ReadonlyArray<Pick<Doc<"devices">, "device_id" | "is_remote">>,
  deviceId: string,
): Set<string> {
  const local = new Set(devices.filter((d) => !d.is_remote).map((d) => d.device_id));
  return new Set(shares
    .filter((s) => !s.team_id && s.device_ids?.includes(deviceId) && s.device_ids.every((id) => local.has(id)))
    .map((s) => key(s.email)));
}

/**
 * Orders the accounts a machine may move to (fallbackProfiles, roomiest
 * first): its kept accounts while they have room, then accounts with room by
 * how few machines are on them, then the nearly spent, then the unmeasured.
 * Ties keep the order they came in.
 */
export function rankForMachine<P extends { email?: string; usage?: CcUsage | null }>(profiles: readonly P[], choice: AccountChoice | undefined, now: number): P[] {
  if (!choice) return [...profiles];
  const tier = (p: P) => {
    const used = headroomScore(p.usage, now);
    if (used < ROOMY_PERCENT) return choice.kept?.has(key(p.email)) ? 0 : 1;
    return used <= 100 ? 2 : 3;
  };
  const load = (p: P) => choice.machines?.get(key(p.email)) ?? 0;
  return profiles
    .map((p) => ({ p, tier: tier(p), load: load(p) }))
    .sort((a, b) => a.tier - b.tier || a.load - b.load)
    .map((x) => x.p);
}
