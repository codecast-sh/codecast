import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acquire, acquireNamed, assertOwnedTarget, custodyStatus, heldByCaller, heldBySession,
  poolFile, poolStatus, readLock, readPool, releaseOwnedLock, resolveNamedDevice,
  type CustodyOptions, type PoolDevice,
} from "./pool.js";
import { reapDecision } from "./reap.js";

const devices = [
  { udid: "NAMED-A", name: "Recovery phone", available: true },
  { udid: "NAMED-B", name: "Other phone", available: true },
];
const pool: PoolDevice[] = [{ udid: "POOL-A", name: "Pool phone" }];
const pidAlive = (pid: number) => pid === 101 || pid === 202;
const readOpts = { withOwner: false, pidAlive };

describe("named-device resolution", () => {
  test("requires an exact, available name from the supplied list", () => {
    expect(resolveNamedDevice("Recovery phone", devices)).toBe(devices[0]);
    for (const name of ["recovery phone", "Recovery", " Recovery phone", "Missing"]) {
      expect(() => resolveNamedDevice(name, devices)).toThrow("no available simulator");
    }
    expect(() => resolveNamedDevice("Recovery phone", [{ ...devices[0], available: false }])).toThrow("no available simulator");
  });

  test("refuses duplicates across available runtimes and ignores unavailable matches", () => {
    const older = { ...devices[0], udid: "OLDER", available: false };
    expect(resolveNamedDevice("Recovery phone", [...devices, older])).toBe(devices[0]);
    expect(() => resolveNamedDevice("Recovery phone", [...devices, { ...older, available: true }])).toThrow("more than one");
  });
});

