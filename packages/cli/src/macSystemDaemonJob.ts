/**
 * The system job that runs THIS user's daemon on a Mac host, when one does.
 * Host setup (hosts/provisionMac.ts) installs
 * /Library/LaunchDaemons/sh.codecast.remote.<user>.plist (UserName=<user>,
 * KeepAlive) and moves the login-session agent aside. It is the Mac twin of
 * findSystemDaemonUnit, and the same rule holds: the job starts and restarts
 * the daemon, and nothing runs one beside it. A daemon beside the job holds
 * the pid file, so the job's own copy exits "already running" and launchd
 * starts it again every ThrottleInterval: 352 times in the 62 minutes after the
 * eval host's Dec 10, 2026 reboot, and 487,522 such lines in its log, because
 * autostart (`cast start`, `cast restart`, setup) had put the agent back and
 * both jobs load at boot.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "./proc.js";

const plistString = (xml: string, key: string): string | null =>
  xml.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`))?.[1] ?? null;

/**
 * The label of the job among `plists` that keeps `user`'s daemon alive: it
 * runs as that user, its ProgramArguments run `_daemon`, and KeepAlive is
 * plainly true, since only that brings the daemon back after any exit.
 */
export function macDaemonJobFor(plists: { name: string; content: string }[], user: string): string | null {
  for (const { name, content } of plists) {
    if (!name.endsWith(".plist") || plistString(content, "UserName") !== user) continue;
    if (!/<key>KeepAlive<\/key>\s*<true\s*\/>/.test(content)) continue;
    const args = content.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] ?? "";
    if (![...args.matchAll(/<string>([^<]*)<\/string>/g)].some((m) => /(^|\s)_daemon(\s|$)/.test(m[1]!))) continue;
    return plistString(content, "Label") ?? name.slice(0, -".plist".length);
  }
  return null;
}

/** `launchctl print` reads a system job without root. */
function systemJobLoaded(label: string): boolean {
  return spawnSync("/bin/launchctl", ["print", `system/${label}`], { stdio: "ignore", timeout: 5_000 }).status === 0;
}

/**
 * This user's daemon job in /Library/LaunchDaemons, when launchd has it
 * loaded. Never throws, and touches nothing off a Mac: the daemon asks before
 * it takes its lock.
 */
export function findMacSystemDaemonJob(
  user?: string,
  dir = "/Library/LaunchDaemons",
  loaded: (label: string) => boolean = systemJobLoaded,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "darwin") return null;
  try {
    const plists = fs.readdirSync(dir).filter((n) => n.endsWith(".plist")).flatMap((name) => {
      try {
        const content = fs.readFileSync(path.join(dir, name), "utf-8");
        return content.includes("_daemon") ? [{ name, content }] : [];
      } catch { return []; }
    });
    const label = macDaemonJobFor(plists, user ?? os.userInfo().username);
    return label && loaded(label) ? label : null;
  } catch {
    return null;
  }
}

/**
 * Start this user's system job with the host user's passwordless sudo, which
 * host setup and `cast hosts update` rely on too. A kickstart without -k
 * leaves a running daemon alone. Null when no system job runs the daemon.
 */
export function startMacSystemDaemonJob(
  job: string | null = findMacSystemDaemonJob(),
  run: (argv: string[]) => boolean = (argv) => spawnSync(argv[0]!, argv.slice(1), { stdio: "ignore", timeout: 60_000 }).status === 0,
): { job: string; started: boolean } | null {
  if (!job) return null;
  try {
    return { job, started: run(["sudo", "-n", "/bin/launchctl", "kickstart", `system/${job}`]) };
  } catch {
    return { job, started: false };
  }
}

/** The login-session jobs a system job replaces: the daemon agent autostart installs, and the watchdog that bootstraps it again. */
export const LOGIN_DAEMON_AGENTS = ["sh.codecast.watchdog", "sh.codecast.daemon"] as const;

/**
 * Delete this user's login-session daemon jobs and take them out of launchd,
 * so neither the next login nor the watchdog loads one again. The bootouts run
 * a second later from a detached shell, the daemon agent last, because booting
 * it out ends its daemon, which can be the caller. Never throws: it runs
 * before the daemon takes its lock. Returns the labels it retired.
 */
export function retireLoginDaemonAgents(opts: {
  home?: string;
  uid?: number;
  platform?: NodeJS.Platform;
  loaded?: (label: string) => boolean;
  run?: (script: string) => void;
} = {}): string[] {
  const uid = opts.uid ?? process.getuid?.();
  if ((opts.platform ?? process.platform) !== "darwin" || uid === undefined) return [];
  const home = opts.home ?? os.homedir();
  const loaded = opts.loaded ?? ((label: string) => spawnSync("/bin/launchctl", ["print", `gui/${uid}/${label}`], { stdio: "ignore", timeout: 5_000 }).status === 0);
  const run = opts.run ?? ((script: string) => spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" }).unref());
  const retired: string[] = [];
  for (const label of LOGIN_DAEMON_AGENTS) {
    const plist = path.join(home, "Library", "LaunchAgents", `${label}.plist`);
    const hadPlist = fs.existsSync(plist);
    try { if (hadPlist) fs.rmSync(plist, { force: true }); } catch {}
    let isLoaded = false;
    try { isLoaded = !hadPlist && loaded(label); } catch {}
    if (hadPlist || isLoaded) retired.push(label);
  }
  try { if (retired.length) run(`sleep 1; ${retired.map((label) => `/bin/launchctl bootout gui/${uid}/${label}`).join("; ")}`); } catch {}
  return retired;
}

/**
 * What autostart (`cast setup`, `cast start`, sign-in) does on a Mac host:
 * retire the login-session jobs beside the system job, and name the job so the
 * caller installs nothing. Null on any other machine.
 */
export function deferToMacSystemDaemonJob(job = findMacSystemDaemonJob(), retire: () => unknown = retireLoginDaemonAgents): string | null {
  if (job) retire();
  return job;
}
