import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setSlowSyncSink } from "./slowSync.js";
import { afterEach, describe, expect, test } from "bun:test";
import { setKeychainLockProbeForTests } from "./keychainLock.js";
import { execFileAsync, execFileSync, refuseKeychainCallsWhileLocked, spawnSync } from "./proc.js";

// A path that cannot exist: a spawn fails ENOENT, so KEYCHAIN_LOCKED proves nothing was spawned.
const SECURITY = "/nonexistent-codecast-test/security";
const unlocked = () => [process.execPath, "-e", "process.exit(0)"];
const locked = () => [process.execPath, "-e", "process.exit(36)"];
const hung = () => [process.execPath, "-e", "for (;;) Bun.sleepSync(1000)"];
const READ = ["find-generic-password", "-s", "x", "-w"];

let fakeDir: string | undefined;
function fakeSecurity(script: string): string {
  fakeDir ??= mkdtempSync(join(tmpdir(), "keychain-command-"));
  const file = join(fakeDir, "security");
  writeFileSync(file, "#!/bin/sh\n" + script + "\n", { mode: 0o755 });
  return file;
}

afterEach(() => {
  if (fakeDir) rmSync(fakeDir, { recursive: true, force: true });
  fakeDir = undefined;
  setSlowSyncSink(null);
  refuseKeychainCallsWhileLocked(false);
  setKeychainLockProbeForTests(null);
});

describe("keychain calls while the login keychain is locked", () => {
  test("an unattended process skips them without spawning", async () => {
    refuseKeychainCallsWhileLocked();
    setKeychainLockProbeForTests(locked);
    expect(() => execFileSync(SECURITY, READ)).toThrow(expect.objectContaining({ code: "KEYCHAIN_LOCKED" }));
    await expect(execFileAsync(SECURITY, READ)).rejects.toMatchObject({ code: "KEYCHAIN_LOCKED" });
    expect(spawnSync(SECURITY, READ, { encoding: "utf8" })).toMatchObject({ status: null, error: { code: "KEYCHAIN_LOCKED" } });
  });

  test("they run once it is unlocked, and other commands are untouched", async () => {
    refuseKeychainCallsWhileLocked();
    setKeychainLockProbeForTests(unlocked);
    await expect(execFileAsync(SECURITY, READ)).rejects.toMatchObject({ code: "ENOENT" });
    setKeychainLockProbeForTests(locked);
    expect(() => execFileSync("/nonexistent-codecast-test/git", ["status"])).toThrow(expect.objectContaining({ code: "ENOENT" }));
  });

  test("a command a person runs still reaches the keychain (and its prompt)", async () => {
    setKeychainLockProbeForTests(locked);
    await expect(execFileAsync(SECURITY, READ)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.if(process.platform === "darwin")("the real probe reads the lock state without prompting", () => {
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "main.ts"), "_worker", "keychain-status"], {
      timeout: 2000, killSignal: "SIGKILL",
    });
    expect([0, 36]).toContain(child.exitCode);
  });
});

test("a stalled status check leaves the loop free and refuses the whole burst", async () => {
  refuseKeychainCallsWhileLocked();
  const logs: string[] = [];
  setSlowSyncSink(line => logs.push(line));
  let probes = 0;
  let stalled = true;
  setKeychainLockProbeForTests(() => {
    probes++;
    return stalled ? hung() : unlocked();
  });
  let ticked = false;
  setTimeout(() => { ticked = true; }, 10);
  const started = performance.now();
  const first = execFileAsync(SECURITY, READ).catch(error => error.code);
  expect(performance.now() - started).toBeLessThan(200);
  const burst = Array.from({ length: 100 }, () => execFileAsync(SECURITY, READ).catch(error => error.code));
  expect(await first).toBe("KEYCHAIN_LOCKED");
  expect(ticked).toBe(true);
  expect(await Promise.all(burst)).toEqual(Array(100).fill("KEYCHAIN_LOCKED"));
  expect(spawnSync(SECURITY, READ).error).toMatchObject({ code: "KEYCHAIN_LOCKED" });
  expect(probes).toBe(1);
  expect(logs).toHaveLength(1);
  stalled = false;
  await Bun.sleep(1100);
  if (process.platform === "win32") {
    await expect(execFileAsync(SECURITY, READ)).rejects.toMatchObject({ code: "ENOENT" });
  } else {
    expect((await execFileAsync(fakeSecurity("echo recovered"), READ)).stdout).toBe("recovered\n");
  }
  expect(probes).toBe(2);
  expect(logs).toHaveLength(2);
  expect(logs[1]).toContain("Resuming");
}, 20_000);

test("a cold synchronous check also stops waiting and backs off", () => {
  refuseKeychainCallsWhileLocked();
  let probes = 0;
  setKeychainLockProbeForTests(() => {
    probes++;
    return hung();
  });
  const started = performance.now();
  for (let i = 0; i < 10; i++) {
    expect(() => execFileSync(SECURITY, READ)).toThrow(expect.objectContaining({ code: "KEYCHAIN_LOCKED" }));
  }
  expect(performance.now() - started).toBeLessThan(1000);
  expect(probes).toBe(1);
});

test.skipIf(process.platform === "win32")("the service can stop answering after the check", async () => {
  refuseKeychainCallsWhileLocked();
  setKeychainLockProbeForTests(unlocked);
  const security = fakeSecurity("exec /bin/sleep 5");
  expect(spawnSync(security, READ).error).toMatchObject({ code: "ETIMEDOUT" });
  await expect(execFileAsync(security, READ, { timeout: 50 })).rejects.toMatchObject({ killed: true });
  fakeSecurity("echo ready");
  expect(execFileSync(security, READ, { encoding: "utf8" })).toBe("ready\n");
  expect((await execFileAsync(security, READ)).stdout).toBe("ready\n");
});

test.skipIf(process.platform === "win32")("a slow unlocked answer admits async reads despite a sync timeout", async () => {
  refuseKeychainCallsWhileLocked();
  const security = fakeSecurity("echo ready");
  let probes = 0;
  setKeychainLockProbeForTests(() => {
    probes++;
    return [process.execPath, "-e", "Bun.sleepSync(2000); process.exit(0)"];
  });
  expect(spawnSync(security, READ).error).toMatchObject({ code: "KEYCHAIN_LOCKED" });
  const reads = await Promise.all([execFileAsync(security, READ), execFileAsync(security, READ)]);
  expect(reads.map(r => r.stdout)).toEqual(["ready\n", "ready\n"]);
  expect(probes).toBe(2);
}, 15_000);
