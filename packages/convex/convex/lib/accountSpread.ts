// Which account a machine takes when it must leave the one it runs on. Every
// machine decides alone and from the same meters, so ranking by room alone
// sends them all to the same account: on 2026-12-28 nine machines sat on one
// and spent its 5 hour window in half an hour. Here a machine counts who is
// already on each account, moves still on their way included, and
// rankForMachine (shared accountRank.ts) orders the accounts by that.
import type { AccountChoice, AccountPlacement } from "@codecast/shared/contracts";
import type { Doc } from "../_generated/dataModel";
import { fleetAccount, listOnlineDevices } from "../ccAccountsShared";

/** How long a switch the server sent may take to show in the machine's heartbeat. */
export const MOVE_IN_FLIGHT_MS = 5 * 60 * 1000;

const key = (email?: string | null) => (email ?? "").trim().toLowerCase();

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

/** What this machine weighs beside the meters when it picks its next account. */
export async function accountChoice(
  ctx: { db: any },
  machine: Doc<"devices">,
  online: Doc<"devices">[],
  now: number,
  // The person's devices, when the caller already read them.
  known?: readonly Doc<"devices">[],
): Promise<AccountChoice> {
  const machines = machinesByAccount(online, machine.device_id, now);
  if (machine.is_remote) return { machines };
  const [shares, devices] = await Promise.all([
    ctx.db.query("account_shares").withIndex("by_user_email", (q: any) => q.eq("user_id", machine.user_id)).collect(),
    known ?? ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", machine.user_id)).collect(),
  ]);
  return { machines, kept: keptAccounts(shares, devices, machine.device_id) };
}

/** Places accounts as `machine` would weigh them if it had to move now. */
export async function placerFor(ctx: { db: any }, machine: Doc<"devices"> | undefined, now: number): Promise<(profile: { email?: string }) => AccountPlacement> {
  if (!machine) return () => ({});
  const { devices, online } = await listOnlineDevices(ctx, machine.user_id, now);
  const choice = await accountChoice(ctx, machine, online, now, devices);
  return (profile) => placementOf(profile, choice);
}

/** A choice as it stands for one account, sent with the profile. */
export function placementOf(profile: { email?: string }, choice: AccountChoice | undefined): AccountPlacement {
  if (!choice) return {};
  const email = key(profile.email);
  return { on_machines: choice.machines?.get(email) ?? 0, ...(choice.kept?.has(email) ? { kept: true } : {}) };
}
