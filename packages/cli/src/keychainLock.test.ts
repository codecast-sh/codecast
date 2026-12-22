import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadScaledMs } from "./test-helpers/machineLoad.js";
import { setSlowSyncSink } from "./slowSync.js";
import { afterEach, describe, expect, test } from "bun:test";
import { setKeychainLockProbeForTests } from "./keychainLock.js";
import { execFileAsync, execFileSync, refuseKeychainCallsWhileLocked, spawnSync } from "./proc.js";

// A path that cannot exist: a spawn fails ENOENT, so KEYCHAIN_LOCKED proves nothing was spawned.
const SECURITY = "/nonexistent-codecast-test/security";
const unlocked = () => process.platform === "win32" ? [process.execPath, "-e", "process.exit(0)"] : ["/bin/echo"];
const locked = () => [process.execPath, "-e", "process.exit(36)"];
const hung = () => [process.execPath, "-e", "for (;;) Bun.sleepSync(1000)"];
const READ = ["find-generic-password", "-s", "x", "-w"];

let fakeDir: string | undefined;
// On a Mac a link avoids starting a shell inside the 500 ms synchronous command budget. Linux gets a script: there
// echo and sleep can be one program that goes by the name it is called with, and refuses "security" (Ubuntu 26.04).
function fakeSecurity(target = "/bin/echo"): string {
  fakeDir ??= mkdtempSync(join(tmpdir(), "keychain-command-"));
  const file = join(fakeDir, "security");
  rmSync(file, { force: true });
  if (process.platform === "darwin") symlinkSync(target, file);
  else writeFileSync(file, `#!/bin/sh\nexec ${target} "$@"\n`, { mode: 0o755 });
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
    expect((await execFileAsync(fakeSecurity(), READ)).stdout).toBe(READ.join(" ") + "\n");
  }
  expect(probes).toBe(2);
  expect(logs).toHaveLength(2);
  expect(logs[1]).toContain("Resuming");
}, loadScaledMs(20_000));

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
  const security = fakeSecurity("/bin/sleep");
  expect(spawnSync(security, ["5"]).error).toMatchObject({ code: "ETIMEDOUT" });
  // Bun can report killed=false when the timeout signal wins the exit race.
  await expect(execFileAsync(security, ["5"], { timeout: 50 })).rejects.toMatchObject({ signal: "SIGTERM" });
  fakeSecurity();
  expect(execFileSync(security, READ, { encoding: "utf8" })).toBe(READ.join(" ") + "\n");
  expect((await execFileAsync(security, READ)).stdout).toBe(READ.join(" ") + "\n");
});

test.skipIf(process.platform === "win32")("a slow unlocked answer admits async reads despite a sync timeout", async () => {
  refuseKeychainCallsWhileLocked();
  const security = fakeSecurity();
  let probes = 0;
  setKeychainLockProbeForTests(() => {
    probes++;
    return [process.execPath, "-e", "Bun.sleepSync(2000); process.exit(0)"];
  });
  expect(spawnSync(security, READ).error).toMatchObject({ code: "KEYCHAIN_LOCKED" });
  const reads = await Promise.all([execFileAsync(security, READ), execFileAsync(security, READ)]);
  expect(reads.map(r => r.stdout)).toEqual(Array(2).fill(READ.join(" ") + "\n"));
  expect(probes).toBe(2);
}, 15_000);
