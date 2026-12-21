// CODECAST_TELEMETRY_DISABLED set where `cast start` runs reaches a supervised daemon: launchd through the launcher
// script, systemd through the user unit's drop-in. Left out when it is not set, so unsetting it and starting again turns
// uploads back on. (Review item 4.) Only the generators run here, never launchctl or systemctl.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildDaemonLauncherScript } from "./supervision.js";
import { daemonEnvDropIn, syncUserDaemonEnv } from "./systemdDaemonUnit.js";
import { carriedDaemonEnv } from "./telemetryEnv.js";

describe("carriedDaemonEnv", () => {
  test.each(["1", "true", "TRUE", " 1 "])("%p is carried as 1", (value) => {
    expect(carriedDaemonEnv({ CODECAST_TELEMETRY_DISABLED: value })).toEqual({ CODECAST_TELEMETRY_DISABLED: "1" });
  });
  test.each([undefined, "", "0", "false", "yes"])("%p carries nothing", (value) => {
    expect(carriedDaemonEnv(value === undefined ? {} : { CODECAST_TELEMETRY_DISABLED: value })).toEqual({});
  });
});

describe("the launchd launcher", () => {
  const daemonCommand = "'/usr/local/bin/cast' '--' '_daemon'";

  test("exports the variable before it execs the daemon when it is set", () => {
    const script = buildDaemonLauncherScript({ daemonCommand, env: carriedDaemonEnv({ CODECAST_TELEMETRY_DISABLED: "true" }) });
    const lines = script.split("\n");
    const exported = lines.indexOf("export CODECAST_TELEMETRY_DISABLED='1'");
    expect(exported).toBeGreaterThan(-1);
    expect(exported).toBeLessThan(lines.indexOf(`exec ${daemonCommand}`));
  });

  test("leaves it out when it is not set, byte for byte the script without any env", () => {
    const plain = buildDaemonLauncherScript({ daemonCommand });
    expect(buildDaemonLauncherScript({ daemonCommand, env: carriedDaemonEnv({}) })).toBe(plain);
    expect(plain).not.toContain("CODECAST_TELEMETRY_DISABLED");
  });

  test("quotes a value and refuses a name that is not a shell variable", () => {
    const script = buildDaemonLauncherScript({ daemonCommand, env: { A_B: "it's", "x; rm -rf ~": "1" } });
    expect(script).toContain("export A_B='it'\\''s'");
    expect(script).not.toContain("rm -rf");
  });
});

describe("the systemd user unit's drop-in", () => {
  test("is a [Service] section with the variable when it is set, nothing when it is not", () => {
    expect(daemonEnvDropIn(carriedDaemonEnv({ CODECAST_TELEMETRY_DISABLED: "1" }))).toBe('[Service]\nEnvironment="CODECAST_TELEMETRY_DISABLED=1"\n');
    expect(daemonEnvDropIn(carriedDaemonEnv({}))).toBeNull();
  });

  describe("syncUserDaemonEnv", () => {
    let home: string;
    let reloads: number;
    const run = (args: string[]) => {
      if (args[0] === "daemon-reload") reloads++;
      return { status: 0 };
    };
    const unit = () => path.join(home, ".config", "systemd", "user", "codecast.service");
    const dropIn = () => path.join(`${unit()}.d`, "environment.conf");

    beforeEach(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), "cast-carried-env-"));
      reloads = 0;
    });
    afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

    const install = () => {
      fs.mkdirSync(path.dirname(unit()), { recursive: true });
      fs.writeFileSync(unit(), "[Service]\nExecStart=/usr/local/bin/cast _daemon\n");
    };

    test.skipIf(process.platform !== "linux")("writes the drop-in, reloads once, and a second start changes nothing", () => {
      install();
      expect(syncUserDaemonEnv(home, { CODECAST_TELEMETRY_DISABLED: "1" }, run)).toBe(true);
      expect(fs.readFileSync(dropIn(), "utf8")).toBe('[Service]\nEnvironment="CODECAST_TELEMETRY_DISABLED=1"\n');
      expect(syncUserDaemonEnv(home, { CODECAST_TELEMETRY_DISABLED: "1" }, run)).toBe(false);
      expect(reloads).toBe(1);
    });

    test.skipIf(process.platform !== "linux")("removes the drop-in once the variable is no longer set", () => {
      install();
      syncUserDaemonEnv(home, { CODECAST_TELEMETRY_DISABLED: "1" }, run);
      expect(syncUserDaemonEnv(home, {}, run)).toBe(true);
      expect(fs.existsSync(dropIn())).toBe(false);
      expect(reloads).toBe(2);
    });

    test.skipIf(process.platform !== "linux")("writes nothing when unset and no drop-in exists, or when there is no user unit", () => {
      install();
      expect(syncUserDaemonEnv(home, {}, run)).toBe(false);
      fs.rmSync(unit());
      expect(syncUserDaemonEnv(home, { CODECAST_TELEMETRY_DISABLED: "1" }, run)).toBe(false);
      expect(fs.existsSync(dropIn())).toBe(false);
      expect(reloads).toBe(0);
    });
  });
});

describe("the wiring", () => {
  const index = fs.readFileSync(path.join(import.meta.dir, "index.ts"), "utf8");

  test("the launcher is written with the carried env, and start and restart carry it before the daemon starts", () => {
    expect(index).toContain("buildDaemonLauncherScript({ daemonCommand, loginPathFile, env: carriedDaemonEnv() })");
    const start = index.slice(index.indexOf("function startDaemon("));
    expect(start.indexOf("carryEnvToSupervisedDaemon()")).toBeGreaterThan(-1);
    expect(start.indexOf("carryEnvToSupervisedDaemon()")).toBeLessThan(start.indexOf("systemdDaemon(\"start\")"));
    const restart = index.slice(index.indexOf("const viaUnit = userUnitRestarts();") - 200, index.indexOf("const viaUnit = userUnitRestarts();"));
    expect(restart).toContain("carryEnvToSupervisedDaemon()");
  });
});
