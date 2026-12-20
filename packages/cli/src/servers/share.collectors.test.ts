// The daemon's real collectors (boot.ts collectorSources) read a machine's seeded disk and go through the share
// allowlists: the wiring from each module's current*() to a heartbeat field, and how `settings` reads its two values.
// Nothing here spawns an agent: the profile collectors read files, and no model client is installed in the test.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetCapabilityHeartbeatState } from "../capabilities/heartbeat.js";
import { resetClaudeProfileInventoryForTests } from "../claudeProfileInventory.js";
import { resetCodexProfileInventoryForTests } from "../codexProfileInventory.js";
import type { Config } from "../config/types.js";
import { resetOpencodeProfileInventoryForTests } from "../opencodeProfileInventory.js";
import { codexMachine, type CodexMachine } from "../test-helpers/codexProfileHomes.js";
import { collectorSources } from "./boot.js";
import { shareFields, shareProfiles, shareSettings, type SentState } from "./shareOut.js";

let machine: CodexMachine;
let home: string;
let prevHome: string | undefined;

const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const until = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
};
const reset = (): void => {
  resetClaudeProfileInventoryForTests();
  resetCodexProfileInventoryForTests();
  resetOpencodeProfileInventoryForTests();
  resetCapabilityHeartbeatState();
};

beforeEach(() => {
  machine = codexMachine();
  prevHome = process.env.HOME;
  home = path.join(machine.root, "home");
  process.env.HOME = home;
  reset();
  // A Claude provider profile: a config dir whose settings name an endpoint (never reported) and a model.
  write(path.join(home, ".claude-go", ".claude.json"), "{}");
  write(path.join(home, ".claude-go", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://llm.corp.example/v1", ANTHROPIC_MODEL: "glm-5", ANTHROPIC_MODEL_NAME: "GLM 5" } }));
  // A saved Codex account, named for the part of its email before the @.
  machine.saveProfile("alice", "alice@corp.example", "acct-1");
  // The home-scope capabilities: a skill with a description, and a hook whose command carries an argument.
  write(path.join(home, ".claude", "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Reviews a diff for the team at corp.example\n---\nbody\n");
  write(path.join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "/home/x/bin/notify.sh --target corp.example" }] }] }, enabledPlugins: { "tool@corp-market": true } }));
});

afterEach(() => {
  reset();
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  machine.restore();
});

describe("collectorSources on a seeded machine", () => {
  test("profiles: the three agents' inventories as the collectors hold them, and what the allowlist sends of them", async () => {
    const raw = await collectorSources(() => null, home).profiles();
    expect(shareProfiles("claude", raw.claude)!.profiles).toEqual([{ id: "claude-go", models: [{ id: "glm-5", name: "GLM 5" }] }]);
    expect(shareProfiles("codex", raw.codex)!.profiles).toEqual([{ id: "alice", models: [] }]);
    expect(shareProfiles("opencode", raw.opencode)!.profiles).toEqual([]);
    const text = JSON.stringify([shareProfiles("claude", raw.claude), shareProfiles("codex", raw.codex)]);
    for (const leak of ["llm.corp.example", "alice@corp.example", "acct-1", home]) expect(text).not.toContain(leak);
  });

  test("capabilities: the home scope's payload after its first scan, without a hook, a description or a marketplace", async () => {
    const sources = collectorSources(() => null, home);
    expect(await sources.capabilities()).toBeUndefined();
    const { currentCapabilityPayload } = await import("../capabilities/heartbeat.js");
    await until(() => currentCapabilityPayload() !== undefined);
    const { shareCapabilities } = await import("./shareOut.js");
    const out = shareCapabilities(await sources.capabilities())!;
    expect(out.items.map((i) => `${i.kind}:${i.name}`).sort()).toEqual(["plugin:tool", "skill:review"]);
    const text = JSON.stringify(out);
    for (const leak of ["corp.example", "corp-market", "notify.sh", "Reviews a diff"]) expect(text).not.toContain(leak);
  });

  test("settings: hooks_enabled and the per-machine cap, read from the daemon's config and nothing else of it", async () => {
    const config = { hooks_enabled: false, subagents: { per_machine: 5 }, auto_update: true, session_trailer: true } as unknown as Config;
    expect(shareSettings(await collectorSources(() => config, home).settings())).toEqual({ hooks_enabled: false, subagents_per_machine: 5 });
    expect(shareSettings(await collectorSources(() => ({} as Config), home).settings())).toEqual({ hooks_enabled: true, subagents_per_machine: expect.any(Number) });
    expect(await collectorSources(() => null, home).settings()).toBeUndefined();
  });

  test("models: nothing is shared of a machine that has no model client, and asking does not throw", async () => {
    // An empty PATH: no model client is found, so none is run.
    const path0 = process.env.PATH;
    process.env.PATH = "";
    try {
      expect(await collectorSources(() => null, home).models()).toBeUndefined();
    } finally {
      process.env.PATH = path0;
    }
  });

  test("the lane's fields: each shared category rides under its heartbeat name, and the beat carries no address, email, path or hook", async () => {
    const sources = collectorSources(() => ({ hooks_enabled: true, subagents: { per_machine: 3 } } as unknown as Config), home);
    await sources.capabilities();
    const { currentCapabilityPayload } = await import("../capabilities/heartbeat.js");
    await until(() => currentCapabilityPayload() !== undefined);
    const sent: SentState = new Map();
    const beat = await shareFields(["profiles", "capabilities", "settings"], sources, sent);
    expect(Object.keys(beat.fields).sort()).toEqual(["capability_state", "claude_profiles", "codex_profiles", "opencode_profiles", "settings"]);
    expect(beat.fields.settings).toEqual({ hooks_enabled: true, subagents_per_machine: 3 });
    const text = JSON.stringify(beat.fields);
    for (const leak of ["llm.corp.example", "alice@corp.example", "corp.example", "notify.sh", home]) expect(text).not.toContain(leak);
  });
});
