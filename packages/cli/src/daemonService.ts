/**
 * Whose daemon service is it? A supervised daemon (a system unit, this user's codecast.service, the LaunchAgent) runs on
 * one state folder, normally ~/.codecast in the account's own home. The service is found by the account, so a command on
 * another folder (a test's temporary HOME, a second identity's CODECAST_DIR) finds it too, sees no daemon in its own
 * folder and used to start the machine's: one test did that about 3,240 times a day, and a daemon stopped on purpose came
 * back. Such a command never starts, stops, restarts or installs the service.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { accountHome } from "./agentEnv.js";
import { defaultConfigDir } from "./config/configDir.js";
import { fillSpecifiers, findSystemDaemonUnit, readSystemDaemonUnit } from "./systemdUnits.js";

/** A folder that is not there yet is named through its parent, so a linked home still compares equal. */
const real = (p: string): string => {
  try { return fs.realpathSync(p); } catch { /* not there */ }
  try { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)); } catch { return path.resolve(p); }
};

/**
 * The state folder a system unit names for its daemon, or null when it leaves that to the account's home. A file named by
 * EnvironmentFile= is not read: the only one our provisioning writes (a shared host's claude.env) holds the Claude token.
 */
export function unitStateDir(content: string): string | null {
  const set = (name: string) => new RegExp(`^\\s*Environment=(?:.*\\s)?"?${name}=([^"\\s]+)`, "m").exec(content)?.[1];
  const home = set("HOME");
  return set("CODECAST_DIR") ?? (home ? path.join(home, ".codecast") : null);
}

/** The state folder a LaunchAgent written with a CODECAST_DIR runs on: it logs there. */
export const plistStateDir = (content: string): string | null => /<string>([^<]+)\/launchd\.out\.log<\/string>/.exec(content)?.[1] ?? null;

type ServiceFiles = { home?: string | null; systemUnit?: string | null };

/** The state folder this account's daemon service runs on. */
export function serviceStateDir({ home = accountHome(), systemUnit = readSystemDaemonUnit() }: ServiceFiles = {}): string {
  const own = path.join(home ?? process.env.HOME ?? "", ".codecast");
  const unit = systemUnit ?? readUserUnit(home ?? undefined);
  if (unit !== null) return unitStateDir(unit) ?? own;
  const agent = readLaunchAgent(home);
  return (agent !== null && plistStateDir(agent)) || own;
}

/** Does this command use the state folder the account's daemon service runs on? */
export function ownsDaemonService(files?: ServiceFiles): boolean {
  return real(defaultConfigDir()) === real(serviceStateDir(files));
}

/** This user's own codecast.service. Only Linux runs it: on a Mac the file can only be one synced from another machine. */
function readUserUnit(home = process.env.HOME || os.homedir()): string | null {
  if (process.platform !== "linux") return null;
  const file = path.join(home, ".config", "systemd", "user", "codecast.service");
  try { return fillSpecifiers(fs.readFileSync(file, "utf-8"), { home: accountHome() ?? os.homedir() }); } catch { return null; }
}

/** The account's own LaunchAgent. */
function readLaunchAgent(home: string | null): string | null {
  if (!home) return null;
  try { return fs.readFileSync(path.join(home, "Library", "LaunchAgents", "sh.codecast.daemon.plist"), "utf-8"); } catch { return null; }
}

/** The systemd unit that runs this account's daemon: the system one, else this user's own. Null with neither. */
export function readServiceUnit(): string | null {
  return readSystemDaemonUnit() ?? readUserUnit();
}

/** What a unit's ExecStart runs, without systemd's prefix characters. */
export const unitCommand = (unit: string): string => (/^\s*ExecStart=(.*)$/m.exec(unit)?.[1] ?? "").replace(/^[-@:+!|]+/, "");

/**
 * Does the unit start this installation? Its ExecStart names the executable, often through a link (/usr/local/bin/cast),
 * and for a source install the interpreter and a script beside ours.
 */
export function unitRunsCommand(unit: string, executable: string, args: string[]): boolean {
  const words = unitCommand(unit).split(/[\s"';]+/).filter((w) => w.startsWith("/")).map(real);
  if (!words.includes(real(executable))) return false;
  const script = args.find((a) => path.isAbsolute(a));
  return !script || words.some((w) => w !== real(executable) && path.dirname(w) === path.dirname(real(script)));
}

/**
 * Why this command leaves the machine's daemon service alone, or null when the service is its own or there is none. A
 * service counts in the account's own `home` as well as under this command's $HOME: under a temporary one the account's
 * is the only one there is, and `cast stop` used to end its daemon.
 */
export function foreignDaemonService(launchAgent: string | null, home = accountHome()): string | null {
  const agent = launchAgent !== null || (process.platform === "darwin" && readLaunchAgent(home) !== null);
  if (!agent && readUserUnit() === null && (!home || readUserUnit(home) === null) && !findSystemDaemonUnit()) return null;
  return ownsDaemonService({ home }) ? null
    : `The daemon service on this machine runs on ${serviceStateDir({ home })}, and this command uses ${defaultConfigDir()} (HOME or CODECAST_DIR points there), so it leaves the service alone.`;
}

/** Put a line in the daemon's log unless the recent log already has it: every command of the other cast would write it again. */
export function logOnce(file: string, line: string): void {
  try {
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    const tail = Buffer.alloc(Math.min(size, 256 * 1024));
    if (tail.length) {
      const fd = fs.openSync(file, "r");
      try { fs.readSync(fd, tail, 0, tail.length, size - tail.length); } finally { fs.closeSync(fd); }
    }
    if (!tail.includes(line)) fs.appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`, { mode: 0o600 });
  } catch { /* a log line never fails a command */ }
}
