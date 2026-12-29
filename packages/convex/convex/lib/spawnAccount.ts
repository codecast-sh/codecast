// Whether a session can start on an account a spawner named. Pure: spawn.ts
// asks as the spawn is made, startQueue.ts again as a queued start goes out.
import { fleetAccount, profileHasSetupToken } from "../ccAccountsShared";

type FleetAccounts = NonNullable<Parameters<typeof fleetAccount>[0]>;

/** Why `cast spawn --account <name>` cannot launch on a machine with this
 *  inventory, or null. Says nothing when the machine reports none. A machine
 *  on the shared pool runs every session on the one pooled account its store
 *  carries, so it takes no other name but a login of its own that is saved
 *  there. Refused here, where the spawner reads it: the daemon's own refusal
 *  holds the brief for an account that may never come. */
export function accountSpawnProblem(accounts: FleetAccounts | undefined | null, name: string, now: number): string | null {
  if (!accounts) return null;
  if (accountOffStore(accounts, name, now)) {
    return `that machine runs on the shared account pool and is not on "${name}" now. Leave out --account to start on the account it runs on, or move the machine first: cast accounts use <name>`;
  }
  const profile = accounts.profiles.find((p) => p.name === name);
  if (!profile) {
    const byEmail = accounts.profiles.find((p) => p.email?.toLowerCase() === name.toLowerCase());
    if (byEmail) return `--account takes a profile name, not an email: that account is saved there as "${byEmail.name}"`;
    const saved = accounts.profiles.map((p) => p.name).join(", ") || "none";
    return `no saved account named "${name}" (saved there: ${saved}). Sign into it on that machine, then run: cast accounts save <name>`;
  }
  if (profile.pool_share_id || profile.token || profileHasSetupToken(profile, now)) return null;
  if (name === accounts.launch_profile || (profile.email && profile.email === accounts.active_email)) return null;
  return `account "${name}" has no launch credential there. Sign into it again on that machine from Settings, or run: cast accounts token ${name}`;
}

/** Whether `name` is an account a machine on the shared pool cannot start a session on: neither the account its store
 *  carries nor a login of its own saved there. The store moves by itself as accounts fill up, so a start that waited
 *  in a queue is asked again when it goes out (startQueue.ts), and then runs on the store like one that names none. */
export function accountOffStore(accounts: FleetAccounts | undefined | null, name: string, now: number): boolean {
  if (!accounts?.fleet_store) return false;
  const runsOn = fleetAccount(accounts, now).profile;
  if (!runsOn || name === runsOn) return false;
  const profile = accounts.profiles.find((p) => p.name === name);
  return !profile || !!profile.pool_share_id;
}
