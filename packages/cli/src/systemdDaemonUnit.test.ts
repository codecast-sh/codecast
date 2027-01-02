import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  autostartDisabledByEnv, ensureKeepSessionsDropIn, ensureSystemKeepSessions, KEEP_SESSIONS_CONF, KEEP_SESSIONS_SETTINGS,
  restartUserDaemonUnit, supervisedBySystemdUnit, unitBesideDaemon, unitTakesOver, systemdRestartArgs, userDaemonUnit,
  userUnit, userUnitInCharge, userUnitRestarts,
} from "./systemdDaemonUnit";
import { daemonUnitFor, isTemplateInstance } from "./systemdUnits";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ownDaemonPids, type ProcRow } from "./processTable";
import { DAEMON_KEEP_SESSIONS_SCRIPT, daemonUnitScript } from "./browser/provisionLinux";
import { userDaemonUnits } from "./browser/sharedHost";

const unit = (user: string, exec = "/usr/local/bin/cast _daemon") => `[Service]\nUser=${user}\nExecStart=${exec}\nRestart=always\n`;

describe("daemonUnitFor — the system unit running THIS user's daemon", () => {
  const box = [
    { name: "codecast-daemon.service", content: unit("ubuntu") },
    { name: "codecast-daemon-user@.service", content: unit("%i") },
    { name: "nginx.service", content: "[Service]\nUser=www-data\nExecStart=/usr/sbin/nginx\n" },
  ];
  test("the host's own unit for its user, a template instance for everyone else", () => {
    expect(daemonUnitFor(box, "ubuntu")).toBe("codecast-daemon.service");
    expect(daemonUnitFor(box, "jbtest2")).toBe("codecast-daemon-user@jbtest2.service");
    expect(daemonUnitFor(box, "root")).toBeNull();
  });
  test("a template instance starts with enable --now; the host's own unit with start", () => {
    expect(isTemplateInstance("codecast-daemon-user@jbtest2.service")).toBe(true);
    expect(isTemplateInstance("codecast-daemon.service")).toBe(false);
  });
  test("another user's unit is never ours; no daemon unit means none", () => {
    expect(daemonUnitFor([box[0]!], "jbtest2")).toBeNull();
    expect(daemonUnitFor([box[2]!, { name: "x.service", content: unit("jbtest2", "/usr/bin/cast hosts ls") }], "jbtest2")).toBeNull();
  });
});

test("CODECAST_NO_AUTOSTART turns autostart off", () => {
  expect(autostartDisabledByEnv({ CODECAST_NO_AUTOSTART: "1" })).toBe(true);
  expect(autostartDisabledByEnv({ CODECAST_NO_AUTOSTART: "true" })).toBe(true);
  expect(autostartDisabledByEnv({})).toBe(false);
});

test("ownDaemonPids: cast stop stops this user's daemons, never another person's on a shared box", () => {
  const rows: ProcRow[] = [
    { pid: 10, ppid: 1, uid: 1000, command: "/home/ubuntu/.local/bin/cast _daemon" },
    { pid: 11, ppid: 1, uid: 1005, command: "/home/jbtest2/.local/bin/cast _daemon" },
    { pid: 12, ppid: 1, uid: 1005, command: "/home/jbtest2/.local/bin/cast feed" },
    { pid: 13, ppid: 1, uid: 1005, command: "/home/jbtest2/.local/bin/cast _daemon" },
  ] as ProcRow[];
  expect(ownDaemonPids(rows, 13, 1005)).toEqual([11]);
});

test("the user unit stops the daemon alone, so the tmux sessions it started outlive a stop or restart", () => {
  const service = userDaemonUnit("/usr/local/bin/cast -- _daemon", "/home/u").split("[Service]\n")[1]!.split("\n[Install]")[0]!;
  expect(service.split("\n")).toContain("KillMode=process");
  expect(service).toContain("ExecStart=/usr/local/bin/cast -- _daemon\n");
  expect(service).toContain("Restart=always\n");
});

