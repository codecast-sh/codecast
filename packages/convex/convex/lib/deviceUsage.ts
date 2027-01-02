// Whether a machine's agents have anything left to work with. On 2026-12-31 Codecast Worker 7 had no usage from 16:45 to
// 19:18 UTC and went on being given changes: seven of nine sat in Review for over two hours, while a machine with room
// took one through in 27 minutes.
import { isUsageExhausted, switchTargets, switchUsagePercent, type CcUsage } from "@codecast/shared/contracts";
import { fleetAccount } from "../ccAccountsShared";

type Accounts = { active_email?: string; profiles: any[] } | null | undefined;
export type MeteredDevice = { cc_accounts?: Accounts; codex_accounts?: Accounts; codex_usage?: CcUsage | null };

function activeProfile(accounts: NonNullable<Accounts>, now: number) {
  const fleet = fleetAccount(accounts, now);
  return accounts.profiles.find((p) => (fleet.profile ? p.name === fleet.profile : !!p.email && p.email === fleet.email));
}

/** The Claude account in use is spent, and none the machine can switch to is measured with room. */
function claudeSpent(accounts: Accounts, now: number): boolean {
  if (!accounts) return false;
  return isUsageExhausted(activeProfile(accounts, now)?.usage, now) && !switchTargets(accounts.profiles, fleetAccount(accounts, now).email, now).some((p) => switchUsagePercent(p.usage, now) !== null);
}

const codexMeter = (device: MeteredDevice) => device.codex_accounts?.profiles.find((p) => p.email && p.email === device.codex_accounts!.active_email)?.usage ?? device.codex_usage;
const measuredWithRoom = (usage: CcUsage | null | undefined, now: number) => switchUsagePercent(usage, now) !== null && !isUsageExhausted(usage, now);

/** Measured to have usage left for this agent, on the account in use or one the machine can switch to. No reading is a no. */
export function usageLeft(device: MeteredDevice, agent: "claude" | "codex", now: number): boolean {
  if (agent === "codex") return measuredWithRoom(codexMeter(device), now);
  const accounts = device.cc_accounts;
  if (!accounts) return false;
  const own = activeProfile(accounts, now);
  return measuredWithRoom(own?.usage, now) || switchTargets(accounts.profiles, fleetAccount(accounts, now).email, now).some((p) => measuredWithRoom(p.usage, now));
}

/** Known to have neither Claude nor Codex usage left: a hand of either kind started there waits for a reset. An agent
 *  with no reading is not known to be spent. The same reading a run's own machine takes (cli workflow/handAgent.ts hasRoom). */
export function outOfUsage(device: MeteredDevice, now: number): boolean {
  return isUsageExhausted(codexMeter(device), now) && claudeSpent(device.cc_accounts, now);
}
