import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { isUsageKey, listUsageKeys, readUsageKeys, removeUsageKey, setUsageKey, usageKeysPath } from "./usageKeys";

const KEY = "sk-usage-key-0123456789abcdef";

describe("usage key store", () => {
  let dir: string;
  let saved: string | undefined;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-keys-"));
    saved = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = dir;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("the file is the config dir's usage-keys.json, readable by its owner only", () => {
    setUsageKey("go", "opencode-go", KEY);
    expect(usageKeysPath()).toBe(path.join(dir, "usage-keys.json"));
    expect(fs.statSync(usageKeysPath()).mode & 0o777).toBe(0o600);
  });

  test("a file that was wider is made 0600 on the next write", () => {
    fs.writeFileSync(usageKeysPath(), "{}", { mode: 0o644 });
    fs.chmodSync(usageKeysPath(), 0o644);
    setUsageKey("go", "opencode-go", KEY);
    expect(fs.statSync(usageKeysPath()).mode & 0o777).toBe(0o600);
    removeUsageKey("go");
    expect(fs.statSync(usageKeysPath()).mode & 0o777).toBe(0o600);
  });

  test("the same key may be set for two profiles, and a second set replaces the first", () => {
    setUsageKey("go-a", "opencode-go", KEY);
    setUsageKey("go-b", "opencode-go", KEY);
    expect(Object.keys(readUsageKeys()).sort()).toEqual(["go-a", "go-b"]);
    setUsageKey("go-a", "kimi", `${KEY}-2`);
    expect(readUsageKeys()["go-a"]).toMatchObject({ provider: "kimi", key: `${KEY}-2` });
  });

  test("listing says which profiles have a key and never carries one", () => {
    setUsageKey("go-a", "opencode-go", KEY, 1000);
    setUsageKey("k", "kimi", `${KEY}-k`, 2000);
    const list = listUsageKeys();
    expect(list).toEqual([{ profile: "go-a", provider: "opencode-go", set_at: 1000 }, { profile: "k", provider: "kimi", set_at: 2000 }]);
    expect(JSON.stringify(list)).not.toContain("sk-");
  });

  test("every key records when it was set, so a reading older than the key can be told apart", () => {
    setUsageKey("go", "opencode-go", KEY, 1234);
    expect(readUsageKeys().go).toEqual({ provider: "opencode-go", key: KEY, set_at: 1234 });
    const before = Date.now();
    setUsageKey("go", "opencode-go", `${KEY}-new`);
    expect(readUsageKeys().go!.set_at!).toBeGreaterThanOrEqual(before);
  });

  test("an entry with no set_at is still a key, listed without one", () => {
    fs.writeFileSync(usageKeysPath(), JSON.stringify({ version: 1, keys: { old: { provider: "kimi", key: KEY } } }));
    expect(readUsageKeys().old).toEqual({ provider: "kimi", key: KEY });
    expect(listUsageKeys()).toEqual([{ profile: "old", provider: "kimi" }]);
  });

  test("rm removes one profile's key and says whether there was one", () => {
    setUsageKey("go-a", "opencode-go", KEY);
    setUsageKey("go-b", "opencode-go", KEY);
    expect(removeUsageKey("go-a")).toBe(true);
    expect(removeUsageKey("go-a")).toBe(false);
    expect(Object.keys(readUsageKeys())).toEqual(["go-b"]);
  });

  test("a missing or corrupt file reads as no keys, and a bad entry is skipped", () => {
    expect(readUsageKeys()).toEqual({});
    fs.writeFileSync(usageKeysPath(), "{nope");
    expect(readUsageKeys()).toEqual({});
    fs.writeFileSync(usageKeysPath(), JSON.stringify({ version: 1, keys: { ok: { provider: "kimi", key: KEY }, badProvider: { provider: "x", key: KEY }, badKey: { provider: "kimi", key: "has space" }, notObject: 5 } }));
    expect(Object.keys(readUsageKeys())).toEqual(["ok"]);
  });

  test("only a header-safe key of sensible length is accepted, and a rejection never repeats it", () => {
    expect(isUsageKey(KEY)).toBe(true);
    for (const bad of ["", "short", "has space in it 12345", "line\nbreak123456", "x".repeat(600), "tab\there1234567"]) expect(isUsageKey(bad), bad).toBe(false);
    expect(() => setUsageKey("go", "opencode-go", "has space in it 12345")).toThrow();
    try { setUsageKey("go", "opencode-go", "has space in it 12345"); } catch (e) { expect(String(e)).not.toContain("has space"); }
    expect(fs.existsSync(usageKeysPath())).toBe(false);
  });

  test("a profile id is validated like the inventory's", () => {
    expect(() => setUsageKey("../escape", "kimi", KEY)).toThrow();
    expect(() => setUsageKey("with space", "kimi", KEY)).toThrow();
  });
});
