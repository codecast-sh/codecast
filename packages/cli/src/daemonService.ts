/**
 * Whose daemon service is it? A supervised daemon (a system unit, this user's codecast.service, the LaunchAgent) runs on
 * one state folder, normally ~/.codecast in the account's own home. The service is found by the account, so a command on
 * another folder (a test's temporary HOME, a second identity's CODECAST_DIR) finds it too, sees no daemon in its own
 * folder and used to start the machine's: one test did that about 3,240 times a day, and a daemon stopped on purpose came
 * back. Such a command never starts, stops, restarts or installs the service.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { accountHome, osUserName } from "./agentEnv.js";
import { defaultConfigDir } from "./config/configDir.js";
import { findSystemDaemonUnit, readSystemDaemonUnit } from "./systemdDaemonUnit.js";

/** A folder that is not there yet is named through its parent, so a linked home still compares equal. */
const real = (p: string): string => {
  try { return fs.realpathSync(p); } catch { /* not there */ }
  try { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)); } catch { return path.resolve(p); }
};

/** The state folder a system unit names for its daemon, or null when it leaves that to the account's home. */
export function unitStateDir(content: string, user: string): string | null {
  const set = (name: string) => new RegExp(`^\\s*Environment=(?:.*\\s)?"?${name}=([^"\\s]+)`, "m").exec(content)?.[1]?.replace(/%[iIu]/g, user);
  const home = set("HOME");
  return set("CODECAST_DIR") ?? (home ? path.join(home, ".codecast") : null);
}

/** The state folder a LaunchAgent written with a CODECAST_DIR runs on: it logs there. */
export const plistStateDir = (content: string): string | null => /<string>([^<]+)\/launchd\.out\.log<\/string>/.exec(content)?.[1] ?? null;

type ServiceFiles = { home?: string | null; systemUnit?: string | null; user?: string };

/** The state folder this account's daemon service runs on. */
export function serviceStateDir({ home = accountHome(), systemUnit = readSystemDaemonUnit(), user }: ServiceFiles = {}): string {
  const own = path.join(home ?? process.env.HOME ?? "", ".codecast");
  if (systemUnit !== null) return unitStateDir(systemUnit, user ?? osUserName()) ?? own;
  try {
    if (home) return plistStateDir(fs.readFileSync(path.join(home, "Library", "LaunchAgents", "sh.codecast.daemon.plist"), "utf-8")) ?? own;
  } catch { /* no LaunchAgent */ }
  return own;
}

/** Does this command use the state folder the account's daemon service runs on? */
export function ownsDaemonService(files?: ServiceFiles): boolean {
  return real(defaultConfigDir()) === real(serviceStateDir(files));
}

/** Why this command leaves the machine's daemon service alone, or null when the service is its own or there is none. */
export function foreignDaemonService(launchAgent: string | null): string | null {
  const home = process.env.HOME;
  const userUnit = process.platform === "linux" && !!home && fs.existsSync(path.join(home, ".config", "systemd", "user", "codecast.service"));
  if (!launchAgent && !userUnit && !findSystemDaemonUnit()) return null;
  return ownsDaemonService() ? null
    : `The daemon service on this machine runs on ${serviceStateDir()}, and this command uses ${defaultConfigDir()} (HOME or CODECAST_DIR points there), so it leaves the service alone.`;
}
