import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { strictStub } from "../test-helpers/strictStub.js";
import { readInputStop, type InputStopRecord } from "./input.js";
import {
  axeRecoveryPaths, readAxeQuarantine, recoverInput, withAxeInputLease,
  type AxeRecoveryPaths, type RecoveryBoundary,
} from "./recovery.js";

const UDID = "11111111-1111-4111-8111-111111111111";
const SCREEN = "22222222-2222-4222-8222-222222222222";
const REQUEST = "33333333-3333-4333-8333-333333333333";
const OLD = "101:10:20", NEW = "202:30:40";
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function temporary() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-sim-recovery-"));
  fs.chmodSync(dir, 0o700); roots.push(dir); return dir;
}
const write = (file: string, data: unknown) => fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function fixture(options: { quarantine?: boolean; stop?: boolean } = {}) {
  const directory = temporary(), endpoint = path.join(directory, "test.sock");
  const paths: AxeRecoveryPaths = { directory, endpoint,
    quarantinePath: `${endpoint}.quarantine.json`, leasePath: `${endpoint}.lifetime.lock` };
  const stopPath = path.join(directory, "stop.json");
  const context = { bootIdentity: OLD, screenID: 1, screenUUID: SCREEN,
    logicalWidth: 375, logicalHeight: 812, nativePixelWidth: 1125,
    nativePixelHeight: 2436, scale: 3, rotationDegrees: 0 };
  const quarantine = { schemaVersion: 2, simulatorUDID: UDID, developerDirectory: "/Applications/Xcode.app",
    bootIdentity: OLD, screenID: 1, screenUUID: SCREEN, requestID: REQUEST,
    brokerID: "44444444-4444-4444-8444-444444444444", reason: "uncertainInputCleanup",
    context, originalRequest: { version: 96, requestID: REQUEST, operation: "complete", expectedContext: context } };
  const stop: InputStopRecord = { schema: "codecast.sim.input-stop", version: 1, id: REQUEST,
    udid: UDID, createdAt: "2026-12-20T00:00:00Z", command: "swipe", state: "stopped" };
  if (options.quarantine !== false) write(paths.quarantinePath, quarantine);
  if (options.stop !== false) write(stopPath, stop);
  let epoch = OLD, state = "Booted", uptime = 100, held = false;
  let reads = 0, busy = false;
  const calls: string[] = [];
  let onRead: ((read: number, raw: any) => void) | undefined;
  let onOwned: (() => void) | undefined;
  let onLease: (() => void) | undefined;
  const boundary = strictStub<RecoveryBoundary>("recovery transport", {
    assertOwned: () => { calls.push("owned"); onOwned?.(); },
    readDisplay: () => {
      calls.push("display");
      if (state !== "Booted") throw new Error("display unavailable while guest is stopped");
      const panel = { identity: { displayID: 1, uniqueID: SCREEN },
        nativePixelWidth: 1125, nativePixelHeight: 2436, pointScale: 3,
        boundsWidth: 1125, boundsHeight: 2436, boundsOriginX: 0, boundsOriginY: 0,
        nativeOrientation: "rot0", currentOrientation: "rot0", primary: true };
      const raw = { requestedSimulatorUDID: UDID, bootIdentity: epoch,
        activePanel: panel, panels: [panel],
        readInterval: { startedUptime: uptime++, finishedUptime: uptime++ } };
      onRead?.(++reads, raw);
      return structuredClone(raw);
    },
    shutdown: () => {
      calls.push("shutdown");
      if (options.quarantine === false) expect(held).toBe(true);
      else expect(fs.existsSync(paths.quarantinePath)).toBe(true);
      state = "Shutdown";
    },
    readState: () => { calls.push("state"); return state; },
    boot: () => {
      calls.push("boot");
      if (options.quarantine !== false) expect(fs.existsSync(paths.quarantinePath)).toBe(true);
      epoch = NEW; state = "Booted";
    },
    withCommonLease: async (_file, action) => {
      calls.push("lease"); onLease?.();
      if (busy) throw new Error("lease busy");
      expect(held).toBe(false); held = true;
      try { return await action(); } finally { held = false; }
    },
  });
  return { directory, paths, stopPath, quarantine, stop, boundary, calls,
    setEpoch: (value: string) => { epoch = value; },
    setState: (value: string) => { state = value; },
    setBusy: (value: boolean) => { busy = value; },
    onRead: (fn: typeof onRead) => { onRead = fn; },
    onOwned: (fn: typeof onOwned) => { onOwned = fn; },
    onLease: (fn: typeof onLease) => { onLease = fn; },
    run: () => recoverInput({ udid: UDID, stopPath, paths }, boundary),
    journal: () => path.join(`${stopPath}.recovery`, fs.readdirSync(`${stopPath}.recovery`)[0]!),
  };
}

