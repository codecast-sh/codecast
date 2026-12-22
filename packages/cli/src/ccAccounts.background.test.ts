import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as proc from "./proc.js";
import { refreshActiveCredential, refreshProfileCredential, accountLaunchFilePath, activeAccountIdentity, activeAccountSummary, deleteProfileStoreAsync, ensureProfileStoreAsync, getAccountsHeartbeatPayload, getAccountsHeartbeatPayloadAsync, invalidateAccountsCache, profileStoreDir, writeProfileStoreCredentials } from "./ccAccounts.js";

let root: string;
let savedEnv: Record<string, string | undefined>;
const spies: Array<{ mockRestore(): void }> = [];
const credentials = JSON.stringify({ claudeAiOauth: { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: Date.now() + 3_600_000 } });
const snapshot = JSON.stringify({ credentials: JSON.parse(credentials), oauthAccount: { accountUuid: "test-user" }, saved_at: 1 });
const index = () => path.join(root, "cc-accounts.json");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-background-"));
  savedEnv = { HOME: process.env.HOME, CODECAST_DIR: process.env.CODECAST_DIR, CC_ACCOUNTS_FORCE_FILE: process.env.CC_ACCOUNTS_FORCE_FILE };
  process.env.HOME = root;
  process.env.CODECAST_DIR = root;
  process.env.CC_ACCOUNTS_FORCE_FILE = "1";
  fs.mkdirSync(path.join(root, "cc-accounts"));
  fs.writeFileSync(index(), JSON.stringify({ profiles: { test: { uuid: "test-user", saved_at: 1 } } }));
  fs.writeFileSync(path.join(root, "cc-accounts", "test.json"), snapshot);
  invalidateAccountsCache();
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
  invalidateAccountsCache();
});

test("asynchronous account inventory preserves payloads and sees metadata changes", async () => {
  fs.writeFileSync(path.join(root, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "test@example.com", accountUuid: "test-user" } }));
  expect(await getAccountsHeartbeatPayloadAsync()).toEqual(getAccountsHeartbeatPayload());
  fs.writeFileSync(index(), JSON.stringify({ profiles: { test: { uuid: "test-user", email: "test@example.com", saved_at: 2 }, second: { saved_at: 1 } } }));
  const result = await getAccountsHeartbeatPayloadAsync();
  expect(result?.profiles.map(p => p.name)).toEqual(["second", "test"]);
  expect(result).toEqual(getAccountsHeartbeatPayload());
});

test.skipIf(process.platform !== "darwin")("cold account inventory coalesces slow Keychain reads and keeps timers running", async () => {
  process.env.CC_ACCOUNTS_FORCE_FILE = "0";
  const sync = spyOn(proc, "execFileSync").mockImplementation(() => { throw new Error("synchronous Keychain call"); });
  const reads = spyOn(proc, "keychainReadAsync").mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    return credentials;
  });
  spies.push(sync, reads);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  try {
    const values = await Promise.all(Array.from({ length: 20 }, () => getAccountsHeartbeatPayloadAsync()));
    expect(values[0]?.profiles[0]?.name).toBe("test");
    expect(values.every(value => value === values[0])).toBe(true);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(ticks).toBeGreaterThan(0);
    activeAccountSummary(credentials);
    activeAccountIdentity(credentials);
    expect(sync).not.toHaveBeenCalled();
    invalidateAccountsCache();
    await getAccountsHeartbeatPayloadAsync();
    expect(reads).toHaveBeenCalledTimes(2);
  } finally {
    clearInterval(timer);
  }
});

test("background file stores provision, stay ready, and delete with private permissions", async () => {
  expect(await ensureProfileStoreAsync("test")).toBe("provisioned");
  expect(await ensureProfileStoreAsync("test")).toBe("ready");
  const file = path.join(profileStoreDir("test"), ".credentials.json");
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(JSON.parse(credentials));
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.statSync(accountLaunchFilePath("test")).mode & 0o777).toBe(0o600);
  expect(await deleteProfileStoreAsync("test")).toBe(true);
  expect(fs.existsSync(file)).toBe(false);
  expect(fs.existsSync(accountLaunchFilePath("test"))).toBe(false);
});

