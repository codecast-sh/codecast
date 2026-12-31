/**
 * Start, stop, restart and autostart of a supervised daemon on Linux: the system unit when one runs this user's daemon
 * (systemdUnits.ts finds it), else the user-level codecast.service.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { osUserName } from "./agentEnv.js";
import { execFileAsync, lastErrorLine, spawnSync } from "./proc.js";
import { ownDaemonPids, snapshotProcessTable } from "./processTable.js";
import { DAEMON_STOP_SIGKILL_MS } from "./shutdownBudget.js";
import { ownsDaemonService } from "./daemonService.js";
import { SHARED_HOST_MARKER } from "./remote/sharedHostGuard.js";
import { findSystemDaemonUnit, isTemplateInstance, readUnitFile } from "./systemdUnits.js";

/**
 * What every daemon unit codecast writes says about the processes beside the daemon, and what the keep-sessions.conf
 * drop-in brings an older unit up to. The tmux server the daemon starts lives in the unit's cgroup with every session in it.
 * KillMode=process: systemd's default would kill them all whenever the daemon stops.
 * OOMPolicy=continue: systemd's default stops the whole service when the kernel ends any one process in it for lack of
 * memory. The daemon itself ended that way still comes back through Restart=always.
 * StartLimitIntervalSec=0: while an update has the daemon away, every cast command starts the unit, and systemd's default
 * fails it at the sixth start in ten seconds, after which Restart=always no longer brings it back (ct-122919).
 */
const KEEP_SESSIONS = { KillMode: "process", OOMPolicy: "continue" };
export const KEEP_SESSIONS_SETTINGS = Object.entries(KEEP_SESSIONS).map(([key, value]) => `${key}=${value}`).join("\n");
/** Belongs in [Unit]: systemd ignores it in [Service]. */
export const NO_START_LIMIT = "StartLimitIntervalSec=0";
export const KEEP_SESSIONS_CONF = `[Unit]\n${NO_START_LIMIT}\n[Service]\n${KEEP_SESSIONS_SETTINGS}\n`;
/** The same settings as `systemctl show` names and prints them. */
const KEEP_SESSIONS_SHOWN: Record<string, string> = { ...KEEP_SESSIONS, StartLimitIntervalUSec: "0" };
export const KEEP_SESSIONS_FILE = "keep-sessions.conf";

/** The user-level codecast.service that `cast setup` and autostart write. */
export function userDaemonUnit(execStart: string, home: string): string {
  return `[Unit]
Description=Codecast Sync Daemon
After=network-online.target
Wants=network-online.target
${NO_START_LIMIT}

[Service]
Type=simple
ExecStart=${execStart}
Restart=always
RestartSec=10
${KEEP_SESSIONS_SETTINGS}
Environment=HOME=${home}

[Install]
WantedBy=default.target
`;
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

/** CODECAST_NO_AUTOSTART=1: something else (a system unit, a container entrypoint) runs the daemon. */
export function autostartDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODECAST_NO_AUTOSTART === "1" || env.CODECAST_NO_AUTOSTART === "true";
}

type UserSystemctl = (args: string[]) => { status: number | null; stdout?: { toString(): string } };

/** The account's own service manager, whatever $HOME says, so only a command on that account's state asks it anything. */
const userSystemctl: UserSystemctl = (args) => !ownsDaemonService() ? { status: 1 } : spawnSync("systemctl", ["--user", ...args], { encoding: "utf-8", timeout: 60_000 });

const readText = (file: string): string => {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
};

/** Do the unit file and our drop-in, read in systemd's order, leave a setting out? Other people's drop-ins do not count: they may go. */
function lacksKeepSessions(unitText: string, dropIn: string): boolean {
  const set: Record<string, string> = {};
  let section = "";
  for (const raw of `${unitText}\n${readText(dropIn)}`.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) section = line;
    const setting = /^(\w+)\s*=\s*(.*)$/.exec(line);
    if (setting) set[`${section}${setting[1]}`] = setting[2]!;
  }
  const [limit, off] = NO_START_LIMIT.split("=");
  return set[`[Unit]${limit}`] !== off || Object.entries(KEEP_SESSIONS).some(([key, value]) => set[`[Service]${key}`] !== value);
}

const SHOWN = ["Id", "MainPID", "NeedDaemonReload", ...Object.keys(KEEP_SESSIONS_SHOWN)].flatMap((key) => ["-p", key]);

/** `systemctl show`: one block of Key=value lines per unit. */
const shownUnits = (out: string): Record<string, string>[] => out.trim().split(/\n\s*\n/).map((block) =>
  Object.fromEntries(block.split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()])));

/**
 * Would a daemon-reload put a setting in force? Only while systemd has not read the files as they are: a drop-in of
 * somebody's that overrides ours, or a systemd before 243, which shows no OOMPolicy, would otherwise cost one at every start.
 */
const reloadHelps = (unit: Record<string, string>): boolean =>
  unit.NeedDaemonReload === "yes" && Object.entries(KEEP_SESSIONS_SHOWN).some(([key, value]) => unit[key] !== undefined && unit[key] !== value);

/** Bring an older user unit up to KEEP_SESSIONS without replacing its file. */
export function ensureKeepSessionsDropIn(home = process.env.HOME, run: UserSystemctl = userSystemctl): void {
  if (process.platform !== "linux" || !home || (run === userSystemctl && !ownsDaemonService())) return;
  try {
    const unit = path.join(home, ".config", "systemd", "user", "codecast.service");
    const dropIn = path.join(`${unit}.d`, KEEP_SESSIONS_FILE);
    const write = lacksKeepSessions(fs.readFileSync(unit, "utf8"), dropIn);
    if (write) {
      fs.mkdirSync(path.dirname(dropIn), { recursive: true });
      fs.writeFileSync(dropIn, KEEP_SESSIONS_CONF);
    }
    if (write || shownUnits(run(["show", "codecast.service", ...SHOWN]).stdout?.toString() ?? "").some(reloadHelps)) run(["daemon-reload"]);
  } catch {} // Best effort, including when there is no user unit.
}

