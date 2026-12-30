import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { passwdHome } from "./agentEnv.js";
import { daemonUnitScript } from "./browser/provisionLinux.js";
import { userDaemonUnits } from "./browser/sharedHost.js";
import { foreignDaemonService, logOnce, ownsDaemonService, plistStateDir, readServiceUnit, unitRunsCommand, unitStateDir } from "./daemonService.js";
import { buildDaemonPlistXml } from "./supervision.js";
import { fillSpecifiers, readSystemDaemonUnit } from "./systemdUnits.js";
import { loadScaledMs } from "./test-helpers/machineLoad.js";

const onLinux = test.skipIf(process.platform !== "linux");
const roots: string[] = [];
const scratch = () => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "daemon-service-"))); roots.push(dir); return dir; };
const saved = { HOME: process.env.HOME, CODECAST_DIR: process.env.CODECAST_DIR };
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const as = (HOME: string, CODECAST_DIR?: string) => { process.env.HOME = HOME; CODECAST_DIR ? process.env.CODECAST_DIR = CODECAST_DIR : delete process.env.CODECAST_DIR; };

test("the account's home comes from its password entry, on Linux and as macOS id -P prints it", () => {
  expect(passwdHome("root:x:0:0:root:/root:/bin/sh\nada:x:1000:1000:Ada,,,:/home/ada:/bin/bash\n", 1000)).toBe("/home/ada");
  expect(passwdHome("ada:********:501:20::0:0:Ada L:/Users/ada:/bin/zsh\n", 501)).toBe("/Users/ada");
  expect(passwdHome("root:x:0:0:root:/root:/bin/sh\n", 1000)).toBeNull();
});

test("only a command on the service's own state folder owns the service", () => {
  const [home, other] = [scratch(), scratch()];
  const service = { home, systemUnit: "[Service]\nUser=ada\n" };
  as(home);
  expect(ownsDaemonService(service)).toBe(true);
  as(home, `${home}/.codecast/`);
  expect(ownsDaemonService(service)).toBe(true);
  as(home, path.join(other, "state"));
  expect(ownsDaemonService(service)).toBe(false);
  as(other);
  expect(ownsDaemonService(service)).toBe(false);
  // The same folder reached through a link, before and after it exists.
  const link = path.join(other, "home");
  fs.symlinkSync(home, link);
  as(link);
  expect(ownsDaemonService(service)).toBe(true);
  fs.mkdirSync(path.join(home, ".codecast"));
  expect(ownsDaemonService(service)).toBe(true);
});

test("a service that names its state folder is owned from there", () => {
  const [home, state] = [scratch(), scratch()];
  expect(unitStateDir("[Service]\nEnvironment=HOME=/home/ada\n")).toBe("/home/ada/.codecast");
  expect(unitStateDir('[Service]\nEnvironment="A=1" "CODECAST_DIR=/srv/cast"\nEnvironment=HOME=/home/ada\n')).toBe("/srv/cast");
  expect(unitStateDir("[Service]\nUser=ada\n")).toBeNull();
  const plist = buildDaemonPlistXml({ scriptPath: `${state}/daemon-launcher.sh`, configDir: state });
  expect(plistStateDir(plist)).toBe(state);
  fs.mkdirSync(path.join(home, "Library", "LaunchAgents"), { recursive: true });
  fs.writeFileSync(path.join(home, "Library", "LaunchAgents", "sh.codecast.daemon.plist"), plist);
  as(home, state);
  expect(ownsDaemonService({ home, systemUnit: null })).toBe(true);
  as(home);
  expect(ownsDaemonService({ home, systemUnit: null })).toBe(false);
});