describe("AXe paths and supported records", () => {
  test("matches pinned common endpoint and respects Foundation spelling and sun_path limit", () => {
    const paths = axeRecoveryPaths("282bfc37-caa5-4c94-b70e-ccd4b635b22e",
      "/var/folders/sr/t5ddhmcd6q1gnzhx2xxydv680000gn/T/", 501);
    expect(paths.endpoint).toBe("/var/folders/sr/t5ddhmcd6q1gnzhx2xxydv680000gn/T/axe-hid-501/3fedf5e64e0c0347-c8f1808a8cb74f3d-v3.sock");
    expect(paths.leasePath).toBe(`${paths.endpoint}.lifetime.lock`);
    expect(axeRecoveryPaths(UDID, "/very/".repeat(40), 12345).directory).toBe("/tmp/axe-hid-12345");
    expect(() => axeRecoveryPaths("not-a-uuid", "/tmp")).toThrow();
  });
  test.each(["unknown schema", "wrong target", "hinge", "wrong context", "non-complete request"])("%s stays untouched", async kind => {
    const f = fixture(), record: any = f.quarantine;
    if (kind === "unknown schema") record.schemaVersion = 9;
    if (kind === "wrong target") record.simulatorUDID = SCREEN;
    if (kind === "hinge") record.hinge = {};
    if (kind === "wrong context") record.context = { ...record.context, bootIdentity: NEW };
    if (kind === "non-complete request") record.originalRequest.operation = "begin";
    write(f.paths.quarantinePath, record);
    const original = hash(f.paths.quarantinePath);
    await expect(f.run()).rejects.toThrow("quarantine");
    expect(hash(f.paths.quarantinePath)).toBe(original);
    expect(fs.existsSync(f.stopPath)).toBe(true);
    expect(f.calls).not.toContain("shutdown");
  });
  test("rejects symlink, public file, and hardlinked quarantine", () => {
    const f = fixture(), target = path.join(f.directory, "target");
    fs.renameSync(f.paths.quarantinePath, target); fs.symlinkSync(target, f.paths.quarantinePath);
    expect(() => readAxeQuarantine(f.paths, UDID)).toThrow();
    fs.unlinkSync(f.paths.quarantinePath); fs.renameSync(target, f.paths.quarantinePath);
    fs.chmodSync(f.paths.quarantinePath, 0o644);
    expect(() => readAxeQuarantine(f.paths, UDID)).toThrow();
    fs.chmodSync(f.paths.quarantinePath, 0o600); fs.linkSync(f.paths.quarantinePath, target);
    expect(() => readAxeQuarantine(f.paths, UDID)).toThrow();
  });
});