describe("supervisedBySystemdUnit", () => {
  test("a daemon a unit started exits to restart; one started by hand beside no unit spawns its replacement", () => {
    expect(supervisedBySystemdUnit({ INVOCATION_ID: "abc" }, () => "codecast-daemon.service")).toBe(true);
    expect(supervisedBySystemdUnit({}, () => "codecast-daemon.service")).toBe(false);
    // A terminal launched by a systemd user service carries INVOCATION_ID too: without a unit, nothing would bring it back.
    expect(supervisedBySystemdUnit({ INVOCATION_ID: "abc" }, () => null, () => null)).toBe(false);
  });
  test("the user unit's own daemon exits to restart: a replacement would survive the exit and hold the pid file", () => {
    expect(supervisedBySystemdUnit({ INVOCATION_ID: "abc" }, () => null, () => process.pid)).toBe(true);
    // A daemon started from a session inside the unit inherits INVOCATION_ID but is not the unit's main process.
    expect(supervisedBySystemdUnit({ INVOCATION_ID: "abc" }, () => null, () => process.pid + 1)).toBe(false);
  });
});

describe("the wanted file a shared box's user starts and stops their daemon with", () => {
  const { unitUsesWantedFlag, setDaemonWanted, daemonWantedPath } = require("./systemdDaemonUnit") as typeof import("./systemdDaemonUnit");
  const fsm = require("node:fs") as typeof import("node:fs");
  const osm = require("node:os") as typeof import("node:os");
  const pathm = require("node:path") as typeof import("node:path");
  const { userDaemonUnits } = require("./browser/sharedHost") as typeof import("./browser/sharedHost");

  test("only a unit that names the file is driven by it; an older hand-built unit keeps the sudo path", () => {
    const dir = fsm.mkdtempSync(pathm.join(osm.tmpdir(), "units-"));
    fsm.writeFileSync(pathm.join(dir, "codecast-daemon-user@.service"), userDaemonUnits().service);
    fsm.writeFileSync(pathm.join(dir, "old-daemon@.service"), "[Service]\nUser=%i\nExecStart=/home/%i/.local/bin/cast _daemon\n");
    expect(unitUsesWantedFlag("codecast-daemon-user@cam.service", dir)).toBe(true);
    expect(unitUsesWantedFlag("old-daemon@cam.service", dir)).toBe(false);
    fsm.rmSync(dir, { recursive: true, force: true });
  });

  test("start creates it 0600 in the person's own ~/.codecast; stop removes it", () => {
    const home = fsm.mkdtempSync(pathm.join(osm.tmpdir(), "home-"));
    setDaemonWanted(true, home);
    expect((fsm.statSync(daemonWantedPath(home)).mode & 0o777).toString(8)).toBe("600");
    setDaemonWanted(false, home);
    expect(fsm.existsSync(daemonWantedPath(home))).toBe(false);
    fsm.rmSync(home, { recursive: true, force: true });
  });
});

describe("systemdRestartArgs: a bounce from inside the unit still comes back up", () => {
  test("a sudo-managed unit restarts in one non-blocking systemctl call, so systemd owns the start", () => {
    expect(systemdRestartArgs("codecast-daemon.service", false)).toEqual(["-n", "systemctl", "--no-block", "restart", "codecast-daemon.service"]);
  });
  test("a wanted-file unit has no sudo verb and keeps the stop-then-start path", () => {
    expect(systemdRestartArgs("codecast-daemon-user@jb.service", true)).toBeNull();
  });
});