describe("simulator custody on real files", () => {
  let dir: string;
  let opts: CustodyOptions;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sim-custody-"));
    opts = { dir, pool, owner: 101, session: "session-a", pidAlive };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const named = (options: CustodyOptions, name = "Recovery phone") => acquireNamed({ ...options, name, devices });
  const stamp = (root: string, id: string, files: Record<string, string>) => {
    const lock = path.join(root, `${id}.lock`);
    fs.mkdirSync(lock);
    for (const [file, value] of Object.entries(files)) fs.writeFileSync(path.join(lock, file), value);
    return lock;
  };

  test("named acquire uses the pool lock format and per-lock metadata, never pool.json", () => {
    const env = { HOME: dir, SIM_LOCK_DIR: dir, SIM_OWNER_PID: "101", CODECAST_SESSION_ID: "session-a" };
    expect(named({ ...opts, env })).toEqual({ device: { udid: "NAMED-A", name: "Recovery phone" }, index: -1, mode: "named" });
    const lock = path.join(dir, "NAMED-A.lock");
    expect(fs.readFileSync(path.join(lock, "pid"), "utf-8")).toBe("101\n");
    expect(fs.readFileSync(path.join(lock, "session"), "utf-8")).toBe("session-a\n");
    expect(Number(fs.readFileSync(path.join(lock, "since"), "utf-8"))).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(path.join(lock, "device.json"), "utf-8"))).toEqual({
      mode: "named", udid: "NAMED-A", name: "Recovery phone",
    });
    expect(fs.readdirSync(dir)).toEqual(["NAMED-A.lock"]);
    expect(fs.existsSync(poolFile(dir))).toBe(false);
    expect(readPool(env)).toEqual([]);
    // Exercise the default lookup path with a supplied environment, not a
    // process.env mutation that could affect parallel tests.
    const defaults = { env, pidAlive };
    expect(heldByCaller(undefined, undefined, undefined, defaults)?.udid).toBe("NAMED-A");
    expect(assertOwnedTarget(undefined, defaults)).toMatchObject({ udid: "NAMED-A", mode: "named", index: -1 });
  });

  test("separate named leases survive subsequent acquisitions and release independently", () => {
    named(opts);
    named({ ...opts, owner: 202, session: "session-b" }, "Other phone");
    expect(custodyStatus([], dir, readOpts).map((e) => [e.udid, e.session])).toEqual([
      ["NAMED-A", "session-a"], ["NAMED-B", "session-b"],
    ]);
    expect(heldByCaller(undefined, 202, "session-b", opts)?.udid).toBe("NAMED-B");
    expect(releaseOwnedLock("NAMED-A", opts)).toBe(true);
    expect(heldByCaller(undefined, undefined, undefined, opts)).toBeUndefined();
    expect(custodyStatus([], dir, readOpts).map((e) => e.udid)).toEqual(["NAMED-B"]);
    expect(assertOwnedTarget("NAMED-B", { ...opts, owner: 202, session: "session-b" }).udid).toBe("NAMED-B");
  });

  test("a different session with the same parent cannot take, target, or release either mode", () => {
    for (const kind of ["named", "pool"]) {
      const got = kind === "named" ? named(opts) : acquire(opts);
      const id = got!.device.udid;
      const other = { ...opts, session: "session-b" };
      expect(heldByCaller(undefined, undefined, undefined, other)).toBeUndefined();
      expect(() => assertOwnedTarget(undefined, other)).toThrow("holds no simulator");
      expect(() => assertOwnedTarget(id, other)).toThrow("not held by this session");
      expect(() => releaseOwnedLock(id, other)).toThrow("not held by this session");
      expect(kind === "named" ? named(other) : acquire(other)).toBeNull();
      expect(readLock(id, dir, readOpts).session).toBe("session-a");
      expect(releaseOwnedLock(id, opts)).toBe(true);
    }
  });

  test("a session keeps custody when its launcher PID changes", () => {
    named(opts);
    const resumed = { ...opts, owner: 202 };
    expect(assertOwnedTarget(undefined, resumed).udid).toBe("NAMED-A");
    expect(releaseOwnedLock("NAMED-A", resumed)).toBe(true);
  });

  test("PID-only legacy leases remain usable only by their owner", () => {
    acquire({ ...opts, session: null });
    expect(assertOwnedTarget("POOL-A", opts).udid).toBe("POOL-A");
    const other = { ...opts, owner: 202, session: null };
    expect(() => assertOwnedTarget("POOL-A", other)).toThrow("not held by this session");
    expect(() => releaseOwnedLock("POOL-A", other)).toThrow("not held by this session");
    expect(releaseOwnedLock("POOL-A", opts)).toBe(true);
  });

  test("an arbitrary explicit UDID never bypasses acquisition", () => {
    expect(() => assertOwnedTarget("UNOWNED", opts)).toThrow("not held by this session");
    expect(() => releaseOwnedLock("UNOWNED", opts)).toThrow("not held by this session");
    expect(() => assertOwnedTarget("../outside", opts)).toThrow("invalid simulator UDID");
    expect(() => acquire({ ...opts, pool: [{ udid: "../outside", name: "Invalid" }] })).toThrow("invalid simulator UDID");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test("pool and named callers contend on the same UDID in both directions", () => {
    const samePool = [devices[0]];
    expect(acquire({ ...opts, pool: samePool })?.device.udid).toBe("NAMED-A");
    expect(named({ ...opts, session: "session-b" })).toBeNull();
    releaseOwnedLock("NAMED-A", opts);
    expect(named(opts)?.device.udid).toBe("NAMED-A");
    expect(acquire({ ...opts, pool: samePool, session: "session-b" })).toBeNull();
    expect(readLock("NAMED-A", dir, readOpts).mode).toBe("named");
  });

  test("named leases never enter pool/reaper/watch discovery, even for a duplicate pool UDID", () => {
    named(opts);
    acquire(opts);
    const overlapping = [...pool, devices[0]];
    expect(poolStatus(overlapping, dir, readOpts).map((e) => e.udid)).toEqual(["POOL-A"]);
    expect(custodyStatus(overlapping, dir, readOpts).map((e) => e.udid)).toEqual(["POOL-A", "NAMED-A"]);
    expect(heldBySession(["session-a"], [devices[0]], dir, readOpts)).toBeUndefined();
    expect(heldBySession(["session-a"], overlapping, dir, readOpts)?.udid).toBe("POOL-A");
    const dead = { ...readOpts, pidAlive: () => false };
    expect(poolStatus([devices[0]], dir, dead)).toEqual([]);
    expect(acquire({ ...opts, pool: [devices[0]], pidAlive: () => false })).toBeNull();
  });

  test("only a known dead PID is reclaimable; named stale custody is not a mutable target", () => {
    named(opts);
    const dead = { ...opts, pidAlive: (pid: number) => pid === 202, owner: 202, session: "session-b" };
    expect(readLock("NAMED-A", dir, { withOwner: false, pidAlive: dead.pidAlive }).state).toBe("stale");
    expect(() => assertOwnedTarget("NAMED-A", dead)).toThrow("not held by this session");
    expect(() => releaseOwnedLock("NAMED-A", dead)).toThrow("not held by this session");
    expect(named(dead)).toMatchObject({ reclaimed: 101, mode: "named" });
    expect(assertOwnedTarget(undefined, dead).session).toBe("session-b");
    expect(() => releaseOwnedLock("NAMED-A", opts)).toThrow("not held by this session");
    expect(releaseOwnedLock("NAMED-A", dead)).toBe(true);
  });

  test("a stale pool lease is reclaimed using the same acquisition path", () => {
    stamp(dir, "POOL-A", { pid: "303\n", session: "gone-session" });
    expect(acquire(opts)).toMatchObject({ device: pool[0], reclaimed: 303, mode: "pool" });
    expect(assertOwnedTarget(undefined, opts).session).toBe("session-a");
  });

  test("empty, partial, and malformed PID locks are held, not stale or authorized", () => {
    for (const pid of [undefined, "", "0", "-101", "pid=101", "101garbage", "2147483648"]) {
      const files: Record<string, string> = { session: "session-a", since: "1" };
      if (pid !== undefined) files.pid = pid;
      const lock = stamp(dir, "POOL-A", files);
      // Age is deliberately irrelevant: absence of a PID is not death proof.
      fs.utimesSync(lock, new Date(0), new Date(0));
      const entry = readLock("POOL-A", dir, readOpts);
      expect(entry.state).toBe("held");
      expect(entry.pid).toBeUndefined();
      expect(acquire(opts)).toBeNull();
      expect(acquireNamed({ ...opts, name: "Pool phone", devices: [{ ...pool[0], available: true }] })).toBeNull();
      expect(heldByCaller(undefined, undefined, undefined, opts)).toBeUndefined();
      expect(() => assertOwnedTarget("POOL-A", opts)).toThrow("not held by this session");
      expect(() => releaseOwnedLock("POOL-A", opts)).toThrow("not held by this session");
      expect(reapDecision({ state: entry.state, booted: true, watched: false, busy: false, seenAt: 0 }, 1000)).toBe("skip");
      fs.rmSync(lock, { recursive: true });
    }
  });

  test("named initialization remains unowned until the PID stamp arrives", () => {
    const lock = stamp(dir, "NAMED-A", {
      "device.json": JSON.stringify({ mode: "named", ...devices[0] }),
      session: "session-a",
      since: "1",
    });
    expect(custodyStatus([], dir, readOpts)).toHaveLength(1);
    expect(named(opts)).toBeNull();
    expect(heldByCaller(undefined, undefined, undefined, opts)).toBeUndefined();
    expect(() => assertOwnedTarget("NAMED-A", opts)).toThrow("not held by this session");
    fs.writeFileSync(path.join(lock, "pid"), "101\n");
    expect(assertOwnedTarget(undefined, opts).udid).toBe("NAMED-A");
  });

  test("unreadable named metadata cannot turn a lease into a reapable pool entry", () => {
    named(opts);
    fs.writeFileSync(path.join(dir, "NAMED-A.lock", "device.json"), "{");
    expect(poolStatus([devices[0]], dir, readOpts)).toEqual([]);
    expect(custodyStatus([], dir, readOpts)[0]).toMatchObject({ udid: "NAMED-A", name: "NAMED-A", mode: "named" });
  });

  test("resolving a name or invalid owner fails before any lease is written", () => {
    expect(() => named(opts, "Unknown")).toThrow("no available simulator");
    for (const owner of [0, -1, 1.5, NaN, 0x8000_0000]) {
      expect(() => named({ ...opts, owner })).toThrow("invalid simulator owner PID");
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
