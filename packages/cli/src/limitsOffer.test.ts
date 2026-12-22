import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { resetClaudeConfigDirsCache } from "./claudeConfigDirs";
import { defaultProbes, limitsGuidanceOffer, machineHasUsageReading, type UsageReadingProbes } from "./limitsOffer";
import { pointCodecastDir } from "./test-helpers/codecastDir";
import { setUsageSource } from "./usageSources";

const none: UsageReadingProbes = {
  claudeAccounts: () => 0,
  codexAccounts: () => 0,
  usageSources: () => 0,
  providerProfilesWithReader: () => 0,
};

describe("when the usage limits guidance is offered", () => {
  test("a machine with no reader configured has no reading", async () => {
    expect(await machineHasUsageReading(none)).toBe(false);
  });

  for (const which of ["claudeAccounts", "codexAccounts", "usageSources", "providerProfilesWithReader"] as const) {
    test(`one ${which} is a reading, even alone`, async () => {
      expect(await machineHasUsageReading({ ...none, [which]: () => 1 })).toBe(true);
    });
  }

  test("a probe that fails counts as nothing and does not hide the others", async () => {
    const boom = () => { throw new Error("unreadable index"); };
    expect(await machineHasUsageReading({ ...none, claudeAccounts: boom })).toBe(false);
    expect(await machineHasUsageReading({ ...none, claudeAccounts: boom, codexAccounts: () => 2 })).toBe(true);
  });

  test("it stops at the first reading, so the costlier probes are not run", async () => {
    let scanned = false;
    await machineHasUsageReading({ ...none, claudeAccounts: () => 1, providerProfilesWithReader: () => { scanned = true; return 0; } });
    expect(scanned).toBe(false);
  });

  test("a person who decided either way is never offered it again", async () => {
    const one = { ...none, claudeAccounts: () => 1 };
    expect(await limitsGuidanceOffer({}, one)).toContain("cast install limits");
    expect(await limitsGuidanceOffer(null, one)).toContain("cast install limits");
    expect(await limitsGuidanceOffer({ limits_enabled: false }, one)).toBeNull();
    expect(await limitsGuidanceOffer({ limits_enabled: true }, one)).toBeNull();
  });

  test("nothing to read means no offer", async () => {
    expect(await limitsGuidanceOffer({}, none)).toBeNull();
  });
});

describe("the default probes, on files in a sandboxed home", () => {
  let dir: string;
  let home: string;
  const saved = { CODECAST_DIR: process.env.CODECAST_DIR, HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const profile = (id: string, baseUrl: string) => {
    const d = path.join(home, `.claude-${id}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, ".claude.json"), "{}"); // Claude Code has run in this dir
    fs.writeFileSync(path.join(d, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: baseUrl } }));
  };
  const reading = () => machineHasUsageReading(defaultProbes);
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "limits-offer-"));
    home = path.join(dir, "home");
    fs.mkdirSync(home);
    pointCodecastDir(path.join(dir, "codecast"));
    process.env.HOME = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    resetClaudeConfigDirsCache();
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetClaudeConfigDirsCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const write = (file: string, body: unknown) => {
    fs.mkdirSync(path.join(dir, "codecast"), { recursive: true });
    fs.writeFileSync(path.join(dir, "codecast", file), JSON.stringify(body));
  };

  test("an empty machine has no reading", async () => {
    expect(await reading()).toBe(false);
  });
  test("a saved Claude account is one", async () => {
    write("cc-accounts.json", { profiles: { work: { email: "a@example.com" } } });
    expect(await reading()).toBe(true);
  });
  test("a saved Codex account alone is one", async () => {
    write("codex-accounts.json", { profiles: { work: { email: "a@example.com" } } });
    expect(await reading()).toBe(true);
  });
  test("a registered usage source alone is one, a refused one is not", async () => {
    write("usage-sources.json", { version: 1, sources: { bad: { url: "http://example.com/x", maps_to: { kind: "agent", id: "codex" } } } });
    expect(await reading()).toBe(false);
    setUsageSource("mine", { url: "https://usage.example.com/v1", maps_to: { kind: "agent", id: "codex" } });
    expect(await reading()).toBe(true);
  });
  test("a provider profile counts only when a built-in reader knows its endpoint", async () => {
    profile("custom", "https://llm.example.com/anthropic");
    expect(await reading()).toBe(false);
    profile("go", "https://opencode.ai/zen/go");
    resetClaudeConfigDirsCache(); // discovery is cached for a few seconds
    expect(await reading()).toBe(true);
  });
});
