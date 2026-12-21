/**
 * The system unit that supervises THIS user's daemon on Linux, when one does.
 * A provisioned host runs `codecast-daemon.service` (User=ubuntu); a shared box
 * may add a template (`codecast-daemon-user@.service`, User=%i) so each person
 * gets `codecast-daemon-user@<name>`. Starting, stopping and autostart go
 * through that unit: a daemon started beside it makes the unit's own copy exit
 * "already running" and the unit crash-loops, and another user's unit is never
 * ours to stop.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "./proc.js";
import { ownDaemonPids, snapshotProcessTable } from "./processTable.js";
import { DAEMON_STOP_SIGKILL_MS } from "./shutdownBudget.js";

export function daemonUnitFor(units: { name: string; content: string }[], user: string): string | null {
  let template: string | null = null;
  for (const { name, content } of units) {
    if (!name.endsWith(".service")) continue;
    const lines = content.split("\n").map((l) => l.trim());
    if (!lines.some((l) => l.startsWith("ExecStart=") && /\s_daemon(\s|$)/.test(l))) continue;
    const owner = lines.find((l) => l.startsWith("User="))?.slice("User=".length).trim();
    if (owner === user) return name;
    if ((owner === "%i" || owner === "%I") && name.endsWith("@.service") && user !== "root") template ??= `${name.slice(0, -"@.service".length)}@${user}.service`;
  }
  return template;
}

export function findSystemDaemonUnit(user = os.userInfo().username, dir = "/etc/systemd/system"): string | null {
  if (process.platform !== "linux") return null;
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return null; }
  const units = names.filter((n) => n.endsWith(".service")).flatMap((name) => {
    try { return [{ name, content: fs.readFileSync(path.join(dir, name), "utf-8") }]; } catch { return []; }
  });
  return daemonUnitFor(units, user);
}

/**
 * The user-level codecast.service that `cast setup` and autostart write.
 * KillMode=process: the tmux server the daemon starts lives in the unit's
 * cgroup, and systemd's default would kill it, with every session in it,
 * whenever the daemon stops.
 */
export function userDaemonUnit(execStart: string, home: string): string {
  return `[Unit]
Description=Codecast Sync Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${execStart}
Restart=always
RestartSec=10
KillMode=process
Environment=HOME=${home}

[Install]
WantedBy=default.target
`;
}

/** The drop-in that gives the user unit what `cast start` was run with, or null when there is nothing to give. */
export function daemonEnvDropIn(env: Record<string, string>): string | null {
  const lines = Object.entries(env).filter(([name]) => /^[A-Z_][A-Z0-9_]*$/.test(name)).map(([name, value]) => `Environment="${name}=${value.replace(/["\\\n]/g, "")}"\n`);
  return lines.length > 0 ? `[Service]\n${lines.join("")}` : null;
}

/**
 * Keep the user unit's environment drop-in (`codecast.service.d/environment.conf`) equal to `env`: written when there
 * is something to carry, removed when there is not, so unsetting the variable and running `cast start` again undoes it.
 * Takes effect at the unit's next start. Only an installed user unit gets one, and a failure leaves things as they were.
 */
export function syncUserDaemonEnv(home: string | undefined, env: Record<string, string>, run: UserSystemctl = userSystemctl): boolean {
  if (process.platform !== "linux" || !home) return false;
  try {
    const unit = path.join(home, ".config", "systemd", "user", "codecast.service");
    if (!fs.existsSync(unit)) return false;
    const dropIn = path.join(`${unit}.d`, "environment.conf");
    const wanted = daemonEnvDropIn(env);
    const current = fs.existsSync(dropIn) ? fs.readFileSync(dropIn, "utf8") : null;
    if (wanted === current) return false;
    if (wanted === null) fs.rmSync(dropIn, { force: true });
    else {
      fs.mkdirSync(path.dirname(dropIn), { recursive: true });
      fs.writeFileSync(dropIn, wanted, { mode: 0o644 });
    }
    run(["daemon-reload"]);
    return true;
  } catch {
    return false;
  }
}

