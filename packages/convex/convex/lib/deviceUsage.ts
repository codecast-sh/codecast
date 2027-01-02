// Whether a machine's agents have anything left to work with. On 2026-12-31 Codecast Worker 7 had no usage from 16:45 to
// 19:18 UTC and went on being given changes: seven of nine sat in Review for over two hours, while a machine with room
// took one through in 27 minutes.
import { isUsageExhausted, switchTargets, switchUsagePercent, type CcUsage } from "@codecast/shared/contracts";
import { fleetAccount } from "../ccAccountsShared";

type Accounts = { active_email?: string; profiles: any[] } | null | undefined;
export type MeteredDevice = { cc_accounts?: Accounts; codex_accounts?: Accounts; codex_usage?: CcUsage | null };

/** The Claude account in use is spent, and none the machine can switch to is measured with room. */
function claudeSpent(accounts: Accounts, now: number): boolean {
  if (!accounts) return false;
  const fleet = fleetAccount(accounts, now);
  const own = accounts.profiles.find((p) => (fleet.profile ? p.name === fleet.profile : !!p.email && p.email === fleet.email));
  return isUsageExhausted(own?.usage, now) && !switchTargets(accounts.profiles, fleet.email, now).some((p) => switchUsagePercent(p.usage, now) !== null);
}

/** Known to have neither Claude nor Codex usage left: a hand of either kind started there waits for a reset. An agent
 *  with no reading is not known to be spent. The same reading a run's own machine takes (cli workflow/handAgent.ts hasRoom). */
export function outOfUsage(device: MeteredDevice, now: number): boolean {
  const codex = device.codex_accounts;
  const meter = codex?.profiles.find((p) => p.email && p.email === codex.active_email)?.usage ?? device.codex_usage;
  return isUsageExhausted(meter, now) && claudeSpent(device.cc_accounts, now);
}