test("invalid snapshots and missing or expired profiles never provision", async () => {
  expect(await ensureProfileStoreAsync("absent")).toBe("unusable");
  fs.writeFileSync(path.join(root, "cc-accounts", "test.json"), "{}");
  expect(await ensureProfileStoreAsync("test")).toBe("unusable");
  fs.writeFileSync(index(), JSON.stringify({ profiles: { test: { login_expired_at: Date.now() } } }));
  expect(await ensureProfileStoreAsync("test")).toBe("login_expired");
  expect(fs.existsSync(profileStoreDir("test"))).toBe(false);
});

test("a profile expiring during asynchronous reads is not provisioned", async () => {
  const original = fs.promises.readFile;
  const reads = spyOn(fs.promises, "readFile").mockImplementation(((file: unknown, ...args: unknown[]) => {
    if (String(file).endsWith("/cc-accounts/test.json")) {
      fs.writeFileSync(index(), JSON.stringify({ profiles: { test: { uuid: "test-user", saved_at: 1, login_expired_at: Date.now() } } }));
    }
    return (original as any)(file, ...args);
  }) as any);
  spies.push(reads);
  expect(await ensureProfileStoreAsync("test")).toBe("login_expired");
  expect(fs.existsSync(profileStoreDir("test"))).toBe(false);
});

test.skipIf(process.platform !== "darwin")("slow Keychain reads yield and never spawn synchronously", async () => {
  writeProfileStoreCredentials("test", credentials);
  process.env.CC_ACCOUNTS_FORCE_FILE = "0";
  const sync = spyOn(proc, "execFileSync").mockImplementation(() => { throw new Error("synchronous Keychain call"); });
  const reads = spyOn(proc, "keychainReadAsync").mockImplementation(async args => {
    await new Promise(resolve => setTimeout(resolve, 30));
    return args.includes("codecast-cc-account-test") ? snapshot : credentials;
  });
  spies.push(sync, reads);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  try {
    expect(await ensureProfileStoreAsync("test")).toBe("ready");
    expect(ticks).toBeGreaterThan(0);
    expect(sync).not.toHaveBeenCalled();
  } finally {
    clearInterval(timer);
  }
});

test.skipIf(process.platform !== "darwin")("Keychain provisioning and deletion use bounded asynchronous commands", async () => {
  process.env.CC_ACCOUNTS_FORCE_FILE = "0";
  const sync = spyOn(proc, "execFileSync").mockImplementation(() => { throw new Error("synchronous Keychain call"); });
  const reads = spyOn(proc, "keychainReadAsync").mockImplementation(async args => {
    if (args.includes("codecast-cc-account-test")) return snapshot;
    throw Object.assign(new Error("item not found"), { code: 44 });
  });
  const commands = spyOn(proc, "execFileAsync").mockImplementation((async () => ({ stdout: "test-user\n", stderr: "" })) as any);
  spies.push(sync, reads, commands);
  expect(await ensureProfileStoreAsync("test")).toBe("provisioned");
  expect(await deleteProfileStoreAsync("test")).toBe(true);
  expect(sync).not.toHaveBeenCalled();
  expect(commands.mock.calls.map(call => call[1]?.[0])).toEqual(["-un", "add-generic-password", "delete-generic-password"]);
  expect(commands.mock.calls.slice(1).every(call => call[0] === "/usr/bin/security")).toBe(true);
  expect(commands.mock.calls.every(call => (call[2] as any).timeout === 30_000)).toBe(true);
});

test.skipIf(process.platform !== "darwin")("a Keychain timeout never overwrites an unreadable store", async () => {
  process.env.CC_ACCOUNTS_FORCE_FILE = "0";
  const reads = spyOn(proc, "keychainReadAsync").mockImplementation(async args => {
    if (args.includes("codecast-cc-account-test")) return snapshot;
    throw Object.assign(new Error("Keychain timed out"), { code: "ETIMEDOUT" });
  });
  const commands = spyOn(proc, "execFileAsync");
  spies.push(reads, commands);
  await expect(ensureProfileStoreAsync("test")).rejects.toThrow("Keychain timed out");
  expect(commands).not.toHaveBeenCalled();
  expect(fs.existsSync(accountLaunchFilePath("test"))).toBe(false);
});

