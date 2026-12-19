import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { claudeGlobalConfigPath, ensureClaudeOnboarded, seedClaudeOnboarding } from "./claudeOnboarding.js";
import { classifyTmuxLiveState, isClaudeOnboardingScreen, noteOnboardingRelaunch } from "./tmuxPaneState.js";

// The pane three adopted sessions sat on for three days on a codecast cloud host
// (Claude Code 2.1.325, 2026-12-16 to 12-19). Its theme list's "❯" read as a
// composer to the resume's readiness check.
const PICKER = `Welcome to Claude Code v2.1.325
 Let's get started.
 Choose the text style that looks best with your terminal
 To change this later, run /theme
     Auto (match terminal)
     Dark mode
     Light mode
     Dark mode (colorblind-friendly)
 ❯ ✔ Light mode (colorblind-friendly)
     Dark mode (ANSI colors only)
     Light mode (ANSI colors only)
 ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
  1  function greet() {
  2 -  console.log("Hello, World!");
  2 +  console.log("Hello, Claude!");
  3  }
 ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
  Syntax theme: GitHub (ctrl+t to disable)`;

function tmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cc-onboarding-"));
}

describe("Claude Code first-run setup", () => {
  test("the theme picker is recognized and classified as onboarding, never idle", () => {
    expect(isClaudeOnboardingScreen(PICKER)).toBe(true);
    expect(classifyTmuxLiveState(PICKER)).toBe("onboarding");
    // The same screen cut to its bottom rows still names itself.
    expect(isClaudeOnboardingScreen(PICKER.split("\n").slice(2).join("\n"))).toBe(true);
  });

  test("an ordinary composer is not the setup screen", () => {
    const idle = "╭────────╮\n│ ❯      │\n╰────────╯\n  ? for shortcuts";
    expect(isClaudeOnboardingScreen(idle)).toBe(false);
    expect(classifyTmuxLiveState(idle)).not.toBe("onboarding");
  });

  test("a live session whose transcript quotes the heading is not on the picker", () => {
    const quoted = `⏺ The pane shows "Choose the text style that looks best with your terminal" and
  "To change this later, run /theme", with ❯ Dark mode highlighted.
────────────────────────────────────────
❯ 
────────────────────────────────────────
  ⏵⏵ bypass permissions on`;
    expect(isClaudeOnboardingScreen(quoted)).toBe(false);
    expect(classifyTmuxLiveState(quoted)).not.toBe("onboarding");
  });

  test("a config with setup done and no theme is left alone (2.1.353 opens no picker for it)", () => {
    const file = path.join(tmpHome(), ".claude.json");
    fs.writeFileSync(file, JSON.stringify({ hasCompletedOnboarding: true }));
    expect(seedClaudeOnboarding(file)).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe(JSON.stringify({ hasCompletedOnboarding: true }));
  });

  test("a symlinked config stays a symlink and its target gets the keys", () => {
    const home = tmpHome();
    const target = path.join(home, "real.json");
    fs.writeFileSync(target, "{}");
    const link = path.join(home, ".claude.json");
    fs.symlinkSync(target, link);
    expect(seedClaudeOnboarding(link)).toBe(true);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, "utf-8")).hasCompletedOnboarding).toBe(true);
  });

  test("seeding adds the missing keys and keeps everything else", () => {
    const home = tmpHome();
    const file = path.join(home, ".claude.json");
    fs.writeFileSync(file, JSON.stringify({ userID: "u", projects: { "/x": { hasTrustDialogAccepted: true } } }), { mode: 0o600 });
    expect(seedClaudeOnboarding(file)).toBe(true);
    const config = JSON.parse(fs.readFileSync(file, "utf-8"));
    expect(config).toMatchObject({ hasCompletedOnboarding: true, theme: "dark", userID: "u", projects: { "/x": { hasTrustDialogAccepted: true } } });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(seedClaudeOnboarding(file)).toBe(false);
  });

  test("a theme a person chose stays", () => {
    const file = path.join(tmpHome(), ".claude.json");
    fs.writeFileSync(file, JSON.stringify({ theme: "light-daltonized" }));
    expect(seedClaudeOnboarding(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toMatchObject({ hasCompletedOnboarding: true, theme: "light-daltonized" });
  });

  test("a config mid-write (unparseable) is left alone", () => {
    const file = path.join(tmpHome(), ".claude.json");
    fs.writeFileSync(file, '{"userID": "u", "proj');
    expect(seedClaudeOnboarding(file)).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe('{"userID": "u", "proj');
  });

  test("every config dir is seeded: ~/.claude.json for the default, <dir>/.claude.json for the others", () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, ".claude"));
    fs.mkdirSync(path.join(home, ".claude-work"));
    fs.writeFileSync(path.join(home, ".claude-work", ".claude.json"), "{}");
    expect(claudeGlobalConfigPath(path.join(home, ".claude"), home)).toBe(path.join(home, ".claude.json"));
    const written = ensureClaudeOnboarded(home);
    expect(written.sort()).toEqual([path.join(home, ".claude-work", ".claude.json"), path.join(home, ".claude.json")].sort());
    expect(ensureClaudeOnboarded(home)).toEqual([]);
  });

  test("relaunches into the setup screen are capped, then free again after the window", () => {
    const store = new Map<string, number[]>();
    expect([0, 1, 2].map((i) => noteOnboardingRelaunch("s", 1000 + i, store))).toEqual([true, true, true]);
    expect(noteOnboardingRelaunch("s", 1003, store)).toBe(false);
    expect(noteOnboardingRelaunch("s", 1000 + 11 * 60_000, store)).toBe(true);
  });
});