describe("the user unit supervises the daemon, so stop, start and restart go through it", () => {
  const homes: string[] = [];
  afterAll(() => {
    for (const dir of homes) fs.rmSync(dir, { recursive: true, force: true });
  });
  const unitPath = (dir: string) => path.join(dir, ".config", "systemd", "user", "codecast.service");
  const home = (installed: boolean) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "user-unit-"));
    homes.push(dir);
    if (installed) {
      fs.mkdirSync(path.dirname(unitPath(dir)), { recursive: true });
      fs.writeFileSync(unitPath(dir), userDaemonUnit("cast _daemon", dir));
    }
    return dir;
  };
  const show = "show codecast.service -p Id -p MainPID -p NeedDaemonReload -p KillMode -p OOMPolicy -p StartLimitIntervalUSec";
  const OLD = "KillMode=control-group\nOOMPolicy=stop\nNeedDaemonReload=yes";
  const NEW = "KillMode=process\nOOMPolicy=continue\nNeedDaemonReload=no";
  // systemd keeps the settings it last loaded until a daemon-reload succeeds.
  const systemctl = (enabled: boolean, state: string, { loaded = OLD, failedReloads = 0, after = NEW } = {}) => {
    const calls: string[] = [];
    let reloadsToFail = failedReloads;
    const run = (args: string[]) => {
      calls.push(args.join(" "));
      if (args[0] === "is-enabled") return { status: enabled ? 0 : 1, stdout: "" };
      if (args[0] === "is-active") return { status: state === "active" ? 0 : 3, stdout: `${state}\n` };
      if (args[0] === "show") return { status: 0, stdout: `${loaded}\n` };
      if (args[0] === "daemon-reload") {
        if (reloadsToFail > 0) {
          reloadsToFail--;
          return { status: 1, stdout: "" };
        }
        loaded = after;
      }
      return { status: 0, stdout: "" };
    };
    return { calls, run };
  };

  const restartFixture = () => ({
    ...systemctl(true, "active"),
    home: home(true),
    systemUnit: () => null,
    daemonPids: (): number[] => [],
    mainPid: () => null,
    kill: (pid: number) => { throw new Error(`Unexpected signal to ${pid}`); },
  });

  test.skipIf(process.platform !== "linux")("an older unit gets its drop-in reloaded before restart, preserving hand edits", () => {
    const deps = restartFixture();
    const service = unitPath(deps.home);
    const original = Buffer.from("[Service]\n# KillMode=process\nExecStart=/opt/cast _daemon\nEnvironment=CUSTOM=yes\n");
    fs.writeFileSync(service, original);
    expect(restartUserDaemonUnit(() => true, deps)).toBe(true);
    expect(fs.readFileSync(service)).toEqual(original);
    expect(fs.readFileSync(`${service}.d/keep-sessions.conf`, "utf8")).toBe("[Unit]\nStartLimitIntervalSec=0\n[Service]\nKillMode=process\nOOMPolicy=continue\n");
    expect(deps.calls.filter(call => !call.startsWith("is-enabled"))).toEqual(["daemon-reload", "restart codecast.service"]);
  });

  test.skipIf(process.platform !== "linux")("a second migration leaves the drop-in untouched and skips the reload", () => {
    const dir = home(true);
    const service = unitPath(dir);
    fs.writeFileSync(service, "[Service]\nExecStart=cast _daemon\n");
    const { run, calls } = systemctl(true, "active");
    ensureKeepSessionsDropIn(dir, run);
    const dropIn = `${service}.d/keep-sessions.conf`;
    fs.utimesSync(dropIn, 1, 1);
    ensureKeepSessionsDropIn(dir, run);
    expect(fs.statSync(dropIn).mtimeMs).toBe(1000);
    expect(calls).toEqual(["daemon-reload", show]);
  });

  test.skipIf(process.platform !== "linux")("a reload that failed is retried until systemd has loaded the settings", () => {
    const dir = home(true);
    const service = unitPath(dir);
    fs.writeFileSync(service, "[Service]\nExecStart=cast _daemon\n");
    const { run, calls } = systemctl(true, "active", { failedReloads: 1 });
    ensureKeepSessionsDropIn(dir, run);
    const dropIn = `${service}.d/keep-sessions.conf`;
    fs.utimesSync(dropIn, 1, 1);
    ensureKeepSessionsDropIn(dir, run);
    ensureKeepSessionsDropIn(dir, run);
    expect(fs.statSync(dropIn).mtimeMs).toBe(1000);
    expect(calls).toEqual(["daemon-reload", show, "daemon-reload", show]);
  });

  test.skipIf(process.platform !== "linux")("a unit that already carries the settings is reloaded until systemd has loaded it", () => {
    const dir = home(true);
    const { run, calls } = systemctl(true, "active");
    ensureKeepSessionsDropIn(dir, run);
    ensureKeepSessionsDropIn(dir, run);
    expect(fs.existsSync(`${unitPath(dir)}.d`)).toBe(false);
    expect(calls).toEqual([show, "daemon-reload", show]);
  });

  test.skipIf(process.platform !== "linux")("the drop-in of an earlier release gains OOMPolicy, whatever systemd has loaded from elsewhere", () => {
    const dir = home(true);
    const service = unitPath(dir);
    fs.writeFileSync(service, "[Service]\nExecStart=cast _daemon\n");
    fs.mkdirSync(`${service}.d`);
    fs.writeFileSync(`${service}.d/keep-sessions.conf`, "[Service]\nKillMode=process\n");
    const { run, calls } = systemctl(true, "active", { loaded: NEW });
    ensureKeepSessionsDropIn(dir, run);
    ensureKeepSessionsDropIn(dir, run);
    expect(fs.readFileSync(`${service}.d/keep-sessions.conf`, "utf8")).toBe(KEEP_SESSIONS_CONF);
    expect(calls).toEqual(["daemon-reload", show]);
  });

  test.skipIf(process.platform !== "linux")("a command on another state folder never writes the account's user unit", () => {
    const dir = home(true);
    const saved = process.env.CODECAST_DIR;
    fs.writeFileSync(unitPath(dir), "[Service]\nExecStart=cast _daemon\n");
    process.env.CODECAST_DIR = path.join(dir, "second-identity");
    try {
      ensureKeepSessionsDropIn(dir);
    } finally {
      if (saved === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = saved;
    }
    expect(fs.existsSync(`${unitPath(dir)}.d`)).toBe(false);
  });

  test("a missing or already loaded unit needs no drop-in or reload", () => {
    const { run, calls } = systemctl(true, "active", { loaded: NEW });
    for (const dir of [home(false), home(true)]) {
      ensureKeepSessionsDropIn(dir, run);
      expect(fs.existsSync(`${unitPath(dir)}.d`)).toBe(false);
    }
    expect(calls.filter(call => call !== show)).toEqual([]);
  });

  test.skipIf(process.platform !== "linux")("each signal spares the current main pid, including after the exit wait", () => {
    const signals: [number, NodeJS.Signals][] = [];
    let main = 10;
    const deps = {
      ...restartFixture(),
      daemonPids: () => [11, 12, 13],
      mainPid: () => main,
      kill: (pid: number, signal: NodeJS.Signals) => {
        signals.push([pid, signal]);
        if (pid === 11) main = 12;
      },
    };
    const wait = (pid: number) => {
      if (pid === 13) main = 13;
      return pid === 11;
    };
    expect(restartUserDaemonUnit(wait, deps)).toBe(true);
    expect(signals).toEqual([[11, "SIGTERM"], [13, "SIGTERM"]]);
  });

  test.skipIf(process.platform !== "linux")("the before-command restart can queue the job while ordinary restarts wait", () => {
    // Importing the CLI would run its command handler. Check the caller's choice here.
    const cli = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const beforeCommand = cli.match(/function ensureDaemonRunning\(\)[\s\S]*?\n\}/)?.[0] ?? "";
    const queuedRestart = /restartUserDaemonUnit\(waitForPidExit,\s*\{\s*noBlock:\s*true\s*\}\)/;
    expect(beforeCommand).toMatch(queuedRestart);
    expect(cli.replace(beforeCommand, "")).not.toMatch(queuedRestart);

    const deps = restartFixture();
    expect(restartUserDaemonUnit(() => true, { ...deps, noBlock: true })).toBe(true);
    expect(deps.calls.at(-1)).toBe("--no-block restart codecast.service");
    expect(restartUserDaemonUnit(() => true, deps)).toBe(true);
    expect(deps.calls.at(-1)).toBe("restart codecast.service");
  });

  test("a system unit takes precedence even with an enabled user unit", () => {
    const deps = { ...restartFixture(), systemUnit: () => "codecast-daemon.service" };
    expect(userUnitRestarts(deps)).toBe(false);
    expect(restartUserDaemonUnit(() => true, deps)).toBe(false);
    expect(deps.calls).toEqual([]);
  });

  test.skipIf(process.platform !== "linux")("an enabled or running unit takes the verb", () => {
    for (const [enabled, state] of [[true, "inactive"], [false, "active"], [false, "activating"]] as const) {
      const { calls, run } = systemctl(enabled, state);
      expect(userUnit("restart", home(true), run)).toBe(true);
      expect(calls.at(-1)).toBe("restart codecast.service");
    }
  });

  test("a unit that is neither enabled nor running is left alone", () => {
    const { calls, run } = systemctl(false, "inactive");
    expect(userUnit("start", home(true), run)).toBe(false);
    expect(calls).not.toContain("start codecast.service");
  });

  test("with no unit file under this HOME, the user manager is never asked", () => {
    const { calls, run } = systemctl(true, "active");
    expect(userUnitInCharge(home(false), run)).toBe(false);
    expect(calls).toEqual([]);
  });
});

