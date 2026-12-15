import { describe, expect, test } from "bun:test";
import { autostartDisabledByEnv, daemonUnitFor, isTemplateInstance, supervisedBySystemdUnit, systemdRestartArgs, userDaemonUnit, userUnit, userUnitInCharge } from "./systemdDaemonUnit";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ownDaemonPids, type ProcRow } from "./processTable";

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
  const home = (installed: boolean) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "user-unit-"));
    if (installed) {
      fs.mkdirSync(path.join(dir, ".config", "systemd", "user"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".config", "systemd", "user", "codecast.service"), userDaemonUnit("cast _daemon", dir));
    }
    return dir;
  };
  const systemctl = (enabled: boolean, state: string) => {
    const calls: string[] = [];
    const run = (args: string[]) => {
      calls.push(args.join(" "));
      if (args[0] === "is-enabled") return { status: enabled ? 0 : 1, stdout: "" };
      if (args[0] === "is-active") return { status: state === "active" ? 0 : 3, stdout: `${state}\n` };
      return { status: 0, stdout: "" };
    };
    return { calls, run };
  };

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
