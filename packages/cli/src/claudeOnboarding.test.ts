import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { claudeGlobalConfigPath, ensureClaudeOnboarded, seedClaudeStartup } from "./claudeOnboarding.js";
import { parseInteractivePrompt } from "./interactivePrompt.js";
import { inputGuard } from "./daemon.js";
import { blockAt } from "./test-helpers/sourceRegion.js";
import { classifyTmuxLiveState, extractTmuxLiveRegion, isClaudeOnboardingScreen, noteOnboardingRelaunch, CLAUDE_ONBOARDING_HOLD_REASON } from "./tmuxPaneState.js";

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

  // Real 2.1.356 captures. The daemon classifies the live region, which kept
  // only the last five rows, and its question check read "enter to continue"
  // as a question first: two sessions were held for days, never relaunched.
  test.each(["theme-picker.txt", "theme-picker-80.txt"])("the picker as captured reads as onboarding through the live region, and no paste reaches it (%s)", async (name) => {
    const pane = fs.readFileSync(new URL(`./__fixtures__/claude-panes/${name}`, import.meta.url), "utf-8");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(pane))).toBe("onboarding");
    await expect(inputGuard(async () => pane)()).rejects.toMatchObject({ holdReason: CLAUDE_ONBOARDING_HOLD_REASON });
  });

  // The resume used to ask for proof that the agent had exited, which a pane
  // drawing the picker never gives: its Claude is alive.
  test.each([[null, "relaunch"], ["attached", CLAUDE_ONBOARDING_HOLD_REASON]])("a resume that lands on the picker closes the pane, unless a person is in it (%s)", async (kept, want) => {
    const daemon = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf-8");
    const block = blockAt(daemon, daemon.indexOf('if (agentType === "claude" && isClaudeOnboardingScreen(paneContent)) {')).text;
    const did: string[] = [];
    const deps: Record<string, unknown> = {
      agentType: "claude", paneContent: PICKER, tmuxSession: "cc-resume-x", requestedId: "sid", shortId: "sid", isClaudeOnboardingScreen, CLAUDE_ONBOARDING_HOLD_REASON,
      onboardingPaneKept: async () => kept, noteOnboardingRelaunch: () => true, logDelivery: () => {}, holdScreen: (text: string) => text,
      markClaudeOnboarded: async () => { did.push("mark"); return []; }, tmuxExec: async (args: string[]) => { did.push(args[0]); },
      InputBlockedError: class extends Error { constructor(_why: string, readonly holdReason: string) { super(_why); } },
    };
    const run = new Function(...Object.keys(deps), `return (async () => { ${new Bun.Transpiler({ loader: "ts" }).transformSync(`async function f() { ${block} }`)}; return f(); })();`)(...Object.values(deps));
    expect(await run.then((r: unknown) => (r === false ? "relaunch" : r), (err: { holdReason: string }) => err.holdReason)).toBe(want);
    expect(did).toEqual(kept ? [] : ["mark", "kill-session"]);
  });

  // Relaunching closes the pane, so the picker's own words in a live session
  // must never read as the picker (jx75sz9, 2026-12-23).
  describe("a live session that quotes the whole picker", () => {
    const pane = (name: string) => fs.readFileSync(new URL(`./__fixtures__/claude-panes/${name}.txt`, import.meta.url), "utf-8");
    const quote = pane("theme-picker").trimEnd().split("\n").filter((line) => line.trim()).slice(-17);

    test.each(["composer-quotes-picker", "composer-quotes-picker-80"])("in Claude's input box: a ready composer, so the draft is submitted (%s)", async (name) => {
      const typed = pane(name);
      expect(typed).toContain("↑/↓ to navigate · enter to continue");
      expect(classifyTmuxLiveState(extractTmuxLiveRegion(typed))).toBe("idle");
      expect([parseInteractivePrompt(typed), parseInteractivePrompt(typed, true)]).toEqual([null, null]);
      await inputGuard(async () => typed)();
    });

    test.each([["idle", ""], ["busy", "• Working (12s • esc to interrupt)\n\n"]])("in Codex's transcript, which draws no rule (%s)", async (state, status) => {
      // Flush left too: the last row, not the indent, is what tells.
      for (const indent of ["  ", ""]) {
        const codex = `• The pane shows:\n\n${quote.map((line) => indent + line).join("\n")}\n\n${status}› Ask Codex to do anything\n\n  gpt-5 · 90% left · ~/src`;
        expect(codex).toContain("Choose the text style");
        expect(isClaudeOnboardingScreen(codex)).toBe(false);
        expect(classifyTmuxLiveState(extractTmuxLiveRegion(codex))).toBe(state as "idle");
        await inputGuard(async () => codex)();
      }
    });

    test("Claude's own /theme command is not first-run setup", () => {
      expect(pane("theme-command")).toContain("Choose the text style");
      expect(isClaudeOnboardingScreen(pane("theme-command"))).toBe(false);
    });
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

  test("a config with setup done and no theme is left alone (2.1.353 opens no picker for it)", async () => {
    const file = path.join(tmpHome(), ".claude.json");
    const done = JSON.stringify({ hasCompletedOnboarding: true, hasSeenAutoDefaultNudge: true });
    fs.writeFileSync(file, done);
    expect(await seedClaudeStartup(file)).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe(done);
  });

  test("a symlinked config stays a symlink and its target gets the keys", async () => {
    const home = tmpHome();
    const target = path.join(home, "real.json");
    fs.writeFileSync(target, "{}");
    const link = path.join(home, ".claude.json");
    fs.symlinkSync(target, link);
    expect(await seedClaudeStartup(link)).toBe(true);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, "utf-8")).hasCompletedOnboarding).toBe(true);
  });

  test("seeding adds the missing keys and keeps everything else", async () => {
    const home = tmpHome();
    const file = path.join(home, ".claude.json");
    fs.writeFileSync(file, JSON.stringify({ userID: "u", projects: { "/x": { hasTrustDialogAccepted: true } } }), { mode: 0o600 });
    expect(await seedClaudeStartup(file)).toBe(true);
    const config = JSON.parse(fs.readFileSync(file, "utf-8"));
    expect(config).toMatchObject({ hasCompletedOnboarding: true, theme: "dark", userID: "u", projects: { "/x": { hasTrustDialogAccepted: true } } });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(await seedClaudeStartup(file)).toBe(false);
  });

  test("a theme a person chose stays", async () => {
    const file = path.join(tmpHome(), ".claude.json");
    fs.writeFileSync(file, JSON.stringify({ theme: "light-daltonized" }));
    expect(await seedClaudeStartup(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toMatchObject({ hasCompletedOnboarding: true, theme: "light-daltonized" });
  });

  test("a config mid-write (unparseable) is left alone", async () => {
    const file = path.join(tmpHome(), ".claude.json");
    fs.writeFileSync(file, '{"userID": "u", "proj');
    expect(await seedClaudeStartup(file)).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe('{"userID": "u", "proj');
  });

  test("every config dir is seeded: ~/.claude.json for the default, <dir>/.claude.json for the others", async () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, ".claude"));
    fs.mkdirSync(path.join(home, ".claude-work"));
    fs.writeFileSync(path.join(home, ".claude-work", ".claude.json"), "{}");
    expect(claudeGlobalConfigPath(path.join(home, ".claude"), home)).toBe(path.join(home, ".claude.json"));
    const written = await ensureClaudeOnboarded(home);
    expect(written.sort()).toEqual([path.join(home, ".claude-work", ".claude.json"), path.join(home, ".claude.json")].sort());
    expect(await ensureClaudeOnboarded(home)).toEqual([]);
  });

  test("relaunches into the setup screen are capped, then free again after the window", () => {
    const store = new Map<string, number[]>();
    expect([0, 1, 2].map((i) => noteOnboardingRelaunch("s", 1000 + i, store))).toEqual([true, true, true]);
    expect(noteOnboardingRelaunch("s", 1003, store)).toBe(false);
    expect(noteOnboardingRelaunch("s", 1000 + 11 * 60_000, store)).toBe(true);
  });
});