test.skipIf(process.platform !== "darwin")("a slow unlocked keychain saves a rotated profile in both stores", async () => {
  const { setKeychainLockProbeForTests } = await import("./keychainLock.js");
  process.env.CC_ACCOUNTS_FORCE_FILE = "0";
  const security = path.join(root, "security");
  fs.writeFileSync(security, '#!/bin/sh\nprintf "%s" "$8" > "$HOME/$6"\n', { mode: 0o755 });
  const run = proc.execFileAsync;
  spies.push(spyOn(proc, "execFileSync").mockImplementation(() => { throw new Error("unexpected sync write"); }));
  spies.push(spyOn(proc, "keychainReadAsync").mockImplementation(async args =>
    args.includes("codecast-cc-account-test") ? snapshot : credentials));
  spies.push(spyOn(proc, "execFileAsync").mockImplementation(((file: string, args: string[], options: any) =>
    run(path.basename(file) === "security" ? security : file, args, options)) as typeof run));
  let exchanges = 0;
  const fetchImpl = (async () => {
    exchanges++;
    return Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 });
  }) as unknown as typeof fetch;
  proc.refuseKeychainCallsWhileLocked();
  setKeychainLockProbeForTests(() => [process.execPath, "-e", "Bun.sleepSync(2000); process.exit(0)"]);
  try {
    expect((await refreshProfileCredential("test", { fetchImpl })).refreshed).toBe(true);
    expect(exchanges).toBe(1);
    const read = (file: string) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
    expect(read("codecast-cc-account-test").credentials.claudeAiOauth.refreshToken).toBe("new-refresh");
    const store = fs.readdirSync(root).find(file => file.startsWith("Claude Code-credentials-"));
    expect(read(store!).claudeAiOauth.refreshToken).toBe("new-refresh");
  } finally {
    proc.refuseKeychainCallsWhileLocked(false);
    setKeychainLockProbeForTests(null);
  }
}, 30_000);

test.skipIf(process.platform !== "darwin")("a refresh waits for account metadata and retries a failed save without another exchange", async () => {
  process.env.CC_ACCOUNTS_FORCE_FILE = "0";
  let lookupFails = true;
  let exchanges = 0;
  const fetchImpl = (async () => {
    exchanges++;
    return Response.json({ access_token: "renewed", refresh_token: "replacement", expires_in: 3600 });
  }) as unknown as typeof fetch;
  const sync = spyOn(proc, "execFileSync").mockImplementation(() => { throw new Error("unexpected sync read"); });
  const reads = spyOn(proc, "keychainReadAsync").mockImplementation(async args => {
    if (args.includes("-w")) return credentials;
    if (lookupFails) throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    return '"acct"<blob>="original-owner"';
  });
  const writes: string[][] = [];
  const save = spyOn(proc, "execFileAsync").mockImplementation((async (_file: string, args: string[]) => {
    writes.push(args);
    if (writes.length === 1) throw new Error("unavailable");
    return { stdout: "", stderr: "" };
  }) as any);
  spies.push(sync, reads, save);
  expect((await refreshActiveCredential({ fetchImpl })).refreshed).toBe(false);
  expect(exchanges).toBe(0);
  lookupFails = false;
  expect(await refreshActiveCredential({ fetchImpl })).toMatchObject({ refreshed: false, dead: false });
  expect((await refreshActiveCredential({ fetchImpl })).refreshed).toBe(true);
  expect(exchanges).toBe(1);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[1]![3]).toBe("original-owner");
  expect(JSON.parse(writes[1]![7]!).claudeAiOauth.refreshToken).toBe("replacement");
  expect(sync).not.toHaveBeenCalled();
});

test("a partial profile save retries the launch store without spending the new token", async () => {
  let exchanges = 0;
  const fetchImpl = (async () => {
    exchanges++;
    return Response.json({ access_token: "renewed", refresh_token: "replacement", expires_in: 7200 });
  }) as unknown as typeof fetch;
  const store = profileStoreDir("test");
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(store, "blocks mkdir");
  expect(await refreshProfileCredential("test", { fetchImpl })).toMatchObject({ refreshed: false, dead: false });
  const saved = JSON.parse(fs.readFileSync(path.join(root, "cc-accounts", "test.json"), "utf8"));
  expect(saved.credentials.claudeAiOauth.refreshToken).toBe("replacement");
  fs.unlinkSync(store);
  expect((await refreshProfileCredential("test", { fetchImpl })).refreshed).toBe(true);
  expect(exchanges).toBe(1);
  expect(JSON.parse(fs.readFileSync(path.join(store, ".credentials.json"), "utf8"))).toEqual(saved.credentials);
});
