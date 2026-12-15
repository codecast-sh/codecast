import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { resetClaudeConfigDirsCache } from "./claudeConfigDirs.js";
import {
  collectClaudeProfileInventory,
  collectClaudeProviderProfiles,
  ensureClaudeProfileInventoryFresh,
  markClaudeProfileInventorySent,
  pendingClaudeProfileInventoryPayload,
  resetClaudeProfileInventoryForTests,
} from "./claudeProfileInventory.js";
import { MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE, MAX_CLAUDE_PROVIDER_PROFILES } from "@codecast/shared/contracts/modelOptions";

let home: string;
let previousHome: string | undefined;
let previousConfigDir: string | undefined;

// Built from parts so no credential-shaped literal is committed.
const UNSAFE_VALUES: [string, string][] = [
  ["URL", ["https:", "", "api.example.invalid", "v1"].join("/")],
  ["user and password at a host", ["user:pass", "host.invalid"].join("@")],
  ["value with an at sign", ["model", "20250514"].join("@")],
  ["value with an empty segment", ["a", "", "b"].join("/")],
  ["ARN", ["arn", "aws", "bedrock", "us-east-1", "123456789012", "inference-profile/model-one"].join(":")],
  ["upper-case ARN", ["ARN", "aws", "bedrock", "us-east-1", "123456789012", "model-one"].join(":")],
];

function writeSettings(dir: string, settings: unknown): void {
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(settings));
}

function configDir(name: string, settings?: unknown): string {
  const dir = path.join(home, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude.json"), "{}");
  if (settings !== undefined) writeSettings(dir, settings);
  return dir;
}

function providerSettings(env: Record<string, unknown> = {}, modelPicker?: unknown): Record<string, unknown> {
  return {
    env: { ANTHROPIC_BASE_URL: "presence-only", ...env },
    ...(modelPicker === undefined ? {} : { modelPicker }),
  };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-provider-profiles-"));
  previousHome = process.env.HOME;
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  fs.mkdirSync(path.join(home, ".claude"));
  resetClaudeConfigDirsCache();
  resetClaudeProfileInventoryForTests();
});

