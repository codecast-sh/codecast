import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LIMITS_TIP, limitsGuidanceTip } from "./limitsTip";
import { pointCodecastDir } from "./test-helpers/codecastDir";
import { defaultKeyCliDeps, runKeySet, type KeyCliDeps } from "./usageKeyCli";
import { defaultSourceCliDeps, runSourceAdd, type SourceCliDeps } from "./usageSourceCli";

const KEY = "sk-usage-key-0123456789abcdef";

describe("the usage limits offer", () => {
  let dir: string;
  let saved: string | undefined;
  let out: string[];
  beforeEach(() => {
    saved = process.env.CODECAST_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "limits-tip-"));
    pointCodecastDir(dir);
    out = [];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const setConfig = (c: object) => fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(c));
  const profileDir = (id: string, baseUrl: string): string => {
    const d = path.join(dir, `.claude-${id}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: baseUrl } }));
    return d;
  };
  const keyDeps = (tip?: () => string | null): KeyCliDeps => ({
    profiles: async () => [{ id: "go", dir: profileDir("go", "https://opencode.ai/zen/go") }],
    readKey: async () => KEY,
    log: (l) => out.push(l),
    ...(tip ? { tip } : {}),
  });
  const sourceDeps = (tip?: () => string | null): SourceCliDeps => ({
    profiles: async () => [{ id: "go" }],
    readKey: async () => KEY,
    readKeyFile: () => KEY,
    log: (l) => out.push(l),
    ...(tip ? { tip } : {}),
  });

  test("the helper offers it until the person decided, either way", () => {
    expect(limitsGuidanceTip({})).toBe(LIMITS_TIP);
    expect(limitsGuidanceTip(null)).toBe(LIMITS_TIP);
    expect(limitsGuidanceTip({ limits_enabled: true })).toBeNull();
    expect(limitsGuidanceTip({ limits_enabled: false })).toBeNull();
  });

  test("without a config handed in it reads the config file", () => {
    expect(limitsGuidanceTip()).toBe(LIMITS_TIP);
    setConfig({ limits_enabled: false });
    expect(limitsGuidanceTip()).toBeNull();
    setConfig({ limits_enabled: true });
    expect(limitsGuidanceTip()).toBeNull();
  });

  test("the tip is one plain line that names the command", () => {
    expect(LIMITS_TIP).toContain("cast install limits");
    expect(LIMITS_TIP).not.toContain("\n");
  });

  test("cast usage key set prints it after the key is saved", async () => {
    await runKeySet("go", {}, keyDeps(() => LIMITS_TIP));
    expect(out[0]).toContain("Saved the opencode-go usage key for go");
    expect(out[1]).toBe(LIMITS_TIP);
  });

  test("cast usage key set prints nothing more when the person decided, and a refused key prints no tip", async () => {
    await runKeySet("go", {}, keyDeps(() => null));
    expect(out).toHaveLength(1);
    out = [];
    await expect(runKeySet("go", {}, { ...keyDeps(() => LIMITS_TIP), readKey: async () => "no" })).rejects.toThrow();
    expect(out).toEqual([]);
  });

  test("cast usage source add prints it after the source is saved", async () => {
    await runSourceAdd("mine", "https://usage.example.com/v1", { agent: "codex" }, sourceDeps(() => LIMITS_TIP));
    expect(out[0]).toContain("Saved the usage source mine");
    expect(out[1]).toBe(LIMITS_TIP);
  });

  test("cast usage source add stays quiet when the person decided", async () => {
    await runSourceAdd("mine", "https://usage.example.com/v1", { agent: "codex" }, sourceDeps(() => null));
    expect(out).toHaveLength(1);
  });

  test("the commands' own deps ask the config: offered while undecided, silent after", () => {
    expect(defaultKeyCliDeps.tip?.()).toBe(LIMITS_TIP);
    expect(defaultSourceCliDeps.tip?.()).toBe(LIMITS_TIP);
    setConfig({ limits_enabled: false });
    expect(defaultKeyCliDeps.tip?.()).toBeNull();
    expect(defaultSourceCliDeps.tip?.()).toBeNull();
  });

  test("cast accounts save offers it from the first account on, from the config it already read", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "index.ts"), "utf8");
    const at = src.indexOf('.command("save <name>")');
    const action = src.slice(at, src.indexOf('.command("reserve <names...>")', at));
    expect(action).toContain('(await import("./limitsTip.js")).limitsGuidanceTip(readConfig())');
    expect(action).not.toContain("listProfiles().length");
  });
});
