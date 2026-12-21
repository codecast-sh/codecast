import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Command } from "commander";
import { usageKeyCommand } from "./usageCommand";
import { readUsageKeys, usageKeysPath } from "./usageKeys";
import { UsageKeyError, runKeyLs, runKeyRm, runKeySet, type KeyCliDeps } from "./usageKeyCli";

const KEY = "sk-usage-key-0123456789abcdef";

describe("cast usage key", () => {
  let dir: string;
  let saved: string | undefined;
  let out: string[];

  const profileDir = (id: string, baseUrl?: string): string => {
    const d = path.join(dir, `.claude-${id}`);
    fs.mkdirSync(d, { recursive: true });
    // The profile's own token sits in its settings, as it does on a real machine.
    fs.writeFileSync(path.join(d, "settings.json"), JSON.stringify({ env: { ...(baseUrl ? { ANTHROPIC_BASE_URL: baseUrl } : {}), ANTHROPIC_AUTH_TOKEN: "sk-profile-token-SHOULD-NEVER-MOVE" } }));
    return d;
  };
  const deps = (key = KEY, asked: string[] = []): KeyCliDeps => ({
    profiles: async () => [
      { id: "go", dir: profileDir("go", "https://opencode.ai/zen/go") },
      { id: "kimi", dir: profileDir("kimi", "https://api.kimi.com/coding/") },
      { id: "custom", dir: profileDir("custom", "https://llm.example.com/anthropic") },
    ],
    readKey: async (prompt) => { asked.push(prompt); return key; },
    log: (line) => out.push(line),
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-key-cli-"));
    saved = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = dir;
    out = [];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("set takes the provider from the profile's endpoint and stores the key as 0600", async () => {
    await runKeySet("go", {}, deps());
    await runKeySet("kimi", {}, deps());
    expect(readUsageKeys()).toMatchObject({ go: { provider: "opencode-go", key: KEY }, kimi: { provider: "kimi", key: KEY } });
    expect(fs.statSync(usageKeysPath()).mode & 0o777).toBe(0o600);
  });

  test("the same key can be set for two profiles", async () => {
    await runKeySet("go", {}, deps());
    await runKeySet("custom", { provider: "opencode-go" }, deps());
    expect(Object.keys(readUsageKeys()).sort()).toEqual(["custom", "go"]);
  });

  test("--provider is needed only for an endpoint that names no gateway, and a bad one is refused", async () => {
    await runKeySet("custom", { provider: "kimi" }, deps());
    expect(readUsageKeys().custom!.provider).toBe("kimi");
    await runKeySet("go", { provider: "opencode-go" }, deps()); // agreeing with the endpoint is fine
    await expect(runKeySet("go", { provider: "gemini" }, deps())).rejects.toBeInstanceOf(UsageKeyError);
    await expect(runKeySet("custom2", {}, deps())).rejects.toBeInstanceOf(UsageKeyError);
    await expect(runKeySet("custom", {}, deps())).rejects.toThrow(/--provider/);
    expect(Object.keys(readUsageKeys()).sort()).toEqual(["custom", "go"]);
  });

  test("--provider that contradicts the endpoint is refused, so a key never goes to the other gateway", async () => {
    const asked: string[] = [];
    await expect(runKeySet("go", { provider: "kimi" }, deps(KEY, asked))).rejects.toThrow(/points at opencode-go.*not kimi/);
    await expect(runKeySet("kimi", { provider: "opencode-go" }, deps(KEY, asked))).rejects.toThrow(/points at kimi.*not opencode-go/);
    expect(asked).toEqual([]); // refused before the key is asked for
    expect(fs.existsSync(usageKeysPath())).toBe(false);
  });

  test("an unknown profile is refused before anything is asked", async () => {
    const asked: string[] = [];
    await expect(runKeySet("ghost", {}, deps(KEY, asked))).rejects.toThrow(/no provider profile named "ghost"/);
    expect(asked).toEqual([]);
  });

  test("the key is never printed, and a bad key is refused without repeating it", async () => {
    await runKeySet("go", {}, deps());
    await expect(runKeySet("kimi", {}, deps("has a space inside"))).rejects.toThrow(/does not look like a key/);
    try { await runKeySet("kimi", {}, deps("has a space inside")); } catch (e) { expect(String((e as Error).message)).not.toContain("has a space"); }
    await runKeyLs(deps(), false);
    expect(out.join("\n")).not.toContain(KEY);
    expect(out.join("\n")).not.toContain("sk-");
    expect(readUsageKeys().kimi).toBeUndefined();
  });

  test("the profile's own token is never read into a key or a line of output", async () => {
    await runKeySet("go", {}, deps());
    await runKeyLs(deps(), true);
    expect(JSON.stringify(readUsageKeys())).not.toContain("SHOULD-NEVER-MOVE");
    expect(out.join("\n")).not.toContain("SHOULD-NEVER-MOVE");
  });

  test("rm removes the key, and says so when there was none", async () => {
    await runKeySet("go", {}, deps());
    await runKeyRm("go", deps());
    expect(readUsageKeys()).toEqual({});
    await runKeyRm("go", deps());
    expect(out.join("\n")).toMatch(/Removed the usage key for go/);
    expect(out.join("\n")).toMatch(/No usage key was set for go/);
  });

  test("ls lists every provider profile with its provider and whether a key is set, and keys left for a vanished profile", async () => {
    await runKeySet("go", {}, deps());
    await runKeySet("custom", { provider: "kimi" }, deps());
    const gone = deps();
    await runKeySet("go", {}, gone); // overwrite is fine
    fs.writeFileSync(usageKeysPath(), JSON.stringify({ version: 1, keys: { ...JSON.parse(fs.readFileSync(usageKeysPath(), "utf8")).keys, vanished: { provider: "opencode-go", key: KEY } } }), { mode: 0o600 });
    out = [];
    await runKeyLs(deps(), true);
    const rows = JSON.parse(out.join("\n"));
    expect(rows).toEqual([
      { profile: "custom", provider: "kimi", key_set: true, profile_found: true },
      { profile: "go", provider: "opencode-go", key_set: true, profile_found: true },
      { profile: "kimi", provider: "kimi", key_set: false, profile_found: true },
      { profile: "vanished", provider: "opencode-go", key_set: true, profile_found: false },
    ]);
    out = [];
    await runKeyLs(deps(), false);
    const text = out.join("\n");
    expect(text).toMatch(/go\s+opencode-go\s+set/);
    expect(text).toMatch(/kimi\s+kimi\s+not set/);
    expect(text).toMatch(/vanished.*profile not found/);
    expect(text).not.toContain(KEY);
  });

  test("a profile that is not a gateway profile shows provider other with no key", async () => {
    await runKeyLs(deps(), true);
    const rows = JSON.parse(out.join("\n"));
    expect(rows.find((r: { profile: string }) => r.profile === "custom")).toEqual({ profile: "custom", provider: "other", key_set: false, profile_found: true });
  });

  describe("the command", () => {
    // exitOverride is not inherited by addCommand, so each command gets it: a refusal then throws instead of exiting the test run.
    const quiet = (c: Command): Command => {
      c.exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
      c.commands.forEach(quiet);
      return c;
    };
    const program = (d: KeyCliDeps) => quiet(new Command().addCommand(new Command("usage").addCommand(usageKeyCommand(d))));

    test("set reads the key from the prompt or stdin, never from an argument", async () => {
      await expect(program(deps()).parseAsync(["node", "cast", "usage", "key", "set", "go", KEY])).rejects.toThrow();
      expect(fs.existsSync(usageKeysPath())).toBe(false);
      await program(deps()).parseAsync(["node", "cast", "usage", "key", "set", "go"]);
      expect(readUsageKeys().go!.key).toBe(KEY);
    });

    test("--key and --token are not options", async () => {
      await expect(program(deps()).parseAsync(["node", "cast", "usage", "key", "set", "go", "--key", KEY])).rejects.toThrow();
      await expect(program(deps()).parseAsync(["node", "cast", "usage", "key", "set", "go", "--token", KEY])).rejects.toThrow();
      expect(fs.existsSync(usageKeysPath())).toBe(false);
    });

    test("mounting it leaves `cast usage --all` and a plain `cast usage` running their own action", async () => {
      const seen: unknown[] = [];
      // A fresh program per parse: commander keeps option values across parses of one command.
      const root = () => quiet(new Command().addCommand(new Command("usage").option("--all").option("--json").action((o) => { seen.push(o); }).addCommand(usageKeyCommand(deps()))));
      await root().parseAsync(["node", "cast", "usage", "--all", "--json"]);
      await root().parseAsync(["node", "cast", "usage"]);
      expect(seen).toEqual([{ all: true, json: true }, {}]);
    });

    test("rm and ls are subcommands", async () => {
      await program(deps()).parseAsync(["node", "cast", "usage", "key", "set", "go"]);
      out = [];
      await program(deps()).parseAsync(["node", "cast", "usage", "key", "ls", "--json"]);
      expect(JSON.parse(out.join("\n")).find((r: { profile: string }) => r.profile === "go").key_set).toBe(true);
      await program(deps()).parseAsync(["node", "cast", "usage", "key", "rm", "go"]);
      expect(readUsageKeys()).toEqual({});
    });
  });
});
