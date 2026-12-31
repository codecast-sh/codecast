import { killIsolatedTmuxServer } from "./test-helpers/isolatedTmuxServer.js";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { injectViaTmux, inputGuard } from "./daemon.js";
import * as interactivePrompt from "./interactivePrompt.js";
import { shellQuote, spawnHarness, waitFor } from "./test-helpers/messagingHarness.js";
import { blockAt, functionBlock } from "./test-helpers/sourceRegion.js";
import { CLAUDE_BYPASS_WARNING_PANE } from "./test-helpers/trustDialogFrames.js";
import { claudeOfferKeepOption } from "./claudeOffers.js";
import { isClaudeBypassWarning, isClaudeOnboardingScreen } from "./tmuxPaneState.js";

// The warning only a bypass-mode launch draws. Launch answers it, so delivery
// does too; the card scraped from it asked the person to answer a launch dialog.

afterAll(killIsolatedTmuxServer);

const numbered = CLAUDE_BYPASS_WARNING_PANE.replace("❯ No, exit", "❯ 1. No, exit").replace("    Yes, I accept", "    2. Yes, I accept");
const question = "Ship the change?\n❯ 1. Deploy\n  2. Deny\nEnter to select · Esc to cancel";
const panes: [string, string][] = [["unnumbered", CLAUDE_BYPASS_WARNING_PANE], ["numbered", numbered]];
const fromSession = '<session-message from="jxsrc01">\nrun the tests\n</session-message>';

function warningPane(shape: string) {
  const cwd = mkdtempSync(join(tmpdir(), "codecast-bypass-warning-"));
  const statePath = join(cwd, "state.json");
  const fixture = fileURLToPath(new URL("./test-helpers/bypassWarningTui.ts", import.meta.url));
  const pane = spawnHarness({ cwd, jsonlPath: statePath, command: `exec bun ${[fixture, statePath, shape].map(shellQuote).join(" ")}` });
  const state = (): { screen: string; delivered: string[] } => JSON.parse(readFileSync(statePath, "utf8"));
  return { pane, state, target: `${pane.tmuxSession}:0.0`, done: () => { pane.tearDown(); rmSync(cwd, { recursive: true, force: true }); } };
}

describe("delivery into a pane at the bypass-permissions warning", () => {
  for (const [shape] of panes) {
    test.skipIf(!Bun.which("tmux")).each([["a session's", fromSession], ["a person's", "run the tests"]])(`${shape}: accepts it, then types %s message`, async (_who, content) => {
      const { pane, state, target, done } = warningPane(shape);
      try {
        await waitFor(() => pane.capturePane().includes("Enter to confirm"));
        await injectViaTmux(target, content, "claude");
        await waitFor(() => state().delivered.length > 0);
        expect(state().screen).toBe("composer");
        expect(state().delivered[0]).toContain("run the tests");
      } finally {
        done();
      }
    }, 60_000);
  }

  test.skipIf(!Bun.which("tmux"))("a question open below an answered warning still holds", async () => {
    const { pane, state, target, done } = warningPane("question");
    try {
      await waitFor(() => pane.capturePane().includes("Esc to cancel"));
      await expect(injectViaTmux(target, fromSession, "claude")).rejects.toThrow(/waiting for a human answer/);
      expect(state()).toEqual({ screen: "question", delivered: [] });
    } finally {
      done();
    }
  }, 60_000);

  test.each(panes)("%s: a paste that would land on it is still refused", async (_shape, pane) => {
    await expect(inputGuard(async () => pane)()).rejects.toThrow("human answer");
  });

  test.each(panes)("%s: only the painted dialog counts, not its words higher up", (_shape, pane) => {
    expect(isClaudeBypassWarning(pane, true)).toBe(true);
    expect(isClaudeBypassWarning(`${pane}\n${question}`, true)).toBe(false);
  });
});

const daemon = readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");

// Runs a slice of daemon.ts with its collaborators stubbed.
function lift(code: string, deps: Record<string, unknown>, result: string): any {
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(code);
  return new Function(...Object.keys(deps), `${js}; return ${result};`)(...Object.values(deps));
}

test.each(panes)("%s: a resumed session showing the warning is answered, not held", async (_shape, warning) => {
  const resume = functionBlock(daemon, "autoResumeSessionInner").text;
  const loop = blockAt(resume, resume.indexOf("    while (Date.now() - startTime < maxPollMs)")).text;
  const accepted: string[] = [];
  let polls = 0;
  const run = lift(`async function run() { const startTime = Date.now(), maxPollMs = 1000; let ready = false; ${loop} }`, {
    opts: undefined, tmuxSession: "target", agentType: "claude", shortId: "sid", sessionId: "sid", content: fromSession, fatalErrors: [], promptPattern: /[❯›]/,
    // The warning once, then nothing more to read: the loop's own deadline ends it.
    tmuxExec: async () => { if (polls++) throw new Error("done"); return { stdout: warning }; },
    acceptTrustPrompt: async (target: string) => { accepted.push(target); return true; },
    isClaudeBypassWarning, parseInteractivePrompt: interactivePrompt.parseInteractivePrompt,
    InputBlockedError: class extends Error {}, isCodexUpdateDialog: () => false, isMachineDeliveredMessage: () => false,
    isClaudeIdleResumeDialog: () => false, isDeliveryVerdict: () => false, parsePollMessage: () => null, isAgentLoginScreen: () => false, isClaudeOnboardingScreen: () => false, logDelivery: () => {},
  }, "run");
  await run();
  expect(accepted).toEqual(["target"]);
});

test.each([...panes, ["ordinary question", question]])("%s: only a real question becomes a card", async (shape, pane) => {
  let reachedCard = false;
  const check = lift(functionBlock(daemon, "checkForInteractivePrompt").text, {
    ...interactivePrompt, claudeOfferKeepOption, isClaudeBypassWarning, pendingInteractivePrompts: new Map(), findSessionFile: () => null,
    primeOpenTaskScan: async () => {}, tmuxExec: async () => ({ stdout: pane }), reconcileStatusFromPane: () => {}, log: () => {},
    // The first check after the launch dialogs: reaching it means a card was next.
    permissionRecordPending: { has: () => (reachedCard = true) },
    isClaudeOnboardingScreen, isAgentLoginScreen: () => false, isCodexUpdateDialog: () => false, isResumeCwdPicker: () => false,
    usageLimitMenuBanner: () => null, spendLimitDialogBanner: () => null,
  }, "checkForInteractivePrompt");
  await check("target", "sid", "conv", {}, 0);
  expect(reachedCard).toBe(shape === "ordinary question");
});