/** The user-level codecast.service in a home. */
function userUnit(home: string, content: string): string {
  const file = path.join(home, ".config", "systemd", "user", "codecast.service");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

onLinux("a user unit that names its state folder is owned from there", () => {
  const [home, state] = [scratch(), scratch()];
  userUnit(home, `[Service]\nEnvironment=HOME=${home}\nEnvironment=CODECAST_DIR=${state}\n`);
  as(home, state);
  expect(ownsDaemonService({ home, systemUnit: null })).toBe(true);
  as(home);
  expect(ownsDaemonService({ home, systemUnit: null })).toBe(false);
});

test("a Mac takes no notice of a user unit synced from a Linux machine", () => {
  const home = scratch();
  userUnit(home, "[Service]\nExecStart=/usr/local/bin/cast _daemon\nEnvironment=CODECAST_DIR=/srv/cast\n");
  as(home);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  try {
    expect(readServiceUnit()).toBeNull();
    expect(ownsDaemonService({ home, systemUnit: null })).toBe(true);
    expect(foreignDaemonService(null, home)).toBeNull();
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test("a unit runs this installation when it starts this executable, through a link too, and for a source install a script beside ours", () => {
  const dir = scratch();
  const [installed, downloaded, link] = ["bin/cast", "tmp/cast", "usr/cast"].map((p) => path.join(dir, p));
  for (const file of [installed, downloaded, link]) fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const file of [installed, downloaded]) fs.writeFileSync(file, "");
  fs.symlinkSync(installed, link);
  const binary = ["--", "_daemon"];
  for (const line of [`${link} _daemon`, `${installed} -- _daemon`, `-${installed} _daemon`, `/bin/sh -c 'exec ${link} _daemon'`]) {
    expect(unitRunsCommand(`[Service]\nExecStart=${line}\n`, installed, binary), line).toBe(true);
    expect(unitRunsCommand(`[Service]\nExecStart=${line}\n`, downloaded, binary), line).toBe(false);
  }
  expect(unitRunsCommand("[Service]\nUser=ada\n", installed, binary)).toBe(false);
  const source = `[Service]\nExecStart=${installed} ${dir}/repo/src/main.ts _daemon\n`;
  expect(unitRunsCommand(source, installed, [`${dir}/repo/src/daemon.ts`, "_daemon"])).toBe(true);
  expect(unitRunsCommand(source, installed, [`${dir}/worktree/src/daemon.ts`, "_daemon"])).toBe(false);
});

/** The unit file daemonUnitScript puts on a host. */
const provisioned = (shared: boolean) => /<<'UNIT'\n([\s\S]*?)\nUNIT\n/.exec(daemonUnitScript({ shared }))![1]!;

onLinux("the units our own hosts are given name the cast and the state folder of the person they run for", () => {
  const read = (name: string, content: string, user: string) => {
    const dir = scratch();
    fs.writeFileSync(path.join(dir, name), content);
    return readSystemDaemonUnit(user, dir)!;
  };
  const other = ["/tmp/download/cast", "/home/bob/.local/bin/cast"];
  for (const [unit, cast, state] of [
    [read("codecast-daemon.service", provisioned(false), "ubuntu"), "/usr/local/bin/cast", "/home/ubuntu/.codecast"],
    [read("codecast-daemon.service", provisioned(true), "ubuntu"), "/home/ubuntu/.local/bin/cast", "/home/ubuntu/.codecast"],
    [read("codecast-daemon-user@.service", userDaemonUnits().service, "ada-l"), "/home/ada-l/.local/bin/cast", "/home/ada-l/.codecast"],
  ] as const) {
    expect(unitRunsCommand(unit, cast, ["--", "_daemon"]), unit).toBe(true);
    for (const path of other) expect(unitRunsCommand(unit, path, ["--", "_daemon"]), unit).toBe(false);
    expect(unitStateDir(unit)).toBe(state);
  }
});

test("specifiers are filled in as systemd does", () => {
  expect(fillSpecifiers("%i %I %h %%i %n", { instance: "ada-l", home: "/root" })).toBe("ada-l ada/l /root %i %n");
});

test("a line goes into the log once while it is in the recent log", () => {
  const file = path.join(scratch(), "daemon.log");
  logOnce(file, "one");
  logOnce(file, "one");
  logOnce(file, "two");
  expect(fs.readFileSync(file, "utf8").match(/one|two/g)).toEqual(["one", "two"]);
});

// The real CLI on a machine whose daemon runs as a system unit. Every child process, the unit folder and /etc/passwd are
// stand-ins inside the CLI's own process, so nothing here reaches this machine's sudo or systemctl.
const timeout = Math.max(60_000, loadScaledMs(15_000));
type Machine = {
  accountHome: string;
  env: Record<string, string>;
  /** An older daemon is running, and this cast is the copy at `cast`; the unit starts `installed`. */
  older?: { installed: string; cast: string };
  /** The unit file on the machine: its name and text. */
  unit?: [name: string, content: string];
  /** The machine's real daemon, which no pid file here names, stands in the process table. */
  running?: boolean;
  platform?: "darwin";
};
function runCast(args: string[], { accountHome, env, older, running, platform, unit = ["codecast-daemon.service", `[Service]\nUser=ada\nExecStart=${older?.installed ?? "/usr/local/bin/cast"} _daemon\n`] }: Machine) {
  const root = scratch();
  const state = env.CODECAST_DIR ?? path.join(env.HOME!, ".codecast");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ auth_token: "test-only-token", convex_url: "https://codecast.invalid", user_id: "ada" }));
  if (older) {
    fs.writeFileSync(path.join(state, "daemon.pid"), "1234\n");
    fs.writeFileSync(path.join(state, "daemon.version"), "0.0.1");
    fs.writeFileSync(path.join(state, "daemon.build"), "older-build");
  }
  const calls = path.join(root, "calls.json");
  const preload = path.join(root, "sandbox.ts");
  const main = path.join(import.meta.dir, "main.ts");
  fs.writeFileSync(preload, `
import fs from "node:fs";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mock } from "bun:test";
const calls = [];
process.on("exit", () => fs.writeFileSync(${JSON.stringify(calls)}, JSON.stringify(calls)));
const UNITS = "/etc/systemd/system";
const { readFileSync, readdirSync } = fs;
fs.readdirSync = (dir, ...rest) => String(dir) === UNITS ? [${JSON.stringify(unit[0])}] : readdirSync(dir, ...rest);
fs.readFileSync = (file, ...rest) =>
  String(file) === UNITS + "/" + ${JSON.stringify(unit[0])} ? ${JSON.stringify(unit[1])}
  : String(file) === "/etc/passwd" ? "ada:x:" + process.getuid() + ":1::" + ${JSON.stringify(accountHome)} + ":/bin/sh\\n"
  : readFileSync(file, ...rest);
if (${JSON.stringify(platform ?? null)}) Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform ?? "")} });
let real = ${JSON.stringify(!!running)};
const table = () => real ? "4321 1 4321 " + process.getuid() + " ? Mon Dec 28 10:00:00 2026 /usr/local/bin/cast _daemon\\n" : "";
if (real) process.kill = (pid, signal) => {
  if (pid !== 4321 || !real) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
  if (signal) { calls.push("kill _daemon " + signal); real = false; }
  return true;
};
const guards = {};
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) guards[name] = (file, args) => {
  calls.push([file, ...(Array.isArray(args) ? args : [])].join(" "));
  const stdout = file === "ps" ? table() : "";
  if (name === "spawnSync") return { status: 0, stdout, stderr: "" };
  if (name.endsWith("Sync")) return stdout;
  return Object.assign(new EventEmitter(), { unref() {}, kill() {}, stdout: new EventEmitter(), stderr: new EventEmitter() });
};
const processes = { ...childProcess, ...guards };
for (const id of ["node:child_process", "child_process"]) mock.module(id, () => ({ ...processes, default: processes }));
for (const id of ["node:fs", "fs"]) mock.module(id, () => ({ ...fs, default: fs }));
if (${JSON.stringify(older ?? null)}) {
  let alive = true;
  process.kill = (pid, signal) => {
    if (pid !== 1234 || !alive) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    if (signal) calls.push("kill _daemon " + signal);
    if (signal === "SIGTERM") alive = false;
    return true;
  };
  Object.defineProperty(process, "execPath", { value: ${JSON.stringify(older?.cast ?? "")} });
  globalThis.CODECAST_DAEMON_BUILD_ID = "newer-build";
}
globalThis.fetch = async () => Response.json({ short_id: "jx7test", state: "Fine", status: "done" });
process.argv = [process.execPath, ${JSON.stringify(main)}, ...${JSON.stringify(args)}];
await import(${JSON.stringify(main)});
`);
  const run = spawnSync(process.execPath, [preload], {
    cwd: root, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, TMPDIR: root, CODECAST_NO_AUTO_UPDATE: "1", NO_COLOR: "1", ...env },
  });
  expect(fs.existsSync(calls), run.stderr).toBe(true);
  const started = (JSON.parse(fs.readFileSync(calls, "utf8")) as string[]).filter((c) => /systemctl|launchctl (bootstrap|bootout|kickstart)|_daemon|daemon\.(ts|js)/.test(c));
  const log = path.join(state, "daemon.log");
  return { status: run.status, err: run.stderr, out: run.stdout, started, log: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "" };
}
const SHOW = ["state", "show", "jx7test", "--json"];