/** Root's half: each drop-in replaced whole, then one reload. Never a restart. */
const WRITE_DROP_INS = `set -e; umask 022; conf=$1; shift
for f; do mkdir -p "\${f%/*}"; printf %s "$conf" > "$f.new"; mv -f "$f.new" "$f"; done
exec systemctl daemon-reload`;
const SYSTEMCTL_SECONDS = "60";

type SystemKeepSessionsDeps = {
  dir?: string;
  unit?: string | null;
  user?: string;
  marker?: string;
  pid?: number;
  owns?: () => boolean;
  run?: (file: string, args: string[]) => Promise<string>;
};

/**
 * The same for the system unit that runs this very daemon, through sudo. The daemon calls it at start and never waits for it.
 * On a shared box only the admin the marker names has sudo, so the admin's daemon also keeps the drop-in of the template
 * that runs everyone else's, and theirs only say that it is missing. `timeout` bounds systemctl from inside sudo, where
 * this user could not signal it.
 */
export async function ensureSystemKeepSessions(log: (line: string) => void, deps: SystemKeepSessionsDeps = {}): Promise<void> {
  const {
    dir = "/etc/systemd/system", user = osUserName(), unit = findSystemDaemonUnit(user, dir), marker = SHARED_HOST_MARKER,
    pid = process.pid, owns = ownsDaemonService,
    run = async (file, args) => (await execFileAsync(file, args, { encoding: "utf-8" })).stdout,
  } = deps;
  try {
    if (!unit || !owns()) return;
    const templates = fs.readdirSync(dir).filter((name) => name.endsWith("@.service") && unitUsesWantedFlag(name, dir));
    const template = templates.find((name) => isTemplateInstance(unit) && unit.startsWith(name.slice(0, -".service".length)));
    const admin = readText(marker).split("\n").includes(`admin=${user}`);
    const dropIn = (name: string) => path.join(dir, `${name}.d`, KEEP_SESSIONS_FILE);
    const missing = [...new Set([template ?? unit, ...(admin ? templates : [])])]
      .filter((name) => lacksKeepSessions(readUnitFile(name, dir) ?? "", dropIn(name))).map(dropIn);
    if (template && !admin) {
      if (missing.length) log(`[SYSTEMD] ${missing[0]} is not up to date; the daemon of this machine's admin writes it`);
      return;
    }
    const instances = admin ? templates.map((name) => name.replace("@.", "@*.")) : [];
    const shown = shownUnits(await run("timeout", [SYSTEMCTL_SECONDS, "systemctl", "show", unit, ...instances, ...SHOWN]));
    if (!shown.some((s) => s.Id === unit && Number(s.MainPID) === pid)) return;
    if (!missing.length && !shown.some(reloadHelps)) return;
    await run("sudo", ["-n", "timeout", SYSTEMCTL_SECONDS, "sh", "-c", WRITE_DROP_INS, "sh", KEEP_SESSIONS_CONF, ...missing]);
    log(`[SYSTEMD] ${missing.length ? `wrote ${missing.join(", ")} and reloaded systemd` : `reloaded systemd, which had old settings for ${unit}`}`);
  } catch (err) {
    const { code, stderr, message } = err as { code?: unknown; stderr?: string; message?: string };
    const why = code === 124 ? `systemctl took over ${SYSTEMCTL_SECONDS} seconds` : lastErrorLine(stderr) || lastErrorLine(message);
    log(`[SYSTEMD] could not bring ${unit} up to ${KEEP_SESSIONS_FILE}: ${why}`);
  }
}

/** At daemon start: whichever unit runs it, the system one first. */
export function keepSessionsAtDaemonStart(log: (line: string) => void): void {
  if (process.platform !== "linux") return;
  if (findSystemDaemonUnit()) void ensureSystemKeepSessions(log);
  else ensureKeepSessionsDropIn();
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
 * The system unit that should run this daemon but runs another process or none. supervisedBySystemdUnit cannot tell:
 * every shell in a session the unit's daemon started inherits INVOCATION_ID. Null as well when systemd does not answer.
 * The parent counts as the unit's process, for a unit whose ExecStart wraps the daemon in a shell.
 */
export function unitBesideDaemon(
  unit: () => string | null = findSystemDaemonUnit,
  mainPid: (unit: string) => string = (name) => spawnSync("systemctl", ["show", "-p", "MainPID", "--value", name], { encoding: "utf-8", timeout: 5_000 }).stdout ?? "",
  own: number[] = [process.pid, process.ppid],
): string | null {
  const name = unit();
  const main = name ? mainPid(name).trim() : "";
  return /^\d+$/.test(main) && !own.includes(Number(main)) ? name : null;
}

/** Once the daemon beside `unit` has left: start the unit, or `daemon` again when this user may not. One of the two, never both. */
export function unitTakesOver(unit: string, daemon: string[]): string[] {
  return ["sh", "-c", 'sleep 1; sudo -n systemctl reset-failed "$0" 2>/dev/null; sudo -n systemctl start "$0" || exec "$@"', unit, ...daemon];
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
  return readUnitFile(unit, dir)?.includes(DAEMON_WANTED_FILE) ?? false;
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