describe("recovery ordering and durable continuation", () => {
  test.each([true, false])("failed boot resumes from Shutdown without requiring a stopped guest display (quarantine=%s)", async quarantine => {
    const f = fixture({ quarantine }), digest = quarantine ? hash(f.paths.quarantinePath) : null, boot = f.boundary.boot;
    f.boundary.boot = () => { throw new Error("boot failed"); };
    await expect(f.run()).rejects.toThrow("boot failed");
    if (quarantine) expect(hash(f.paths.quarantinePath)).toBe(digest!);
    expect(fs.existsSync(f.stopPath)).toBe(true);
    expect(fs.existsSync(path.join(f.journal(), "prepared.json"))).toBe(false);
    f.boundary.boot = boot;
    const result = await f.run();
    expect(result.newIdentity.bootIdentity).toBe(NEW);
    expect(result.inputReplayed).toBe(false);
    expect(f.calls.filter(x => x === "shutdown")).toHaveLength(1);
    expect(f.calls.filter(x => x === "boot")).toHaveLength(1);
    if (quarantine) expect(hash(result.archive!)).toBe(digest!);
    else expect(result.archive).toBeNull();
  });
  test.each([true, false])("reset intent survives interruption before shutdown (quarantine=%s)", async quarantine => {
    const f = fixture({ quarantine }), shutdown = f.boundary.shutdown;
    f.boundary.shutdown = () => {
      const intent = JSON.parse(fs.readFileSync(path.join(f.journal(), "reset-intent.json"), "utf8"));
      expect(intent.before.bootIdentity).toBe(OLD);
      expect(intent.stopSHA256).toBe(hash(f.stopPath));
      expect(intent.quarantine?.sha256 ?? null).toBe(quarantine ? hash(f.paths.quarantinePath) : null);
      throw new Error("interrupted before shutdown");
    };
    await expect(f.run()).rejects.toThrow("interrupted before shutdown");
    f.boundary.shutdown = shutdown;
    await f.run();
    expect(f.calls.filter(x => x === "shutdown" || x === "boot")).toEqual(["shutdown", "boot"]);
  });
  test.each([true, false])("shutdown delivered before interruption is not repeated (quarantine=%s)", async quarantine => {
    const f = fixture({ quarantine }), shutdown = f.boundary.shutdown;
    f.boundary.shutdown = async udid => {
      await shutdown(udid);
      throw new Error("interrupted after shutdown");
    };
    await expect(f.run()).rejects.toThrow("interrupted after shutdown");
    f.boundary.shutdown = shutdown;
    await f.run();
    expect(f.calls.filter(x => x === "shutdown" || x === "boot")).toEqual(["shutdown", "boot"]);
  });
  test.each([true, false])("boot delivered before interruption resumes new epoch without another reset (quarantine=%s)", async quarantine => {
    const f = fixture({ quarantine }), boot = f.boundary.boot;
    f.boundary.boot = async udid => {
      await boot(udid);
      throw new Error("interrupted after boot");
    };
    await expect(f.run()).rejects.toThrow("interrupted after boot");
    expect(fs.existsSync(path.join(f.journal(), "prepared.json"))).toBe(false);
    f.boundary.boot = boot;
    const result = await f.run();
    expect(result.newIdentity.bootIdentity).toBe(NEW);
    expect(result.inputReplayed).toBe(false);
    expect(f.calls.filter(x => x === "shutdown" || x === "boot")).toEqual(["shutdown", "boot"]);
    const proof = JSON.parse(fs.readFileSync(path.join(f.journal(), "prepared.json"), "utf8"));
    expect(proof.before.bootIdentity).toBe(OLD);
  });
  test.each([true, false])("fresh reads interrupted before prepared proof resume without another reset (quarantine=%s)", async quarantine => {
    const f = fixture({ quarantine });
    f.onOwned(() => {
      if (f.calls.filter(x => x === "display").length === 3)
        throw new Error("interrupted before prepared proof");
    });
    await expect(f.run()).rejects.toThrow("interrupted before prepared proof");
    expect(fs.existsSync(path.join(f.journal(), "prepared.json"))).toBe(false);
    if (quarantine) expect(fs.existsSync(f.paths.quarantinePath)).toBe(true);
    f.onOwned(undefined);
    await f.run();
    expect(f.calls.filter(x => x === "shutdown" || x === "boot")).toEqual(["shutdown", "boot"]);
  });
  test("no-quarantine interrupted boot must reacquire common lease before continuation", async () => {
    const f = fixture({ quarantine: false }), boot = f.boundary.boot;
    f.boundary.boot = () => { throw new Error("boot failed"); };
    await expect(f.run()).rejects.toThrow("boot failed");
    f.boundary.boot = boot; f.setBusy(true);
    const start = f.calls.length;
    await expect(f.run()).rejects.toThrow("lease busy");
    expect(f.calls.slice(start)).toEqual(["owned", "lease"]);
    expect(fs.existsSync(f.stopPath)).toBe(true);
    f.setBusy(false);
    await f.run();
    expect(f.calls.filter(x => x === "shutdown")).toHaveLength(1);
  });
  test.each(["Booting", "Shutting Down", "Unknown"])("interrupted reset refuses unsettled state %s", async state => {
    const f = fixture(), boot = f.boundary.boot, digest = hash(f.paths.quarantinePath);
    f.boundary.boot = () => { throw new Error("boot failed"); };
    await expect(f.run()).rejects.toThrow("boot failed");
    f.boundary.boot = boot; f.setState(state);
    const start = f.calls.length;
    await expect(f.run()).rejects.toThrow("guest reset state is not settled");
    expect(f.calls.slice(start)).not.toContain("shutdown");
    expect(f.calls.slice(start)).not.toContain("boot");
    expect(hash(f.paths.quarantinePath)).toBe(digest);
    expect(fs.existsSync(f.stopPath)).toBe(true);
  });
  test("replaced quarantine before reset continuation refuses before any guest call", async () => {
    const f = fixture(), boot = f.boundary.boot;
    f.boundary.boot = () => { throw new Error("boot failed"); };
    await expect(f.run()).rejects.toThrow("boot failed");
    f.boundary.boot = boot;
    const replacement = path.join(f.directory, "replacement");
    write(replacement, f.quarantine); fs.renameSync(replacement, f.paths.quarantinePath);
    const start = f.calls.length;
    await expect(f.run()).rejects.toThrow("reset intent binding changed");
    expect(f.calls.slice(start)).toEqual(["owned"]);
    expect(fs.existsSync(f.paths.quarantinePath)).toBe(true);
    expect(fs.existsSync(f.stopPath)).toBe(true);
  });
  test.each(["null", "before", "target"])("malformed reset intent %s cannot mutate guest", async kind => {
    const f = fixture({ quarantine: false }), boot = f.boundary.boot;
    f.boundary.boot = () => { throw new Error("boot failed"); };
    await expect(f.run()).rejects.toThrow("boot failed");
    f.boundary.boot = boot;
    const file = path.join(f.journal(), "reset-intent.json");
    const intent = JSON.parse(fs.readFileSync(file, "utf8"));
    if (kind === "before") intent.before.panel = {};
    if (kind === "target") intent.udid = SCREEN;
    write(file, kind === "null" ? null : intent);
    const start = f.calls.length;
    await expect(f.run()).rejects.toThrow();
    expect(f.calls.slice(start)).toEqual(["owned", "lease"]);
    expect(fs.existsSync(f.stopPath)).toBe(true);
  });
  test("preserves quarantine through durable proof, archives exact inode, then clears stop under lease", async () => {
    const f = fixture(), original = fs.statSync(f.paths.quarantinePath), digest = hash(f.paths.quarantinePath);
    f.onRead((n) => {
      if (n === 4) {
        expect(fs.existsSync(path.join(f.journal(), "prepared.json"))).toBe(true);
        expect(hash(f.paths.quarantinePath)).toBe(digest);
      }
    });
    f.onLease(() => {
      expect(fs.existsSync(f.paths.quarantinePath)).toBe(false);
      expect(fs.existsSync(f.stopPath)).toBe(true);
    });
    const result = await f.run();
    expect(result.status).toBe("guest_epoch_reset");
    expect(result.inputReplayed).toBe(false);
    expect(result.oldCommandCompletionProved).toBe(false);
    expect(result.newIdentity.bootIdentity).toBe(NEW);
    expect(hash(result.archive!)).toBe(digest);
    expect(fs.statSync(result.archive!).ino).toBe(original.ino);
    expect(JSON.parse(fs.readFileSync(result.receiptPath, "utf8")).commonLeaseHeld).toBe(true);
    expect(fs.existsSync(f.stopPath)).toBe(false);
    expect(f.calls.filter(x => x === "shutdown" || x === "boot")).toEqual(["shutdown", "boot"]);
  });
  test("legacy quarantine without Cast stop installs a recovery-only latch", async () => {
    const f = fixture({ stop: false });
    f.onRead(() => expect(readInputStop(f.stopPath)?.command).toBe("recovery"));
    await f.run();
    expect(fs.existsSync(f.stopPath)).toBe(false);
  });
  test("busy after archive retains stop; continuation never reboots", async () => {
    const f = fixture(); f.setBusy(true);
    await expect(f.run()).rejects.toThrow("lease busy");
    expect(fs.existsSync(f.stopPath)).toBe(true);
    expect(fs.existsSync(f.paths.quarantinePath)).toBe(false);
    f.setBusy(false);
    await f.run();
    expect(f.calls.filter(x => x === "boot")).toHaveLength(1);
    expect(f.calls.filter(x => x === "shutdown")).toHaveLength(1);
  });
  test("interrupted archive link resumes with original still present", async () => {
    const f = fixture();
    f.onOwned(() => {
      if (fs.existsSync(f.paths.quarantinePath) && fs.statSync(f.paths.quarantinePath).nlink === 2)
        throw new Error("interrupted after archive link");
    });
    await expect(f.run()).rejects.toThrow("interrupted");
    expect(fs.statSync(f.paths.quarantinePath).nlink).toBe(2);
    f.onOwned(undefined);
    await f.run();
    expect(f.calls.filter(x => x === "boot")).toHaveLength(1);
  });
  test("changed guest epoch refuses prepared continuation without reboot", async () => {
    const f = fixture(); f.setBusy(true);
    await expect(f.run()).rejects.toThrow();
    f.setBusy(false); f.setEpoch("303:50:60");
    await expect(f.run()).rejects.toThrow("display changed");
    expect(fs.existsSync(f.stopPath)).toBe(true);
    expect(f.calls.filter(x => x === "boot")).toHaveLength(1);
  });
  test.each(["old boot", "changed panel", "reused observation"])("%s cannot archive quarantine", async kind => {
    const f = fixture(), digest = hash(f.paths.quarantinePath);
    f.onRead((n, raw) => {
      if (n < 2) return;
      if (kind === "old boot") raw.bootIdentity = OLD;
      if (kind === "changed panel") raw.activePanel.identity.uniqueID = REQUEST;
      if (kind === "reused observation") raw.readInterval = { startedUptime: 1, finishedUptime: 2 };
    });
    await expect(f.run()).rejects.toThrow();
    expect(hash(f.paths.quarantinePath)).toBe(digest);
    expect(fs.existsSync(f.stopPath)).toBe(true);
  });
  test("record replacement after proof preserves replacement and stop", async () => {
    const f = fixture();
    f.onRead((n) => {
      if (n === 4) {
        const replacement = path.join(f.directory, "replacement");
        write(replacement, f.quarantine); fs.renameSync(replacement, f.paths.quarantinePath);
      }
    });
    await expect(f.run()).rejects.toThrow("quarantine changed");
    expect(fs.existsSync(f.paths.quarantinePath)).toBe(true);
    expect(fs.existsSync(f.stopPath)).toBe(true);
  });
  test("unconfirmed shutdown never boots or archives", async () => {
    const f = fixture();
    f.boundary.readState = () => "Booted";
    await expect(f.run()).rejects.toThrow("shutdown is not confirmed");
    expect(f.calls).not.toContain("boot");
    expect(fs.existsSync(f.paths.quarantinePath)).toBe(true);
    expect(fs.existsSync(f.stopPath)).toBe(true);
  });
  test("replaced stop is never cleared even when its bytes match", async () => {
    const f = fixture();
    f.onRead(n => {
      if (n === 4) {
        const next = path.join(f.directory, "next-stop");
        fs.writeFileSync(next, fs.readFileSync(f.stopPath), { mode: 0o600 });
        fs.renameSync(next, f.stopPath);
      }
    });
    await expect(f.run()).rejects.toThrow("Cast stop changed");
    expect(fs.existsSync(f.stopPath)).toBe(true);
    expect(fs.existsSync(f.paths.quarantinePath)).toBe(true);
  });
  test("archive collision is not overwritten", async () => {
    const f = fixture();
    f.onRead(n => {
      if (n === 4) {
        const proof = JSON.parse(fs.readFileSync(path.join(f.journal(), "prepared.json"), "utf8"));
        write(proof.archive, { unrelated: true });
      }
    });
    await expect(f.run()).rejects.toThrow("archive collision");
    expect(fs.existsSync(f.paths.quarantinePath)).toBe(true);
    expect(fs.existsSync(f.stopPath)).toBe(true);
  });
  test("new quarantine after archive is never removed", async () => {
    const f = fixture();
    f.onLease(() => write(f.paths.quarantinePath, f.quarantine));
    await expect(f.run()).rejects.toThrow("quarantine appeared");
    expect(fs.existsSync(f.paths.quarantinePath)).toBe(true);
    expect(fs.existsSync(f.stopPath)).toBe(true);
  });
  test("final identity failure after committed proof leaves stop", async () => {
    const f = fixture();
    f.onRead((n, raw) => { if (n === 6) raw.bootIdentity = "909:90:90"; });
    await expect(f.run()).rejects.toThrow("display changed");
    expect(fs.existsSync(f.stopPath)).toBe(true);
    expect(fs.readdirSync(f.journal()).some(name => name.startsWith("verified-"))).toBe(true);
  });
  test("unknown stop without quarantine requires common lease before shutdown", async () => {
    const f = fixture({ quarantine: false }); f.setBusy(true);
    await expect(f.run()).rejects.toThrow("lease busy");
    expect(f.calls).not.toContain("shutdown");
    f.setBusy(false);
    const result = await f.run();
    expect(result.archive).toBeNull();
    expect(f.calls.indexOf("lease")).toBeLessThan(f.calls.indexOf("shutdown"));
  });
  test("no stopped work refuses without reboot", async () => {
    const f = fixture({ quarantine: false, stop: false });
    await expect(f.run()).rejects.toThrow("no stopped input");
    expect(f.calls).toEqual(["owned"]);
  });
});

describe.skipIf(process.platform !== "darwin")("actual Darwin common flock on scratch files", () => {
  test("separate opens contend and release on both success and failure", async () => {
    const file = path.join(temporary(), "common.lock");
    await withAxeInputLease(file, async () => {
      await expect(withAxeInputLease(file, async () => {}, 0)).rejects.toThrow("busy");
    });
    await expect(withAxeInputLease(file, async () => { throw new Error("callback failed"); })).rejects.toThrow("callback failed");
    let entered = false;
    await withAxeInputLease(file, async () => { entered = true; });
    expect(entered).toBe(true);
  });
  test("symlink lease fails without touching target", async () => {
    const root = temporary(), target = path.join(root, "target"), file = path.join(root, "common.lock");
    fs.writeFileSync(target, "keep", { mode: 0o600 }); fs.symlinkSync(target, file);
    await expect(withAxeInputLease(file, async () => {})).rejects.toThrow();
    expect(fs.readFileSync(target, "utf8")).toBe("keep");
  });
  test("unknown early failure can establish a missing private lease directory", async () => {
    const directory = path.join(temporary(), "axe-hid-test");
    await withAxeInputLease(path.join(directory, "common.lock"), async () => {
      expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    });
  });
});