onLinux("an ordinary command on the account's own state starts its stopped daemon service", () => {
  const home = scratch();
  const run = runCast(SHOW, { accountHome: home, env: { HOME: home } });
  expect(run.status, run.err).toBe(0);
  expect(run.started).toEqual(["sudo -n systemctl start codecast-daemon.service"]);
}, timeout + 5_000);

onLinux.each(["HOME", "CODECAST_DIR"])("a command with a temporary %s starts neither the service nor a daemon beside it", (moved) => {
  const [home, temporary] = [scratch(), scratch()];
  const env: Record<string, string> = moved === "HOME" ? { HOME: temporary } : { HOME: home, CODECAST_DIR: temporary };
  const run = runCast(SHOW, { accountHome: home, env });
  expect(run.status, run.err).toBe(0);
  expect(run.out).toContain("Fine");
  expect(run.started).toEqual([]);
}, timeout + 5_000);

onLinux.each(["start", "restart", "stop", "setup"])("cast %s with a temporary HOME leaves the service alone", (command) => {
  const [home, temporary] = [scratch(), scratch()];
  const run = runCast([command], { accountHome: home, env: { HOME: temporary } });
  expect(run.started).toEqual([]);
  expect(run.status, run.err).toBe(command === "stop" ? 0 : 1);
  if (command !== "stop") expect(run.err).toContain("HOME or CODECAST_DIR points there");
}, timeout + 5_000);