test("every daemon unit and both drop-in writers carry the same settings", () => {
  expect(KEEP_SESSIONS_SETTINGS).toBe("KillMode=process\nOOMPolicy=continue");
  for (const text of [userDaemonUnit("cast _daemon", "/home/u"), daemonUnitScript(), daemonUnitScript({ shared: true }), userDaemonUnits().service]) {
    expect(text.split("[Service]\n")[1]!.split("[Install]")[0]).toContain(`\n${KEEP_SESSIONS_SETTINGS}\n`);
    expect(text.split("[Unit]\n")[1]!.split("[Service]")[0]).toContain("\nStartLimitIntervalSec=0\n");
  }
});

test.skipIf(process.platform !== "linux")("the ssh repair writes the shared drop-in, and its output is the KillMode alone", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-repair-"));
  try {
    const put = (name: string, body: string) => fs.writeFileSync(path.join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    put("sudo", 'exec "$@"');
    put("systemctl", '[ "$1" = show ] && echo process; exit 0');
    const script = DAEMON_KEEP_SESSIONS_SCRIPT.replaceAll("/etc/systemd/system", root).replaceAll("/etc/needrestart", path.join(root, "needrestart"));
    const res = Bun.spawnSync(["sh", "-c", script], { env: { PATH: `${root}:/usr/bin:/bin` } });
    expect(res.stdout.toString()).toBe("process\n");
    expect(fs.readFileSync(path.join(root, "codecast-daemon.service.d", "keep-sessions.conf"), "utf8")).toBe(KEEP_SESSIONS_CONF);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform !== "linux")("ensureSystemKeepSessions: a daemon under the system unit keeps its own drop-in", () => {
  const OWN = "codecast-daemon.service";
  const PEOPLE = "codecast-daemon-user@.service";
  const OLD_UNIT = "[Service]\nUser=u\nExecStart=/usr/local/bin/cast _daemon\nKillMode=process\n";
  const TEMPLATE = userDaemonUnits().service.replace("OOMPolicy=continue\n", "");
  const block = (id: string, policy: string, reload = "no", pid = 4242) => `MainPID=${pid}\n${policy && `OOMPolicy=${policy}\n`}KillMode=process\nId=${id}\nNeedDaemonReload=${reload}\n`;
  let root: string, units: string, savedPath: string | undefined, logs: string[];
  const file = (name: string) => path.join(root, name);
  const dropIn = (unit: string) => path.join(units, `${unit}.d`, "keep-sessions.conf");
  const read = (p: string) => fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
  const put = (name: string, body: string) => fs.writeFileSync(path.join(root, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  /** The calls since the last look: `show` reads, everything through sudo writes. */
  const calls = () => {
    const seen = (read(file("calls")) ?? "").split("\n").filter(Boolean);
    fs.rmSync(file("calls"), { force: true });
    return seen;
  };
  const start = (over: Parameters<typeof ensureSystemKeepSessions>[1] = {}) =>
    ensureSystemKeepSessions((line) => logs.push(line), { dir: units, unit: OWN, user: "u", marker: file("marker"), pid: 4242, owns: () => true, ...over });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "system-unit-"));
    units = path.join(root, "units");
    logs = [];
    for (const dir of ["bin", "units"]) fs.mkdirSync(path.join(root, dir));
    savedPath = process.env.PATH;
    process.env.PATH = `${path.join(root, "bin")}:/usr/bin:/bin`;
    put("sudo", `[ "$1" = -n ] || exit 9; shift; echo sudo >> "${root}/calls"; exec "$@"`);
    put("systemctl", `echo "$1" >> "${root}/calls"
case "$1" in
show) cat "${root}/shown";;
daemon-reload) [ ! -e "${root}/reload-fails" ] && cp "${root}/after" "${root}/shown";;
*) exit 9;;
esac`);
    fs.writeFileSync(path.join(units, OWN), OLD_UNIT);
    fs.writeFileSync(file("shown"), block(OWN, "stop"));
    fs.writeFileSync(file("after"), block(OWN, "continue"));
  });
  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("the first start writes it and reloads once; the second writes and reloads nothing", async () => {
    await start();
    expect(calls()).toEqual(["show", "sudo", "daemon-reload"]);
    expect(read(dropIn(OWN))).toBe(KEEP_SESSIONS_CONF);
    expect(fs.statSync(dropIn(OWN)).mode & 0o777).toBe(0o644);
    expect(fs.readdirSync(path.dirname(dropIn(OWN)))).toEqual(["keep-sessions.conf"]);
    expect(logs).toHaveLength(1);
    await start();
    expect(calls()).toEqual(["show"]);
    expect(logs).toHaveLength(1);
  });

  test("the drop-in of an earlier release is brought up to date; the unit and other drop-ins stay as they are", async () => {
    fs.mkdirSync(path.dirname(dropIn(OWN)));
    fs.writeFileSync(dropIn(OWN), "[Service]\nKillMode=process\n");
    const other = path.join(path.dirname(dropIn(OWN)), "temporary.conf");
    fs.writeFileSync(other, "[Service]\nOOMPolicy=continue\n");
    // Somebody's hand-written drop-in already has the policy loaded. It may go later, so ours has to say it too.
    fs.writeFileSync(file("shown"), block(OWN, "continue"));
    await start();
    expect(read(dropIn(OWN))).toBe(KEEP_SESSIONS_CONF);
    expect(read(other)).toBe("[Service]\nOOMPolicy=continue\n");
    expect(read(path.join(units, OWN))).toBe(OLD_UNIT);
  });

  test("a unit that carries the settings itself gets no drop-in, and a reload only while systemd has not read it", async () => {
    fs.writeFileSync(path.join(units, OWN), `[Unit]\nStartLimitIntervalSec=0\n${OLD_UNIT}OOMPolicy=continue\n`);
    fs.writeFileSync(file("shown"), block(OWN, "stop", "yes"));
    await start();
    expect(calls()).toEqual(["show", "sudo", "daemon-reload"]);
    await start();
    expect(calls()).toEqual(["show"]);
    expect(read(dropIn(OWN))).toBeNull();
  });

  test("a reload that failed is logged and tried again at the next start", async () => {
    fs.writeFileSync(file("reload-fails"), "");
    await start();
    expect(logs).toHaveLength(1);
    fs.rmSync(file("reload-fails"));
    fs.writeFileSync(file("shown"), block(OWN, "stop", "yes"));
    calls();
    await start();
    expect(calls()).toEqual(["show", "sudo", "daemon-reload"]);
  });

  test("a systemd that knows no OOMPolicy, or a later drop-in that overrides ours, costs no reload at every start", async () => {
    for (const policy of ["", "stop"]) {
      fs.writeFileSync(file("after"), block(OWN, policy));
      fs.rmSync(path.dirname(dropIn(OWN)), { recursive: true, force: true });
      await start();
      expect(calls()).toEqual(["show", "sudo", "daemon-reload"]);
      await start();
      expect(calls()).toEqual(["show"]);
    }
  });

  test("a daemon the unit does not run, or one on another state folder, writes nothing", async () => {
    await start({ pid: 4243 });
    expect(calls()).toEqual(["show"]);
    await start({ owns: () => false });
    await start({ unit: null });
    expect(calls()).toEqual([]);
    expect(read(dropIn(OWN))).toBeNull();
    expect(logs).toEqual([]);
  });

  test("ownership is the state folder of the service: a second CODECAST_DIR asks systemd nothing", async () => {
    const saved = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = path.join(root, "second-identity");
    try {
      await start({ owns: undefined });
    } finally {
      if (saved === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = saved;
    }
    expect(calls()).toEqual([]);
    expect(read(dropIn(OWN))).toBeNull();
  });

  test("no passwordless sudo, no systemctl or a slow one is one log line, never an error", async () => {
    put("sudo", 'echo "sudo: a password is required" >&2; exit 1');
    await start();
    put("timeout", "exit 124");
    await start();
    fs.rmSync(path.join(root, "bin", "timeout"));
    put("systemctl", "echo 'System has not been booted with systemd' >&2; exit 1");
    await start();
    process.env.PATH = path.join(root, "nothing-here");
    await start();
    expect(logs).toHaveLength(4);
    expect(logs[0]).toContain("a password is required");
    expect(logs[1]).toContain("took over 60 seconds");
    expect(logs[2]).toContain("not been booted");
    expect(logs.every((line) => !line.includes("\n"))).toBe(true);
    expect(read(dropIn(OWN))).toBeNull();
  });

  test("the daemon starts it without waiting for it", () => {
    const daemon = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
    expect(daemon).toMatch(/^  keepSessionsAtDaemonStart\(log\);$/m);
    const source = fs.readFileSync(new URL("./systemdDaemonUnit.ts", import.meta.url), "utf8");
    expect(source).toContain("void ensureSystemKeepSessions(log)");
  });

  describe("on a shared box", () => {
    beforeEach(() => {
      fs.writeFileSync(path.join(units, PEOPLE), TEMPLATE);
      fs.writeFileSync(file("marker"), "team=t\nadmin=u\n");
      fs.writeFileSync(file("shown"), [block(OWN, "stop"), block("codecast-daemon-user@ada.service", "stop", "no", 77)].join("\n"));
      fs.writeFileSync(file("after"), [block(OWN, "continue"), block("codecast-daemon-user@ada.service", "continue", "no", 77)].join("\n"));
    });

    test("the admin's daemon writes its own drop-in and the template's, with one reload", async () => {
      await start();
      expect(calls()).toEqual(["show", "sudo", "daemon-reload"]);
      expect(read(dropIn(OWN))).toBe(KEEP_SESSIONS_CONF);
      expect(read(dropIn(PEOPLE))).toBe(KEEP_SESSIONS_CONF);
      await start();
      expect(calls()).toEqual(["show"]);
    });

    test("a person's daemon never calls sudo: it says the drop-in is missing until the admin's has written it", async () => {
      const ada = { unit: "codecast-daemon-user@ada.service", user: "ada", pid: 77 };
      await start(ada);
      expect(calls()).toEqual([]);
      expect(logs).toHaveLength(1);
      await start();
      calls();
      logs = [];
      await start(ada);
      expect([...calls(), ...logs]).toEqual([]);
    });

    test("an admin whose own daemon is an instance of the template writes the template's drop-in", async () => {
      await start({ unit: "codecast-daemon-user@ada.service", user: "u", pid: 77 });
      expect(read(dropIn(PEOPLE))).toBe(KEEP_SESSIONS_CONF);
      expect(read(dropIn("codecast-daemon-user@ada.service"))).toBeNull();
      expect(read(dropIn(OWN))).toBeNull();
    });

    test("without the marker the template is somebody else's", async () => {
      fs.rmSync(file("marker"));
      await start();
      expect(read(dropIn(OWN))).toBe(KEEP_SESSIONS_CONF);
      expect(read(dropIn(PEOPLE))).toBeNull();
    });
  });
});

describe("a daemon beside its system unit", () => {
  const beside = (main: string) => unitBesideDaemon(() => "codecast-daemon.service", () => main, [10, 5]);
  test("is told by the unit's own process, not by the inherited INVOCATION_ID", () => {
    expect(beside("0\n")).toBe("codecast-daemon.service"); // failed, start-limit-hit
    expect(beside("77\n")).toBe("codecast-daemon.service");
    expect(beside("10\n")).toBeNull();
    expect(beside("5\n")).toBeNull(); // the shell the unit's ExecStart wraps it in
    expect(beside("")).toBeNull(); // systemd did not answer
    expect(unitBesideDaemon(() => null, () => "0")).toBeNull();
  });

  test("leaves one successor: the unit, or the daemon itself where sudo is refused", () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "cast-unit-"));
    try {
      const run = (startExit: number) => {
        fs.writeFileSync(path.join(bin, "sudo"), `#!/bin/sh\nprintf "%s\\n" "$*"\ncase "$*" in *" start "*) exit ${startExit};; esac\n`, { mode: 0o755 });
        const [command, ...args] = unitTakesOver("u.service", ["echo", "daemon", "again"]);
        return Bun.spawnSync([command!, ...args], { env: { PATH: `${bin}:/usr/bin:/bin` } }).stdout.toString().trim().split("\n");
      };
      expect(run(0)).toEqual(["-n systemctl reset-failed u.service", "-n systemctl start u.service"]);
      expect(run(1)).toEqual(["-n systemctl reset-failed u.service", "-n systemctl start u.service", "daemon again"]);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});