// Claude Code 2.1.356 in a throwaway HOME (2026-12-23) with its remote flags on
// and `defaultMode: "bypassPermissions"`. The same HOME with
// hasSeenAutoDefaultNudge written first opened on the composer.
const OFFER = fs.readFileSync(new URL("./__fixtures__/claude-panes/auto-default-offer.txt", import.meta.url), "utf-8");

describe("Claude Code's offer to make auto mode the default", () => {
  test("on screen it holds every message, with Yes highlighted, so it has to be declined before launch", () => {
    const prompt = parseInteractivePrompt(OFFER, true);
    expect(prompt?.question).toBe("Make auto mode your default permission mode?");
    expect(prompt?.options.map((o) => o.label)).toEqual(["Yes, set auto mode as my default permission mode", "No, keep bypass permissions"]);
    expect(OFFER).toContain("❯ Yes, set auto mode");
  });

  test("a machine set up long ago gets the key its No would record, and nothing else changes", async () => {
    const file = path.join(tmpHome(), ".claude.json");
    const before = { hasCompletedOnboarding: true, numStartups: 34792, projects: { "/x": { hasTrustDialogAccepted: true } } };
    fs.writeFileSync(file, JSON.stringify(before));
    expect(await seedClaudeStartup(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ ...before, hasSeenAutoDefaultNudge: true });
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });

  test("a write Claude Code makes while it holds the lock survives the seeding", async () => {
    const file = path.join(tmpHome(), ".claude.json");
    fs.writeFileSync(file, JSON.stringify({ hasCompletedOnboarding: true, numStartups: 1 }));
    fs.mkdirSync(`${file}.lock`);
    const seeding = seedClaudeStartup(file);
    fs.writeFileSync(file, JSON.stringify({ hasCompletedOnboarding: true, numStartups: 2 }));
    fs.rmdirSync(`${file}.lock`);
    expect(await seeding).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ hasCompletedOnboarding: true, numStartups: 2, hasSeenAutoDefaultNudge: true });
  });

  test("a lock that stays held is respected; one a dead process left is passed and kept", async () => {
    const file = path.join(tmpHome(), ".claude.json");
    fs.writeFileSync(file, "{}");
    fs.mkdirSync(`${file}.lock`);
    expect(await seedClaudeStartup(file, 0)).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe("{}");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.lock`, old, old);
    expect(await seedClaudeStartup(file, 0)).toBe(true);
    expect(fs.existsSync(`${file}.lock`)).toBe(true);
  });

  test("a symlinked config is guarded by the lock beside the link, the one Claude Code takes", async () => {
    const home = tmpHome();
    const file = path.join(home, ".claude.json");
    fs.mkdirSync(path.join(home, "dotfiles"));
    fs.writeFileSync(path.join(home, "dotfiles", "claude.json"), "{}");
    fs.symlinkSync(path.join(home, "dotfiles", "claude.json"), file);
    fs.mkdirSync(`${file}.lock`);
    expect(await seedClaudeStartup(file, 0)).toBe(false);
    fs.rmdirSync(`${file}.lock`);
    expect(await seedClaudeStartup(file, 0)).toBe(true);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(home).sort()).toEqual([".claude.json", "dotfiles"]);
  });
});