const NO_SYSTEM_UNIT: [string, string] = ["none", ""];

onLinux("cast start works on the state folder the user unit names, from a shell that names it too", () => {
  const [home, state] = [scratch(), scratch()];
  userUnit(home, `[Service]\nExecStart=/usr/local/bin/cast _daemon\nEnvironment=HOME=${home}\nEnvironment=CODECAST_DIR=${state}\n`);
  const run = (env: Record<string, string>) => runCast(["start"], { accountHome: home, env: { HOME: home, ...env }, unit: NO_SYSTEM_UNIT });
  const own = run({ CODECAST_DIR: state });
  expect(own.err).not.toContain("points there");
  expect(own.started.join("\n")).toContain("systemctl --user");
  const other = run({});
  expect(other.err).toContain("points there");
  expect(other.started).toEqual([]);
}, 2 * timeout);

/** The service of an account that has no system unit: its own unit on Linux, a LaunchAgent on a Mac. */
const OWN_SERVICES: Array<[string, Partial<Machine>, (home: string) => void]> = [
  ["a user unit", {}, (home) => { userUnit(home, "[Service]\nExecStart=/usr/local/bin/cast _daemon\n"); }],
  ["a LaunchAgent", { platform: "darwin" }, (home) => {
    const dir = path.join(home, "Library", "LaunchAgents");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "sh.codecast.daemon.plist"), buildDaemonPlistXml({ scriptPath: `${home}/.codecast/daemon-launcher.sh`, configDir: `${home}/.codecast` }));
  }],
];
onLinux.each(OWN_SERVICES)("where the daemon runs from %s, a temporary HOME neither ends it nor starts another", (_name, machine, install) => {
  const [home, temporary] = [scratch(), scratch()];
  install(home);
  const run = (args: string[], HOME: string) => runCast(args, { accountHome: home, env: { HOME }, unit: NO_SYSTEM_UNIT, running: true, ...machine });
  for (const args of [["stop"], ["restart"], ["start"], SHOW]) {
    const other = run(args, temporary);
    expect(other.started, args.join(" ")).toEqual([]);
    expect(other.out).not.toContain("Daemon stopped");
    expect(other.status, other.err).toBe(args === SHOW || args[0] === "stop" ? 0 : 1);
  }
  // The stand-in is one a stop does reach: from the account's own home it ends the daemon.
  expect(run(["stop"], home).started).toContain("kill _daemon SIGTERM");
}, 6 * timeout);

