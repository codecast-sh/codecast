// The server's restart check (conversations.reconfigureSession) looks only at claude_profile for a
// profile change, which is enough while every daemon that reports can_launch also reports
// live_profile. Each agent's inventory builder is held to that here, with and without profiles.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { resetClaudeConfigDirsCache } from "./claudeConfigDirs.js";
import { collectClaudeProfileInventory, resetClaudeProfileInventoryForTests } from "./claudeProfileInventory.js";
import { collectCodexProfileInventory, resetCodexProfileInventoryForTests } from "./codexProfileInventory.js";
import { collectOpencodeProfileInventory, resetOpencodeProfileInventoryForTests, setOpencodeModelsRefresherForTests } from "./opencodeProfileInventory.js";
import { codexMachine, type CodexMachine } from "./test-helpers/codexProfileHomes.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";

type Report = { can_launch?: boolean; live_profile?: boolean; profiles: unknown[] };

/** A report that says it can launch must say it reads the live profile. */
function expectLiveWhenLaunchable(report: Report): void {
  if (report.can_launch) expect(report.live_profile).toBe(true);
}

describe("every profile inventory that reports can_launch also reports live_profile", () => {
  describe("claude", () => {
    let home: string;
    let previousHome: string | undefined;
    let previousConfigDir: string | undefined;

    beforeEach(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), "profile-contract-claude-"));
      previousHome = process.env.HOME;
      previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
      process.env.HOME = home;
      delete process.env.CLAUDE_CONFIG_DIR;
      fs.mkdirSync(path.join(home, ".claude"));
      resetClaudeConfigDirsCache();
      resetClaudeProfileInventoryForTests();
    });

    afterEach(() => {
      process.env.HOME = previousHome;
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      resetClaudeConfigDirsCache();
      resetClaudeProfileInventoryForTests();
      fs.rmSync(home, { recursive: true, force: true });
    });

    test("with no profile", async () => {
      const report = await collectClaudeProfileInventory(home);
      expect(report.can_launch).toBe(true);
      expectLiveWhenLaunchable(report);
    });

    test("with a profile", async () => {
      const dir = path.join(home, ".claude-work");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, ".claude.json"), "{}");
      fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "presence-only" } }));
      const report = await collectClaudeProfileInventory(home);
      expect(report.profiles).toHaveLength(1);
      expectLiveWhenLaunchable(report);
    });
  });

  describe("codex", () => {
    let machine: CodexMachine;

    beforeEach(() => {
      machine = codexMachine();
      resetCodexProfileInventoryForTests();
    });

    afterEach(() => machine.restore());

    test("with no profile", async () => {
      const report = await collectCodexProfileInventory();
      expect(report.can_launch).toBe(true);
      expectLiveWhenLaunchable(report);
    });

    test("with a profile", async () => {
      machine.saveProfile("work", "work@example.test", "acct-work");
      const report = await collectCodexProfileInventory();
      expect(report.profiles).toHaveLength(1);
      expectLiveWhenLaunchable(report);
    });
  });

  describe("opencode", () => {
    let root: string;
    let previous: string | undefined;

    beforeEach(() => {
      previous = process.env.CODECAST_DIR;
      root = fs.mkdtempSync(path.join(os.tmpdir(), "profile-contract-opencode-"));
      pointCodecastDir(root);
      resetOpencodeProfileInventoryForTests();
      setOpencodeModelsRefresherForTests(() => {}); // these tests never run OpenCode
    });

    afterEach(() => {
      if (previous === undefined) delete process.env.CODECAST_DIR;
      else process.env.CODECAST_DIR = previous;
      fs.rmSync(root, { recursive: true, force: true });
    });

    test("with no profile", async () => {
      const report = await collectOpencodeProfileInventory();
      expect(report.can_launch).toBe(true);
      expectLiveWhenLaunchable(report);
    });

    test("with a profile", async () => {
      fs.mkdirSync(path.join(root, "opencode-profiles", "go", "data", "opencode"), { recursive: true });
      const report = await collectOpencodeProfileInventory();
      expect(report.profiles).toHaveLength(1);
      expectLiveWhenLaunchable(report);
    });
  });
});
