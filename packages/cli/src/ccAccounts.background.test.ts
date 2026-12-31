import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { functionBlock } from "./test-helpers/sourceRegion.js";
import * as proc from "./proc.js";
import { refreshActiveCredential, refreshProfileCredential, accountLaunchFilePath, activeAccountIdentity, activeAccountSummary, deleteProfileStoreAsync, ensureProfileStoreAsync, getAccountsHeartbeatPayload, getAccountsHeartbeatPayloadAsync, invalidateAccountsCache, profileStoreDir, writeProfileStoreCredentials } from "./ccAccounts.js";
import { trackSwitchQueue, untrackSwitchQueue, waitingForRestart } from "./ccFleetState.js";

let root: string;
let savedEnv: Record<string, string | undefined>;
const spies: Array<{ mockRestore(): void }> = [];
const credentials = JSON.stringify({ claudeAiOauth: { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: Date.now() + 3_600_000 } });
const snapshot = JSON.stringify({ credentials: JSON.parse(credentials), oauthAccount: { accountUuid: "test-user" }, saved_at: 1 });
const index = () => path.join(root, "cc-accounts.json");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-background-"));
  savedEnv = { CODECAST_CC_FLEET: process.env.CODECAST_CC_FLEET, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, HOME: process.env.HOME, CODECAST_DIR: process.env.CODECAST_DIR, CC_ACCOUNTS_FORCE_FILE: process.env.CC_ACCOUNTS_FORCE_FILE };
  delete process.env.CLAUDE_CONFIG_DIR;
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