/** A user-level codecast.service from before a system unit took over would start a second daemon beside it. */
export function retireUserDaemonService(): void {
  const servicePath = path.join(process.env.HOME || "", ".config", "systemd", "user", "codecast.service");
  try {
    if (!fs.readFileSync(servicePath, "utf-8").includes("ExecStart=")) return;
    spawnSync("systemctl", ["--user", "disable", "codecast.service"], { stdio: "ignore", timeout: 15_000 });
    fs.unlinkSync(servicePath);
  } catch {}
}

/** `name@instance.service`: one person's copy of a shared box's template unit. */
export function isTemplateInstance(unit: string): boolean {
  return /@[^@/]+\.service$/.test(unit);
}

/** CODECAST_NO_AUTOSTART=1: something else (a system unit, a container entrypoint) runs the daemon. */
export function autostartDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODECAST_NO_AUTOSTART === "1" || env.CODECAST_NO_AUTOSTART === "true";
}

type UserSystemctl = (args: string[]) => { status: number | null; stdout?: { toString(): string } };

const userSystemctl: UserSystemctl = (args) => spawnSync("systemctl", ["--user", ...args], { encoding: "utf-8", timeout: 60_000 });

/** Give older installs the same stop behavior without replacing their service file. */
export function ensureKeepSessionsDropIn(home = process.env.HOME, run: UserSystemctl = userSystemctl): void {
  if (process.platform !== "linux" || !home) return;
  try {
    const unit = path.join(home, ".config", "systemd", "user", "codecast.service");
    const content = fs.readFileSync(unit, "utf8");
    if (run(["show", "codecast.service", "-p", "KillMode", "--value"]).stdout?.toString().trim() === "process") return;
    let inService = false;
    let killMode: string | undefined;
    for (const raw of content.split("\n")) {
      const line = raw.trim();
      if (line.startsWith("[")) inService = line === "[Service]";
      const setting = inService && /^KillMode\s*=\s*(.*)$/.exec(line);
      if (setting) killMode = setting[1];
    }
    const dir = `${unit}.d`;
    const dropIn = path.join(dir, "keep-sessions.conf");
    const desired = "[Service]\nKillMode=process\n";
    if (killMode !== "process" && !(fs.existsSync(dropIn) && fs.readFileSync(dropIn, "utf8") === desired)) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(dropIn, desired);
    }
    run(["daemon-reload"]);
  } catch {} // Best effort, including when there is no user unit.
}

/** This user's codecast.service supervises the daemon: installed under this
 *  HOME, and enabled or running. A daemon stopped or spawned beside it makes
 *  the unit revive its own copy, which then exits "already running" forever. */
export function userUnitInCharge(home = process.env.HOME, run: UserSystemctl = userSystemctl): boolean {
  if (process.platform !== "linux" || !home || !fs.existsSync(path.join(home, ".config", "systemd", "user", "codecast.service"))) return false;
  if (run(["is-enabled", "--quiet", "codecast.service"]).status === 0) return true;
  return ["active", "activating"].includes(run(["is-active", "codecast.service"]).stdout?.toString().trim() ?? "");
}

/** Run `action` on the user unit when it is in charge; false leaves the daemon to the caller. */
export function userUnit(
  action: "start" | "stop" | "restart",
  home = process.env.HOME,
  run: UserSystemctl = userSystemctl,
  { noBlock = false } = {},
): boolean {
  return userUnitInCharge(home, run) && run([...(noBlock ? ["--no-block"] : []), action, "codecast.service"]).status === 0;
}

type UserUnitDeps = { home?: string; run?: UserSystemctl; systemUnit?: () => string | null };

/** A system unit comes first: the user unit is never restarted beside it. */
export function userUnitRestarts({ home, run, systemUnit = findSystemDaemonUnit }: UserUnitDeps = {}): boolean {
  return !systemUnit() && userUnitInCharge(home, run);
}

type RestartOptions = UserUnitDeps & {
  noBlock?: boolean;
  daemonPids?: () => number[];
  mainPid?: () => number | null;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
};