onLinux("cast uninstall under another HOME leaves the account's service running; under its own it removes it", () => {
  const [home, temporary] = [scratch(), scratch()];
  const unit = "[Service]\nExecStart=/usr/local/bin/cast _daemon\n";
  const [ours, theirs] = [userUnit(home, unit), userUnit(temporary, unit)];
  const run = (HOME: string) => runCast(["uninstall", "--yes"], { accountHome: home, env: { HOME }, unit: NO_SYSTEM_UNIT });
  const other = run(temporary);
  expect(other.status, other.err).toBe(0);
  expect(other.started).toEqual([]);
  expect(other.out).toContain("Its auto-start stays");
  expect(fs.existsSync(theirs)).toBe(true);
  const own = run(home);
  expect(own.started).toContain("systemctl --user disable --now codecast.service");
  expect(fs.existsSync(ours)).toBe(false);
}, 2 * timeout);

// A release downloaded to another folder is newer than the running daemon. Restarting the service brings its own old
// binary back up, so all it did was cut the daemon off (Dec 27 2026, on a shared machine).
onLinux("a newer cast from another folder leaves an older running daemon alone; the installed one, after an update, restarts it", () => {
  const home = scratch();
  const [installed, downloaded] = ["bin", "download"].map((dir) => path.join(home, dir, "cast"));
  for (const file of [installed, downloaded]) { fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, ""); }
  const run = (args: string[], cast: string) => runCast(args, { accountHome: home, env: { HOME: home }, older: { installed, cast } });
  // Any command: the version check before it.
  const [first, again] = [run(SHOW, downloaded), run(SHOW, downloaded)];
  expect([first.started, again.started]).toEqual([[], []]);
  const said = again.log.split("\n").filter((line) => line.includes("left the running daemon"));
  expect(said).toHaveLength(1);
  expect(said[0]).toContain(downloaded);
  expect(said[0]).toContain(`${installed} _daemon`);
  expect(run(SHOW, installed).started).toEqual(["kill _daemon SIGTERM", "sudo -n systemctl start codecast-daemon.service"]);
  // The bounce cast update, the automatic update and cast sync share.
  const [other, own] = [run(["sync"], downloaded).started, run(["sync"], installed).started];
  expect(other.filter((c) => c !== "kill _daemon SIGUSR2")).toEqual([]);
  expect(own.join("\n")).toMatch(/systemctl .*start codecast-daemon\.service/);
}, 4 * timeout);

onLinux("on a shared host each person's own updated cast restarts their daemon, and a downloaded one does not", () => {
  const people = scratch();
  const home = path.join(people, "ada");
  const [installed, downloaded] = [".local/bin", "download"].map((dir) => path.join(home, dir, "cast"));
  for (const file of [installed, downloaded]) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ""); }
  // The template sharedHost.ts writes, with its /home moved to the scratch folder.
  const unit: [string, string] = ["codecast-daemon-user@.service", userDaemonUnits().service.replaceAll("/home/%i", `${people}/%i`)];
  const run = (cast: string) => runCast(SHOW, { accountHome: home, env: { HOME: home }, older: { installed, cast }, unit });
  expect(run(downloaded).started).toEqual([]);
  // The daemon stops, and the unit brings the new one up while the wanted file is there.
  expect(run(installed).started).toEqual(["kill _daemon SIGTERM"]);
  expect(fs.existsSync(path.join(home, ".codecast", "daemon.wanted"))).toBe(true);
}, 2 * timeout);