afterEach(() => {
  setSystemTime();
  process.env.HOME = previousHome;
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  resetClaudeConfigDirsCache();
  resetClaudeProfileInventoryForTests();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("Claude provider profile discovery", () => {
  test("the default dir and dirs without a base URL are not profiles", async () => {
    writeSettings(path.join(home, ".claude"), providerSettings({ ANTHROPIC_MODEL: "default-model" }));
    configDir(".claude-account-2", { env: { ANTHROPIC_MODEL: "plain-subscription-model" } });
    configDir(".claude-empty", { env: {} });
    expect(await collectClaudeProviderProfiles(home)).toEqual([]);
  });

  test("a symlink to the default dir is not a profile", async () => {
    const dir = path.join(home, ".claude");
    fs.writeFileSync(path.join(dir, ".claude.json"), "{}");
    writeSettings(dir, providerSettings({ ANTHROPIC_MODEL: "default-model" }));
    fs.symlinkSync(dir, path.join(home, ".claude-link"));
    expect(await collectClaudeProviderProfiles(home)).toEqual([]);
    resetClaudeConfigDirsCache();
    process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude-link");
    expect(await collectClaudeProviderProfiles(home)).toEqual([]);
  });

  test("the dir a symlinked ~/.claude points at is not a profile", async () => {
    fs.rmdirSync(path.join(home, ".claude"));
    const target = configDir(".claude-main", providerSettings({ ANTHROPIC_MODEL: "default-model" }));
    fs.symlinkSync(target, path.join(home, ".claude"));
    expect(await collectClaudeProviderProfiles(home)).toEqual([]);
  });

  test("derives the id and merges aliases and picker options by model id", async () => {
    configDir(".claude-go", providerSettings({
      ANTHROPIC_MODEL: "shared-model",
      ANTHROPIC_MODEL_NAME: "Shared Default",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "shared-model",
      ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: "Later Alias Name",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "sonnet-model",
      ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: "bad\nname",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "haiku-model",
    }, {
      options: [
        { model: "shared-model", label: "Picker Shared" },
        { model: "extra-model", label: "Extra Model", description: "not reported", behavesAs: "haiku-model" },
        { model: "plain-extra" },
        { model: "bad model" },
        "not-an-object",
      ],
    }));

    expect(await collectClaudeProviderProfiles(home)).toEqual([{
      id: "claude-go",
      models: [
        { id: "shared-model", name: "Shared Default", aliases: ["default", "opus"] },
        { id: "sonnet-model", aliases: ["sonnet"] },
        { id: "haiku-model", aliases: ["haiku"] },
        { id: "extra-model", name: "Extra Model", aliases: [] },
        { id: "plain-extra", aliases: [] },
      ],
    }]);
  });

  test("an extra picker model stays selectable when no alias points to it", async () => {
    configDir(".claude-go", providerSettings({}, { options: [{ model: "glm-5.4", label: "GLM 5.4" }] }));
    expect((await collectClaudeProviderProfiles(home))[0].models).toEqual([
      { id: "glm-5.4", name: "GLM 5.4", aliases: [] },
    ]);
  });

  test.each(UNSAFE_VALUES)("a %s never leaves as a model id or name", async (_kind, value) => {
    configDir(".claude-go", providerSettings({
      ANTHROPIC_MODEL: value,
      ANTHROPIC_DEFAULT_OPUS_MODEL: "kept-model",
      ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: value,
    }, { options: [{ model: value, label: "Unsafe id" }, { model: "kept-extra", label: value }] }));
    expect(await collectClaudeProviderProfiles(home)).toEqual([{
      id: "claude-go",
      models: [{ id: "kept-model", aliases: ["opus"] }, { id: "kept-extra", aliases: [] }],
    }]);
  });

  test("malformed settings and malformed ids are skipped without throwing", async () => {
    const bad = configDir(".claude-bad");
    fs.writeFileSync(path.join(bad, "settings.json"), "{not json");
    configDir(".Claude Bad!", providerSettings({ ANTHROPIC_MODEL: "hidden-model" }));
    configDir(".claude-good", providerSettings({ ANTHROPIC_MODEL: "bad model" }));
    const profiles = await collectClaudeProviderProfiles(home);
    expect(profiles).toEqual([{ id: "claude-good", models: [] }]);
  });

  test("caps profiles per device and models per profile", async () => {
    const options = Array.from({ length: MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE + 6 }, (_, index) => ({ model: `model-${index}` }));
    for (let index = 0; index < MAX_CLAUDE_PROVIDER_PROFILES + 2; index++) {
      configDir(`.claude-p${String(index).padStart(2, "0")}`, providerSettings({}, index === 0 ? { options } : undefined));
    }
    const profiles = await collectClaudeProviderProfiles(home);
    expect(profiles).toHaveLength(MAX_CLAUDE_PROVIDER_PROFILES);
    expect(profiles[0].id).toBe("claude-p00");
    expect(profiles.at(-1)?.id).toBe("claude-p15");
    expect(profiles[0].models).toHaveLength(MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE);
    expect(profiles[0].models.at(-1)?.id).toBe(`model-${MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE - 1}`);
  });
});

describe("Claude provider profile report safety and hash", () => {
  test("the serialized report, logs and errors contain no credentials or paths", async () => {
    const baseUrl1 = ["https://sentinel-provider-one", "invalid"].join(".");
    const baseUrl2 = ["https://sentinel-provider-two", "invalid"].join(".");
    const token1 = ["auth", "sentinel-one", "not-for-report"].join("-");
    const token2 = ["auth", "sentinel-two", "not-for-report"].join("-");
    const apiKey1 = ["key", "sentinel-one", "not-for-report"].join("-");
    const apiKey2 = ["key", "sentinel-two", "not-for-report"].join("-");
    const settings = (baseUrl: string, token: string, apiKey: string) => ({
      env: {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: token,
        ANTHROPIC_API_KEY: apiKey,
        ANTHROPIC_MODEL: "reportable-model",
        ANTHROPIC_MODEL_NAME: "Reportable Model",
      },
    });
    const dir = configDir(".claude-go", settings(baseUrl1, token1, apiKey1));
    const logged: string[] = [];
    const spies = [spyOn(console, "log"), spyOn(console, "warn"), spyOn(console, "error")];
    for (const spy of spies) spy.mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
    let thrown = "";
    let serialized = "";
    let firstHash = "";
    try {
      const first = await collectClaudeProfileInventory(home);
      firstHash = first.hash;
      serialized = JSON.stringify({ version: "test", platform: "linux", claude_profiles: first });
      writeSettings(dir, settings(baseUrl2, token2, apiKey2));
      const second = await collectClaudeProfileInventory(home);
      expect(second.hash).toBe(firstHash);
      serialized += JSON.stringify({ version: "test", platform: "linux", claude_profiles: second });
    } catch (error) {
      thrown = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const visible = `${serialized}\n${logged.join("\n")}\n${thrown}`;
    for (const sentinel of [baseUrl1, baseUrl2, token1, token2, apiKey1, apiKey2, home]) {
      expect(visible).not.toContain(sentinel);
    }
    expect(thrown).toBe("");
    expect(serialized).toContain("reportable-model");
  });

  test("the report says this daemon launches under a profile and reads the session's profile from the server", async () => {
    configDir(".claude-go", providerSettings({ ANTHROPIC_DEFAULT_OPUS_MODEL: "model-one" }));
    expect(await collectClaudeProfileInventory(home)).toMatchObject({ can_launch: true, live_profile: true });
  });

  test("the hash changes with profiles and stays stable across collection times", async () => {
    const dir = configDir(".claude-go", providerSettings({ ANTHROPIC_DEFAULT_OPUS_MODEL: "model-one" }));
    const first = await collectClaudeProfileInventory(home);
    const again = await collectClaudeProfileInventory(home);
    expect(again.hash).toBe(first.hash);
    expect(again.profiles).toEqual(first.profiles);
    writeSettings(dir, providerSettings({ ANTHROPIC_DEFAULT_OPUS_MODEL: "model-two" }));
    expect((await collectClaudeProfileInventory(home)).hash).not.toBe(first.hash);
  });
});

describe("Claude provider profile refresh", () => {
  test("a new profile is picked up within minutes", async () => {
    const start = Date.now();
    setSystemTime(start);
    await ensureClaudeProfileInventoryFresh();
    expect(pendingClaudeProfileInventoryPayload()?.profiles).toEqual([]);
    configDir(".claude-go", providerSettings());
    setSystemTime(start + 5 * 60_000);
    await ensureClaudeProfileInventoryFresh();
    expect(pendingClaudeProfileInventoryPayload()?.profiles.map((profile) => profile.id)).toEqual(["claude-go"]);
  });

  test("collection reads nothing synchronously on the daemon's thread", async () => {
    configDir(".claude-go", providerSettings());
    const spies = [spyOn(fs, "readdirSync"), spyOn(fs, "statSync"), spyOn(fs, "readFileSync")];
    try {
      await ensureClaudeProfileInventoryFresh();
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(pendingClaudeProfileInventoryPayload()?.profiles).toHaveLength(1);
  });
});

describe("Claude provider profile delivery", () => {
  test("nothing is pending before the first collection finishes", async () => {
    configDir(".claude-go", providerSettings());
    expect(pendingClaudeProfileInventoryPayload()).toBeUndefined();
    const collecting = ensureClaudeProfileInventoryFresh();
    expect(pendingClaudeProfileInventoryPayload()).toBeUndefined();
    await collecting;
    expect(pendingClaudeProfileInventoryPayload()?.profiles).toHaveLength(1);
  });

  test("a beat that fails keeps the report pending, a sent one stops it", async () => {
    await ensureClaudeProfileInventoryFresh();
    const report = pendingClaudeProfileInventoryPayload()!;
    // The daemon marks only after a 2xx, so a failed beat leaves it here.
    expect(pendingClaudeProfileInventoryPayload()).toEqual(report);
    markClaudeProfileInventorySent(report.hash);
    expect(pendingClaudeProfileInventoryPayload()).toBeUndefined();
  });

  test("an unchanged report is sent again after an hour", async () => {
    const start = Date.now();
    setSystemTime(start);
    await ensureClaudeProfileInventoryFresh();
    const report = pendingClaudeProfileInventoryPayload()!;
    markClaudeProfileInventorySent(report.hash);
    setSystemTime(start + 60 * 60_000 - 1);
    expect(pendingClaudeProfileInventoryPayload()).toBeUndefined();
    setSystemTime(start + 60 * 60_000);
    expect(pendingClaudeProfileInventoryPayload()).toEqual(report);
    markClaudeProfileInventorySent(report.hash);
    expect(pendingClaudeProfileInventoryPayload()).toBeUndefined();
  });
});
