import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireFileLock, withFileLockSync } from "../lockFile.js";
import { simOperationLockPath } from "./inputTransport.js";
import { acquire, acquireNamed, readLock, withUnownedPoolDevice, writePool, type PoolDevice } from "./pool.js";
import { reapIdleSimulators, type ReapDeps } from "./reap.js";

const first = { udid: "00000000-0000-0000-0000-000000000001", name: "First" };
const next = { udid: "00000000-0000-0000-0000-000000000002", name: "Next" };
const pidAlive = (pid: number) => pid === 202;

describe("reaper custody", () => {
  let home: string;
  let dir: string;
  let env: NodeJS.ProcessEnv;
  let shutdowns: string[];
  let deps: ReapDeps;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "sim-reap-"));
    dir = path.join(home, "locks");
    env = { HOME: home, SIM_LOCK_DIR: dir, SIM_STATE_DIR: path.join(home, "input") };
    shutdowns = [];
    deps = {
      available: () => true,
      devices: () => [first, next].map((d) => ({ udid: d.udid, state: "Booted" })),
      processes: () => "",
      watched: () => undefined,
      shutdown: (id) => { shutdowns.push(id); return true; },
      now: () => 1000,
      pidAlive,
    };
    writePool([first, next], home);
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  const orphan = (root: string, device: PoolDevice, stale = true) => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, `${device.udid}.orphan-seen`), "1");
    if (stale) {
      const lock = path.join(root, `${device.udid}.lock`);
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, "pid"), "101\n");
      fs.writeFileSync(path.join(lock, "session"), "dead-session\n");
    }
  };

  test.each(["Booted", "Shutdown"])("a stale %s snapshot cannot delete or stop a successor lease", (state) => {
    orphan(dir, first);
    orphan(dir, next);
    deps.devices = () => [{ udid: first.udid, state: "Booted" }, { udid: next.udid, state }];
    deps.shutdown = (id) => {
      shutdowns.push(id);
      if (id === first.udid) {
        // The pass has already collected every lock. A real acquisition of
        // the second device replaces its stale lease before its turn arrives.
        expect(acquire({ env, pool: [next], owner: 202, session: "successor", pidAlive })?.device).toEqual(next);
      }
      return true;
    };
    const report = reapIdleSimulators({ env }, deps);
    expect(shutdowns).toEqual([first.udid]);
    expect(readLock(next.udid, dir, { withOwner: false, pidAlive })).toMatchObject({ state: "held", pid: 202, session: "successor" });
    expect(report.cleared).toEqual([]);
    expect(report.reaped).toEqual([first.udid]);
  });

  test("a free snapshot cannot shut down a newly acquired pool device", () => {
    orphan(dir, first);
    orphan(dir, next, false);
    deps.shutdown = (id) => {
      shutdowns.push(id);
      if (id === first.udid) acquire({ env, pool: [next], owner: 202, session: "successor", pidAlive });
      return true;
    };
    reapIdleSimulators({ env }, deps);
    expect(shutdowns).toEqual([first.udid]);
    expect(readLock(next.udid, dir, { withOwner: false, pidAlive }).session).toBe("successor");
  });

  test("a named lease created after the snapshot never enters reaping", () => {
    orphan(dir, first);
    orphan(dir, next);
    deps.shutdown = (id) => {
      shutdowns.push(id);
      if (id === first.udid) {
        acquireNamed({ env, name: next.name, devices: [{ ...next, available: true }], owner: 202, session: "named", pidAlive });
      }
      return true;
    };
    reapIdleSimulators({ env }, deps);
    expect(shutdowns).toEqual([first.udid]);
    expect(readLock(next.udid, dir, { withOwner: false, pidAlive })).toMatchObject({ mode: "named", session: "named" });
  });

  test("the CLI's operation lock prevents both shutdown and stale cleanup", async () => {
    writePool([first], home);
    orphan(dir, first);
    const file = simOperationLockPath(first.udid, env);
    const unlock = await acquireFileLock(file, { waitMs: 0, staleMs: Infinity, signals: false });
    try {
      for (const state of ["Booted", "Shutdown"]) {
        deps.devices = () => [{ udid: first.udid, state }];
        expect(reapIdleSimulators({ env }, deps)).toEqual({ reaped: [], struck: [], cleared: [] });
        expect(shutdowns).toEqual([]);
        expect(readLock(first.udid, dir, { withOwner: false, pidAlive }).pid).toBe(101);
        expect(fs.readFileSync(path.join(dir, `${first.udid}.orphan-seen`), "utf-8")).toBe("1");
        expect(fs.existsSync(file)).toBe(true);
      }
    } finally { unlock(); }
    expect(reapIdleSimulators({ env }, deps).cleared).toEqual([first.udid]);
  });

  test("both locks stay held throughout shutdown, then become available", () => {
    writePool([first], home);
    orphan(dir, first);
    let operationError: unknown;
    let custodyError: unknown;
    let nestedOperation = false;
    let nestedCustody = false;
    const operation = simOperationLockPath(first.udid, env);
    deps.shutdown = () => {
      try {
        withFileLockSync(operation, () => { nestedOperation = true; }, { waitMs: 0, staleMs: Infinity });
      } catch (error) { operationError = error; }
      try {
        withUnownedPoolDevice(first.udid, dir, () => { nestedCustody = true; return false; }, { pidAlive });
      } catch (error) { custodyError = error; }
      return true;
    };
    expect(reapIdleSimulators({ env }, deps).reaped).toEqual([first.udid]);
    expect(operationError).toBeInstanceOf(Error);
    expect(custodyError).toBeInstanceOf(Error);
    expect(nestedOperation).toBe(false);
    expect(nestedCustody).toBe(false);
    expect(fs.existsSync(operation)).toBe(false);
    expect(readLock(first.udid, dir, { withOwner: false, pidAlive }).state).toBe("free");
    expect(acquire({ env, pool: [first], owner: 202, session: "after-reap", pidAlive })?.device).toEqual(first);
  });

  test("a custody transition in progress makes the pass skip without waiting", () => {
    writePool([first], home);
    orphan(dir, first);
    withUnownedPoolDevice(first.udid, dir, () => {
      const report = reapIdleSimulators({ env }, deps);
      expect(report).toEqual({ reaped: [], struck: [], cleared: [] });
      expect(shutdowns).toEqual([]);
      return false;
    }, { pidAlive });
    expect(readLock(first.udid, dir, { withOwner: false, pidAlive }).pid).toBe(101);
    expect(fs.existsSync(simOperationLockPath(first.udid, env))).toBe(false);
  });

  test("failed or throwing shutdown retains custody and the marker for retry", () => {
    writePool([first], home);
    orphan(dir, first);
    for (const shutdown of [() => false, () => { throw new Error("shutdown unavailable"); }]) {
      deps.shutdown = shutdown;
      expect(reapIdleSimulators({ env }, deps)).toEqual({ reaped: [], struck: [], cleared: [] });
      expect(readLock(first.udid, dir, { withOwner: false, pidAlive }).pid).toBe(101);
      expect(fs.readFileSync(path.join(dir, `${first.udid}.orphan-seen`), "utf-8")).toBe("1");
      expect(fs.existsSync(simOperationLockPath(first.udid, env))).toBe(false);
    }
    deps.shutdown = () => true;
    expect(reapIdleSimulators({ env }, deps).reaped).toEqual([first.udid]);
    expect(readLock(first.udid, dir, { withOwner: false, pidAlive }).state).toBe("free");
  });

  test("a device removed from the pool after discovery is left alone", () => {
    orphan(dir, first);
    orphan(dir, next);
    deps.shutdown = (id) => {
      shutdowns.push(id);
      if (id === first.udid) writePool([first], home);
      return true;
    };
    expect(reapIdleSimulators({ env }, deps).reaped).toEqual([first.udid]);
    expect(shutdowns).toEqual([first.udid]);
    expect(readLock(next.udid, dir, { withOwner: false, pidAlive }).pid).toBe(101);
  });

  test("partial and stale named leases are never reaped or cleared", () => {
    writePool([first], home);
    const lock = path.join(dir, `${first.udid}.lock`);
    fs.mkdirSync(lock, { recursive: true });
    // No PID is an acquisition still in progress, not a dead holder.
    expect(reapIdleSimulators({ env }, deps)).toEqual({ reaped: [], struck: [], cleared: [] });
    expect(fs.existsSync(lock)).toBe(true);
    fs.writeFileSync(path.join(lock, "pid"), "101");
    fs.writeFileSync(path.join(lock, "device.json"), JSON.stringify({ mode: "named", ...first }));
    expect(reapIdleSimulators({ env }, deps)).toEqual({ reaped: [], struck: [], cleared: [] });
    expect(readLock(first.udid, dir, { withOwner: false, pidAlive })).toMatchObject({ mode: "named", pid: 101 });
    expect(shutdowns).toEqual([]);
  });

  test("fresh observations preserve a device that booted since another device was reaped", () => {
    orphan(dir, first);
    orphan(dir, next);
    let state = "Shutdown";
    deps.devices = () => [{ udid: first.udid, state: "Booted" }, { udid: next.udid, state }];
    deps.shutdown = (id) => {
      shutdowns.push(id);
      if (id === first.udid) {
        state = "Booted";
        deps.watched = () => next.udid;
      }
      return true;
    };
    expect(reapIdleSimulators({ env }, deps).reaped).toEqual([first.udid]);
    expect(shutdowns).toEqual([first.udid]);
    expect(readLock(next.udid, dir, { withOwner: false, pidAlive }).pid).toBe(101);
  });

  test("the two-pass grace period still governs a genuinely free pool device", () => {
    writePool([first], home);
    expect(reapIdleSimulators({ env }, deps)).toEqual({ reaped: [], struck: [first.udid], cleared: [] });
    deps.now = () => 1599;
    expect(reapIdleSimulators({ env }, deps)).toEqual({ reaped: [], struck: [], cleared: [] });
    deps.now = () => 1600;
    expect(reapIdleSimulators({ env }, deps)).toEqual({ reaped: [first.udid], struck: [], cleared: [] });
    expect(shutdowns).toEqual([first.udid]);
    expect(fs.existsSync(path.join(dir, `${first.udid}.orphan-seen`))).toBe(false);
  });

  test.each([
    ["Booted", "valid"], ["Shutdown", "valid"], ["Booted", "malformed"], ["Shutdown", "malformed"],
  ] as const)("durable input stop preserves stale %s custody with %s evidence", (state, evidence) => {
    writePool([first], home);
    orphan(dir, first);
    deps.devices = () => [{ udid: first.udid, state }];
    const stop = path.join(path.dirname(simOperationLockPath(first.udid, env)), "stop.json");
    const contents = evidence === "malformed" ? "{" : JSON.stringify({
      schema: "codecast.sim.input-stop", version: 1, id: "unfinished-input",
      udid: first.udid, command: "tap", createdAt: "2026-12-20T12:00:00.000Z", state: "dispatch_started",
    });
    fs.writeFileSync(stop, contents, { mode: 0o600 });
    expect(reapIdleSimulators({ env }, deps)).toEqual({ reaped: [], struck: [], cleared: [] });
    expect(shutdowns).toEqual([]);
    expect(readLock(first.udid, dir, { withOwner: false, pidAlive })).toMatchObject({ state: "stale", pid: 101, session: "dead-session" });
    expect(fs.readFileSync(stop, "utf-8")).toBe(contents);
    expect(fs.readFileSync(path.join(dir, `${first.udid}.orphan-seen`), "utf-8")).toBe("1");
  });
});
