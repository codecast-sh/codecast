import { shellQuote, spawnHarness, waitFor } from "./test-helpers/messagingHarness.js";
import { describe, expect, test } from "bun:test";
import { AGENT_CLIENTS } from "@codecast/shared/contracts";
import { classifyStartedPane, ensureTmuxReady, noteUnresolvablePane, planTrustPromptStep } from "./daemon.js";
import { classifyTmuxLiveState, extractTmuxLiveRegion, isCodexTrustDialog, isCodexUpdateDialog } from "./tmuxPaneState.js";
import { CODEX_TRUST_PANE_0169 } from "./test-helpers/trustDialogFrames.js";

// Codex 0.169 reworded its startup dialogs. Read as questions for a person,
// they held every message to the session behind a card (ct-117244). The older
// wordings are in daemon.tmux-classify.test.ts.

const live = (pane: string) => classifyTmuxLiveState(extractTmuxLiveRegion(pane));

describe("codex 0.169 update menu", () => {
  // No "Press enter to continue", no "available!".
  const UPDATE_MENU = `
  Update available · 0.169.0 → 0.180.0
  Release notes: https://github.com/openai/codex/releases/latest

› 1. Update now (runs \`bun install -g @openai/codex\`)
  2. Skip
  3. Skip until next version

  enter continue · esc skip`;

  test("is the update menu, which Escape skips", () => {
    expect(isCodexUpdateDialog(UPDATE_MENU)).toBe(true);
    expect(isCodexTrustDialog(UPDATE_MENU)).toBe(false);
    expect(live(UPDATE_MENU)).toBe("update_menu");
  });

  test("a question whose options mention an update stays a question", () => {
    const pane = "Which one?\n› 1. Update now\n  2. Skip\n  3. Something else\n  enter continue · esc skip";
    expect(isCodexUpdateDialog(pane)).toBe(false);
    expect(live(pane)).toBe("menu");
  });
});

describe("codex 0.169 folder-trust dialog", () => {
  test("is trust on the delivery path and the launch path", () => {
    expect(isCodexTrustDialog(CODEX_TRUST_PANE_0169)).toBe(true);
    expect(live(CODEX_TRUST_PANE_0169)).toBe("trust");
    expect(classifyStartedPane(CODEX_TRUST_PANE_0169, AGENT_CLIENTS.codex.promptReadyPattern)).toBe("trust");
  });

  test("is confirmed only with the highlight on the row that trusts", () => {
    expect(planTrustPromptStep(CODEX_TRUST_PANE_0169.split("\n"))).toEqual({ action: "confirm", option: "› 1. Trust and continue" });
    const onBack = CODEX_TRUST_PANE_0169.replace("› 1.", "  1.").replace("  2.", "› 2.");
    expect(planTrustPromptStep(onBack.split("\n"))).toEqual({ action: "move", key: "Up", times: 1 });
  });

  test("is known whatever its way back is called", () => {
    expect(isCodexTrustDialog(CODEX_TRUST_PANE_0169.replace("Back to Agent Command Center", "Quit").replace("esc back", "esc quit"))).toBe(true);
  });

  test("an agent's question that offers trust stays a question", () => {
    const pane = "How should I treat this folder?\n› 1. Trust and continue\n  2. Ask me each time\n  Enter to select · Esc to cancel";
    expect(isCodexTrustDialog(pane)).toBe(false);
    expect(live(pane)).not.toBe("trust");
  });
});

// Right after its trust dialog is accepted, Codex holds the first message in
// the composer until startup ends. Read as idle, the pane took the daemon's
// clearing keys and the message was deleted unsent.
describe("codex 0.169 holding a message until startup ends", () => {
  const WAITING = `
  >_ OpenAI Codex (v0.169.0)
     /tmp/work/repo

› first message

  gpt-5 default · /tmp/work/repo
  Waiting for startup  · esc cancel`;

  test("is starting, so no key is sent", () => {
    expect(live(WAITING)).toBe("starting");
  });

  // Five errors that count end in the pane being torn down, message and all.
  test("a long startup keeps the message waiting and the pane alive", async () => {
    const pane = spawnHarness({ command: `exec node -e ${shellQuote(`console.log(${JSON.stringify(WAITING)}); setInterval(() => {}, 1000)`)}` });
    try {
      await waitFor(() => live(pane.capturePane()) === "starting", { timeoutMs: 10_000 });
      const error: Error = await ensureTmuxReady(`${pane.tmuxSession}:0.0`, "codex").then(() => { throw new Error("read as ready"); }, (err) => err);
      expect(error.message).toMatch(/^AGENT_STDIN_NOT_READY: /);
      const store = new Map();
      expect([1, 2, 3, 4, 5, 6].some((i) => noteUnresolvablePane("s", error.message, i * 20_000, store))).toBe(false);
      expect(live(pane.capturePane())).toBe("starting");
    } finally {
      pane.tearDown();
    }
  }, 60_000);

  test("the same words in the transcript or a draft say nothing about startup", () => {
    const idle = WAITING.replace("  Waiting for startup  · esc cancel", "  ? for shortcuts");
    expect(live(idle)).toBe("idle");
    expect(live(idle.replace("     /tmp/work/repo", "  Waiting for startup  · esc cancel"))).toBe("idle");
    expect(live(idle.replace("first message", "why does it say Waiting for startup · esc cancel"))).toBe("idle");
  });
});