/**
 * Restart through this user's codecast.service when it is in charge. One
 * `restart` job, so the start still happens when the caller sits in an older
 * unit's cgroup and dies at the stop. A daemon running beside the unit goes
 * first, or the unit's new copy exits "already running".
 */
export function restartUserDaemonUnit(
  waitForExit: (pid: number, timeoutMs: number) => boolean,
  options: RestartOptions = {},
): boolean {
  if (!userUnitRestarts(options)) return false;
  const {
    home, run, noBlock,
    daemonPids = () => ownDaemonPids(snapshotProcessTable({ timeout: 5_000 })),
    mainPid = userUnitMainPid,
    kill = process.kill.bind(process),
  } = options;
  ensureKeepSessionsDropIn(home, run);
  try {
    for (const pid of daemonPids()) {
      if (pid === mainPid()) continue;
      try { kill(pid, "SIGTERM"); } catch { continue; }
      if (!waitForExit(pid, DAEMON_STOP_SIGKILL_MS) && pid !== mainPid()) {
        try { kill(pid, "SIGKILL"); } catch {}
      }
    }
  } catch {}
  return userUnit("restart", home, run, { noBlock });
}

/** The main process of this user's codecast.service, when it is running. */
export function userUnitMainPid(): number | null {
  const res = spawnSync("systemctl", ["--user", "show", "-p", "MainPID", "--value", "codecast.service"], { encoding: "utf-8", timeout: 5_000 });
  return Number(res.stdout?.toString().trim()) || null;
}

/** A systemd unit runs this daemon and restarts it itself, so a restart is an
 *  exit, never a spawned replacement. INVOCATION_ID is set for every service
 *  process and inherited by its children, so the user unit also has to name
 *  this process as its main one. */
export function supervisedBySystemdUnit(
  env: NodeJS.ProcessEnv = process.env,
  unit: () => string | null = findSystemDaemonUnit,
  userMainPid: () => number | null = userUnitMainPid,
): boolean {
  return !!env.INVOCATION_ID && (unit() !== null || userMainPid() === process.pid);
}

/**
 * A shared box's per-user unit runs while this file exists
 * (`ConditionPathExists=` on the service, `PathExists=` on its path unit):
 * the person starts and stops their own daemon by creating and removing a
 * file they own, with no sudo. A unit written before the flag existed ignores
 * it, so the flag is used only when the installed unit names it.
 */
export const DAEMON_WANTED_FILE = "daemon.wanted";

export function daemonWantedPath(home = os.homedir()): string {
  return path.join(home, ".codecast", DAEMON_WANTED_FILE);
}

/** Does the installed unit that runs `unit` start and stop on the wanted file? */
export function unitUsesWantedFlag(unit: string, dir = "/etc/systemd/system"): boolean {
  const file = isTemplateInstance(unit) ? unit.replace(/@[^@/]+\.service$/, "@.service") : unit;
  try { return fs.readFileSync(path.join(dir, file), "utf-8").includes(DAEMON_WANTED_FILE); } catch { return false; }
}

/**
 * The one systemctl call that restarts a sudo-managed unit (null for a wanted-file unit, which has no sudo verb).
 * systemd runs the stop and the start itself, so the start still happens when the caller lives in the unit's own
 * cgroup and dies with the stop: a separate stop then start from the daemon's own auto-update killed the caller at
 * the stop and left every CI pool host's daemon down (2026-12-13). `--no-block` returns before the stop reaches us.
 */
export function systemdRestartArgs(unit: string, usesWantedFlag: boolean): string[] | null {
  return usesWantedFlag ? null : ["-n", "systemctl", "--no-block", "restart", unit];
}

/** Create or remove the wanted file. Its path unit notices within a second. */
export function setDaemonWanted(wanted: boolean, home = os.homedir()): void {
  const p = daemonWantedPath(home);
  if (wanted) {
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p, "", { mode: 0o600 });
  } else {
    fs.rmSync(p, { force: true });
  }
}