test("a restart queue reports beside the account inventory, never inside it", async () => {
  fs.writeFileSync(index(), JSON.stringify({ profiles: { test: { saved_at: 1 } } }));
  const queue = { waiting: ["a", "b"] };
  trackSwitchQueue(queue);
  try {
    expect(await getAccountsHeartbeatPayloadAsync()).not.toHaveProperty("waiting_for_restart");
    expect(waitingForRestart()).toEqual(["a", "b"]);
    const beat = functionBlock(fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf8"), "sendHeartbeat").text;
    expect(beat).toContain("\n        waiting_for_restart: waitingForRestart(),");
    queue.waiting = [];
    expect(waitingForRestart()).toEqual([]);
  } finally {
    untrackSwitchQueue(queue);
  }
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

function fakeLogins(slow?: "snapshot" | "delete") {
  process.env.CC_ACCOUNTS_FORCE_FILE = "0";
  process.env.CODECAST_CC_FLEET = "0";
  fs.writeFileSync(path.join(root, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "test-user" } }));
  fs.writeFileSync(index(), JSON.stringify({ profiles: { test: { uuid: "test-user" }, other: { uuid: "other-user" } } }));
  const other = { claudeAiOauth: { accessToken: "other", refreshToken: "other-refresh", expiresAt: Date.now() + 3600000 } };
  const active = "Claude Code-credentials";
  const items = new Map([
    [active, credentials],
    ["codecast-cc-account-test", snapshot],
    ["codecast-cc-account-other", JSON.stringify({ credentials: other, oauthAccount: { accountUuid: "other-user" }, saved_at: 1 })],
  ]);
  const run = proc.execFileAsync;
  const security = path.join(root, "security");
  if (slow === "snapshot") fs.writeFileSync(security, '#!/bin/sh\n/bin/sleep 2\nprintf "%s" "$8" > "$HOME/saved"\n', { mode: 0o755 });
  // Only the slow removal test needs the real process gate and its status probe.
  if (slow === "delete") fs.symlinkSync("/usr/bin/true", security);
  const refuseDelete = new Set<string>();
  const state = { refuseDelete, unavailable: false, failRead: "", rotate: "", pending: 0, peak: 0, failWrite: "", writes: [] as string[], items, active };
  spies.push(spyOn(proc, "execFileSync").mockImplementation(() => { throw new Error("sync keychain call"); }));
  spies.push(spyOn(proc, "keychainReadAsync").mockImplementation(async args => {
    state.peak = Math.max(state.peak, ++state.pending);
    await Promise.resolve();
    state.pending--;
    if (args[2] === state.failRead) throw Object.assign(new Error("inaccessible"), { code: 36 });
    if (state.unavailable) throw Object.assign(new Error("unavailable"), { code: "KEYCHAIN_LOCKED" });
    const value = items.get(args[2]!);
    if (!value) throw Object.assign(new Error("missing"), { code: 44 });
    return args.includes("-w") ? value : '"acct"<blob>="test-owner"';
  }));
  spies.push(spyOn(proc, "execFileAsync").mockImplementation((async (file: string, args: string[], options: any) => {
    if (file === "/usr/bin/id") return { stdout: "test-owner\n" };
    if (args[0] === "delete-generic-password") {
      if (slow === "delete") await run(security, args, options);
      const key = args[2]!;
      if (!items.has(key)) throw Object.assign(new Error("missing"), { code: 44 });
      if (refuseDelete.has(key)) throw Object.assign(new Error("inaccessible"), { code: 36 });
      items.delete(key);
      return { stdout: "" };
    }
    const service = args[5]!;
    if (state.failWrite === service) throw new Error("unavailable");
    if (slow === "snapshot" && service === "codecast-cc-account-test") await run(security, args, options);
    if (state.rotate && service === "codecast-cc-account-test") items.set(active, state.rotate);
    state.writes.push(service);
    items.set(service, args[7]!);
    return { stdout: "" };
  }) as any));
  return state;
}

test.if(process.platform === "darwin")("a refused read never expires saved logins", async () => {
  const { refreshUsageSnapshots } = await import("./ccUsagePoll.js");
  const state = fakeLogins();
  state.unavailable = true;
  const result = await refreshUsageSnapshots({ fetchImpl: (async () => Response.json({})) as unknown as typeof fetch });
  expect(result.expired).toEqual([]);
  expect(fs.readFileSync(index(), "utf8")).not.toContain("login_expired_at");
  state.unavailable = false;
  const next = await refreshUsageSnapshots({ fetchImpl: (async () => Response.json({})) as unknown as typeof fetch });
  expect(next.probed).toContain("other");
});

test.if(process.platform === "darwin")("a switch saves the outgoing login before replacing it", async () => {
  const { switchFleetTo } = await import("./ccAccounts.js");
  const state = fakeLogins("snapshot");
  state.failWrite = "codecast-cc-account-test";
  await expect(switchFleetTo("other")).rejects.toThrow(/write/);
  expect(state.items.get(state.active)).toBe(credentials);
  state.failWrite = "";
  expect(await switchFleetTo("other")).toMatchObject({ from: "test", to: "other" });
  expect(JSON.parse(fs.readFileSync(path.join(root, "saved"), "utf8")).credentials).toEqual(JSON.parse(credentials));
  expect(state.writes[0]).toBe("codecast-cc-account-test");
  expect(state.writes.at(-1)).toBe(state.active);
  expect(JSON.parse(state.items.get(state.active)!).claudeAiOauth.accessToken).toBe("other");
}, 15_000);

test.if(process.platform === "darwin")("browser sign-in saves the verified store asynchronously", async () => {
  const { adoptProfileStoreCredential, profileStoreKeychainService } = await import("./ccAccounts.js");
  const state = fakeLogins();
  state.items.set(profileStoreKeychainService(profileStoreDir("test")), credentials);
  const fetchImpl = (async () => Response.json({ account: { uuid: "test-user" } })) as unknown as typeof fetch;
  await adoptProfileStoreCredential("test", { fetchImpl });
  expect(state.writes).toContain("codecast-cc-account-test");
});

test.if(process.platform === "darwin")("a live rotation retries the active item even after its snapshot succeeded", async () => {
  const { syncActiveProfileStore, profileStoreKeychainService } = await import("./ccAccounts.js");
  const state = fakeLogins();
  const rotated = JSON.stringify({ claudeAiOauth: { accessToken: "rotated", refreshToken: "new", expiresAt: Date.now() + 7200000 } });
  state.items.set(profileStoreKeychainService(profileStoreDir("test")), rotated);
  state.failWrite = state.active;
  await expect(syncActiveProfileStore("test")).rejects.toThrow(/write/);
  expect(JSON.parse(state.items.get("codecast-cc-account-test")!).credentials).toEqual(JSON.parse(rotated));
  expect(state.items.get(state.active)).toBe(credentials);
  state.failWrite = "";
  expect(await syncActiveProfileStore("test")).toBe(true);
  expect(state.items.get(state.active)).toBe(rotated);
  expect(await syncActiveProfileStore("test")).toBe(false);
});

function addThirdProfile() {
  const data = JSON.parse(fs.readFileSync(index(), "utf8"));
  data.profiles.third = { uuid: "third-user" };
  fs.writeFileSync(index(), JSON.stringify(data));
  return "codecast-cc-account-third";
}

test.if(process.platform === "darwin")("a duplicate protects the outgoing login without allowing a duplicate save", async () => {
  const { switchFleetTo, snapshotActiveCredential } = await import("./ccAccounts.js");
  const state = fakeLogins();
  const third = addThirdProfile();
  state.items.set(third, snapshot.replace("test-refresh", "spent"));
  await expect(switchFleetTo("other")).rejects.toThrow(/Refusing to save/);
  expect(state.items.get(state.active)).toBe(credentials);
  state.items.set(third, snapshot);
  await expect(snapshotActiveCredential("test", credentials)).rejects.toThrow(/Refusing to save/);
  expect(await switchFleetTo("other")).toMatchObject({ from: null, to: "other" });
  expect(state.writes).toEqual([state.active]);
});

test.if(process.platform === "darwin")("a switch checks unrelated profiles together and preserves a rotation during save", async () => {
  const { switchFleetTo } = await import("./ccAccounts.js");
  const state = fakeLogins();
  state.failRead = addThirdProfile();
  state.rotate = credentials.replace("test-refresh", "rotated").replace("test-access", "new-access");
  expect(await switchFleetTo("other")).toMatchObject({ from: "test", to: "other" });
  expect(state.peak).toBeGreaterThan(1);
  expect(JSON.parse(state.items.get("codecast-cc-account-test")!).credentials).toEqual(JSON.parse(state.rotate));
});

test.if(process.platform === "darwin")("removal waits for a slow keychain and keeps the index until both items are gone", async () => {
  const { deleteProfile, profileStoreKeychainService } = await import("./ccAccounts.js");
  const { setKeychainLockProbeForTests } = await import("./keychainLock.js");
  const { items, refuseDelete } = fakeLogins("delete");
  const services = ["codecast-cc-account-other", profileStoreKeychainService(profileStoreDir("other"))];
  items.set(services[1]!, credentials);
  proc.refuseKeychainCallsWhileLocked();
  setKeychainLockProbeForTests(() => [process.execPath, "-e", "Bun.sleepSync(2000); process.exit(0)"]);
  try {
    for (const service of [services[1]!, services[0]!]) {
      refuseDelete.add(service);
      await expect(deleteProfile("other")).rejects.toThrow();
      expect(JSON.parse(fs.readFileSync(index(), "utf8")).profiles.other).toBeDefined();
      expect(items.has(service)).toBe(true);
      refuseDelete.delete(service);
    }
    await deleteProfile("other");
    expect(JSON.parse(fs.readFileSync(index(), "utf8")).profiles.other).toBeUndefined();
    for (const service of services) expect(items.has(service)).toBe(false);
  } finally {
    proc.refuseKeychainCallsWhileLocked(false);
    setKeychainLockProbeForTests(null);
  }
}, 30_000);

test.if(process.platform === "darwin")("an unreadable live profile does not block another snapshot or the active login", async () => {
  const { absorbProfileStore, syncActiveProfileStore, profileStoreKeychainService } = await import("./ccAccounts.js");
  const state = fakeLogins();
  state.failRead = "codecast-cc-account-other";
  const rotated = JSON.stringify({ claudeAiOauth: { accessToken: "rotated", refreshToken: "new", expiresAt: Date.now() + 7200000 } });
  state.items.set(profileStoreKeychainService(profileStoreDir("test")), rotated);
  const logs: string[] = [];
  const deps = {
    absorbProfileStore, syncActiveProfileStore,
    activeProfileName: () => "test",
    liveClaudeProfiles: () => ["other", "test"],
    liveClaudeSessions: () => [{ account: "test" }],
    log: (line: string) => logs.push(line),
    pushCredentialToRemoteHosts: async () => {},
  };
  const absorb = daemonStoreFunction("absorbProfileStores", deps);
  await absorb();
  expect(logs.some(line => line.includes("other"))).toBe(true);
  expect(logs.some(line => line.includes("absorbed") && line.includes("test"))).toBe(true);
  expect(JSON.parse(state.items.get("codecast-cc-account-test")!).credentials).toEqual(JSON.parse(rotated));
  expect(state.items.get(state.active)).toBe(rotated);
});

function daemonStoreFunction(name: string, deps: Record<string, unknown>) {
  const source = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(functionBlock(source, name).text);
  return new Function(...Object.keys(deps), `${code}; return ${name};`)(...Object.values(deps));
}

async function refuseFirstStoreDelete() {
  const { profileStoreKeychainService, writeProfileStoreCredentialsAsync } = await import("./ccAccounts.js");
  const { items, refuseDelete } = fakeLogins();
  const names = ["test", "other"];
  for (const name of names) await writeProfileStoreCredentialsAsync(name, credentials);
  const services = names.map(name => profileStoreKeychainService(profileStoreDir(name)));
  refuseDelete.add(services[0]!);
  return { items, services };
}

test.if(process.platform === "darwin")("unsupported stores lose all launch files even if the first delete is refused", async () => {
  const { readProfileIndex } = await import("./ccAccounts.js");
  const { items, services } = await refuseFirstStoreDelete();
  const logs: string[] = [];
  const ensure = daemonStoreFunction("ensureProfileStores", {
    readProfileIndex, deleteProfileStoreAsync, profileStoresInFlight: false, secureStorageSupport: null,
    isRemoteDevice: () => false, checkSecureStorageSupport: async () => "unsupported",
    storeBeatAction: () => "delete", log: (line: string) => logs.push(line),
  });
  await ensure("heartbeat");
  expect(services.map(service => items.has(service))).toEqual([true, false]);
  expect(logs.some(line => line.includes("test"))).toBe(true);
  for (const name of ["test", "other"]) {
    expect(fs.existsSync(accountLaunchFilePath(name))).toBe(false);
    expect(fs.existsSync(profileStoreDir(name))).toBe(false);
  }
});

test.if(process.platform === "darwin")("wrong browser login cannot launch and names the mismatch after a refused delete", async () => {
  const { adoptProfileStoreCredential } = await import("./ccAccounts.js");
  await refuseFirstStoreDelete();
  const fetchImpl = (async () => Response.json({ account: { uuid: "wrong", email: "wrong@example.com" } })) as unknown as typeof fetch;
  await expect(adoptProfileStoreCredential("test", { fetchImpl })).rejects.toThrow(/signed into wrong@example.com, not test/);
  expect(fs.existsSync(accountLaunchFilePath("test"))).toBe(false);
  expect(fs.existsSync(profileStoreDir("test"))).toBe(false);
});

test.if(process.platform === "darwin")("verify keeps the recovered login and repairs later profiles after refused deletes", async () => {
  const { repairProfileIdentities, readProfileIndex, profileStoreKeychainService, writeProfileStoreCredentialsAsync } = await import("./ccAccounts.js");
  const { items, refuseDelete } = fakeLogins();
  const profiles = {
    test: { uuid: "test-user" }, other: { uuid: "other-user" }, home: { uuid: "home-user", login_expired_at: 1 },
    denied: { uuid: "denied-user" }, duplicate: { uuid: "duplicate-user" },
  };
  fs.writeFileSync(index(), JSON.stringify({ profiles }));
  const snapshotKey = (name: string) => "codecast-cc-account-" + name;
  const storeKey = (name: string) => profileStoreKeychainService(profileStoreDir(name));
  const names = ["other", "denied", "duplicate"];
  for (const name of names) {
    if (name !== "other") items.set(snapshotKey(name), snapshot);
    await writeProfileStoreCredentialsAsync(name, JSON.stringify(JSON.parse(items.get(snapshotKey(name))!).credentials));
  }
  refuseDelete.add(storeKey("other"));
  refuseDelete.add(snapshotKey("denied"));
  const fetchImpl = (async (_url: string, opts: RequestInit) => {
    const token = new Headers(opts.headers).get("Authorization");
    return Response.json({ account: { uuid: token === "Bearer other" ? "home-user" : "test-user" } });
  }) as unknown as typeof fetch;
  const rows = await repairProfileIdentities({ fetchImpl });
  expect(rows.find(row => row.name === "other")).toMatchObject({ repair: "removal-failed", moved_to: "home" });
  expect(rows.find(row => row.name === "denied")?.repair).toBe("removal-failed");
  expect(rows.find(row => row.name === "duplicate")?.repair).toBe("dropped-credential");
  expect(items.has(snapshotKey("duplicate"))).toBe(false);
  expect(items.has(storeKey("other"))).toBe(true);
  expect(items.has(snapshotKey("denied"))).toBe(true);
  expect(readProfileIndex().profiles.home.login_expired_at).toBeUndefined();
  expect(JSON.parse(items.get(snapshotKey("home"))!).credentials.claudeAiOauth.accessToken).toBe("other");
  expect(await ensureProfileStoreAsync("home")).toBe("ready");
  for (const name of ["other", "denied"]) {
    expect(await ensureProfileStoreAsync(name)).toBe("login_expired");
    expect(fs.existsSync(accountLaunchFilePath(name))).toBe(false);
  }
});
