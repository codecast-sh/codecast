import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { closedOff, mapsOneUser, onlyLoopback } from "./closedOff";
import { functionBlock } from "./test-helpers/sourceRegion.js";

const HEAD = "Inter-|   Receive  |  Transmit\n face |bytes packets|bytes packets\n";
const net = (...names: string[]) => HEAD + names.map((n) => `${n.padStart(6)}:       0       0\n`).join("");
const WHOLE = "         0          0 4294967295\n";
const from = (netDev: string, uidMap: string) => (file: string) => (file.endsWith("uid_map") ? uidMap : netDev);

describe("closedOff", () => {
  test("a network with no way out: unshare -n, with or without the kernel's own tunnel devices", () => {
    expect(onlyLoopback(net("lo"))).toBe(true);
    expect(onlyLoopback(net("lo", "tunl0", "sit0"))).toBe(true);
    expect(closedOff("linux", from(net("lo"), WHOLE))).toBe("network");
  });
  test("a real device counts even when it is down, so an offline laptop is no sandbox", () => {
    expect(onlyLoopback(net("lo", "wlan0"))).toBe(false);
    expect(closedOff("linux", from(net("lo", "enp39s0"), WHOLE))).toBeNull();
  });
  test("a user namespace of one user is a sandbox; a system container's range is a machine", () => {
    expect(mapsOneUser("         0       1000          1\n")).toBe(true);
    expect(mapsOneUser("0 100000 65536\n")).toBe(false);
    expect(mapsOneUser("0 1000 1\n1 100000 65536\n")).toBe(false);
    expect(closedOff("linux", from(net("lo", "eth0"), "1000 1000 1\n"))).toBe("user");
  });
  test("no /proc to read, or no Linux: not closed off", () => {
    expect(closedOff("linux", () => "")).toBeNull();
    expect(closedOff("darwin", from(net("lo"), "0 1000 1\n"))).toBeNull();
  });
});

// ensureDaemonRunning runs before every cast command, and index.ts cannot be imported without running the CLI, so its
// own source runs here over stubs.
describe("a cast command and the machine's daemon", () => {
  const source = fs.readFileSync(path.join(import.meta.dir, "index.ts"), "utf-8");
  const run = (sandbox: "network" | "user" | null, running: boolean) => {
    const did: string[] = [];
    const deps = {
      autostartDisabledByEnv: () => false, readConfig: () => ({ auth_token: "t" }), messagingOnly: () => false,
      closedOff: () => sandbox, isDaemonRunning: () => running, startDaemonQuiet: () => did.push("start"),
      fs: { existsSync: () => true, readFileSync: () => "1.0.0", unlinkSync: () => did.push("unlink") }, VERSION_FILE: "", PID_FILE: "",
      getVersion: () => "1.0.1", DAEMON_BUILD_ID: "b", daemonBuildUnchanged: () => false, readRunningBuildId: () => "a",
      ownsDaemonInstallation: () => true, getDaemonPid: () => 1, versionStampPredates: () => false, readDaemonState: () => null,
      restartUserDaemonUnit: () => false, waitForPidExit: () => true, process: { kill: () => did.push("kill") },
    };
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(functionBlock(source, "ensureDaemonRunning").text);
    new Function(...Object.keys(deps), `${js}\nensureDaemonRunning();`)(...Object.values(deps));
    return did;
  };
  test("starts it when it is down, and bounces an older one", () => {
    expect(run(null, false)).toEqual(["start"]);
    expect(run(null, true)).toEqual(["kill", "unlink", "start"]);
  });
  test("from a sandbox it does neither", () => {
    for (const sandbox of ["network", "user"] as const) {
      expect(run(sandbox, false)).toEqual([]);
      expect(run(sandbox, true)).toEqual([]);
    }
  });
});
