import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isTitledRule } from "./interactivePrompt.js";
import { runningTriggerRuns } from "./triggerPane.js";
import { tmuxComposerHoldsPayload, tmuxComposerText, autoContinueArmedOnPane, inputGuard, classifyStartedPane, parsePermissionModeFooter, stepPermissionMode, clearUnresolvablePane, limitDialogOnPane, noteUnresolvablePane, paneContentAfterLaunchEcho, paneRebuildHold, parseInteractivePrompt, planHighlightStep, planTrustPromptStep, selectRowHasLabel } from "./daemon.js";
import { classifyGlyphlessClientPaneState, classifyLivePaneFor, classifyTmuxLiveState, composerScrolledPastCaret, GROK_TRUST_PANE_CAPTURE_LINES, isClaudeIdleResumeDialog, isClaudeRewindDialog, isGrokTrustDialog, isIdleResumeOptionRow, extractTmuxLiveRegion } from "./tmuxPaneState.js";
import { AGENT_CLIENTS } from "@codecast/shared/contracts";
import { CLAUDE_BYPASS_WARNING_PANE, CODEX_TRUST_PANE, GROK_TRUST_PANE } from "./test-helpers/trustDialogFrames.js";

// Real pane captures from cc-resume-f61304a3 (the session that surfaced this bug)
// and synthesized variants are used as test fixtures so the classifier is grounded
// in actual Claude Code TUI output rather than what we *think* it looks like.

const IDLE_PANE = `  Today (5/11): 1,564

  ────────────────────────────────────────
  Column 1: — routing_status='routed' (orphans)
  Today (5/11): 1,503

❯ Sample 100 of these 1500, look at the counter party agent runs and lets
  identify root cause for this - are they all old, check the rate of this issue
   in the last month

⏺ Bash(./xrun sql "
      -- Sample 100 uncovered routed needs, joined to their markets via
      need_set…)
  ⎿  Interrupted · What should Claude do instead?

❯ [Codecast import] This Claude session was truncated to avoid overly-long
  context (which can break Claude Code /compact).
  Original: 2216 messages. Included: last 1038 messages + first user message.

────────────────────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)               ● high · /effort
`;

const REWIND_PANE = `❯ [Codecast import] This Claude session was truncated to avoid overly-long
  context (which can break Claude Code /compact).
  Original: 2217 messages. Included: last 1038 messages + first user message.

────────────────────────────────────────────────────────────────────────────────
  Rewind

  Restore the code and/or conversation to the point before…

   ↑ 16 more above

    [Request interrupted by user]
    ⚠ No code restore

    [Codecast import] This Claude session was truncated to avoid overly-l…
    ⚠ No code restore

  ❯ (current)



  Enter to continue · Esc to cancel
`;

// What the LIVE interrupted dialog looks like: text appears in the input area
// (between the input-box separators), not as a transcript ⎿ tool-output line.
const INTERRUPTED_LIVE_PANE = `  ⎿  Some past tool output line that survives in transcript

────────────────────────────────────────────────────────────────────────────────
  Interrupted · What should Claude do instead?
────────────────────────────────────────────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`;

// CRITICAL fixture: the original bug. "Interrupted · What should Claude do
// instead?" appears in scrollback as a tool-result transcript line, but the
// live input box is empty. The old INTERRUPTED_PATTERN matched this and looped
// forever. The new classifier must return "idle".
const INTERRUPTED_IN_SCROLLBACK_ONLY = `❯ continue on this

⏺ Bash(./xrun sql "select * from foo")
  ⎿  Interrupted · What should Claude do instead?

⏺ Got it, here's a summary of where things stand.

────────────────────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`;

const BUSY_SPINNER_PANE = `❯ run the tests

⏺ Bash(bun test)
  ⎿  ⠹ Running…  (esc to interrupt)
`;

// The storm fixture (cc-resume-5caa8942): the agent is BUSY generating but
// still renders its input box for type-ahead. The spinner sits above the box
// and "esc to interrupt" sits in the footer below it — both OUTSIDE the
// box-body region. Slicing to the box body alone returned just "❯" and the
// classifier called it idle, so the daemon pasted a user turn into a mid-turn
// agent; the queued text never submitted to JSONL, never acked, and redelivered
// forever (each retry re-pasted → "not respondinghttps://…" pile-up).
const BUSY_WITH_INPUT_BOX_PANE = `⏺ Reading the delivery path now…

✻ Dilly-dallying… (1m 20s · ↓ 5.9k tokens · almost done thinking with high effort)

────────────────────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)               · esc to interrupt
`;

describe("extractTmuxLiveRegion", () => {
  test("returns content between the last two separators for an idle input box", () => {
    const region = extractTmuxLiveRegion(IDLE_PANE);
    expect(region).toContain("❯");
    expect(region).not.toContain("Interrupted");
    expect(region).not.toContain("Codecast import");
    expect(region).not.toContain("Sample 100");
  });

  test("returns content below the single separator when a modal replaces the input", () => {
    const region = extractTmuxLiveRegion(REWIND_PANE);
    expect(region).toContain("Rewind");
    expect(region).toContain("Enter to continue");
    // The Rewind dialog *legitimately* quotes prior user message previews
    // (including the "[Codecast import]" banner) in its option list — that's not
    // scrollback bleed, it's modal content. The classifier still returns "rewind"
    // because we check the Esc-to-cancel signature before anything else.
    expect(region).not.toContain("Original: 2217 messages");
  });

  test("strips scrollback that contains the 'Interrupted' transcript line", () => {
    const region = extractTmuxLiveRegion(INTERRUPTED_IN_SCROLLBACK_ONLY);
    expect(region).not.toContain("Interrupted");
    expect(region.trim()).toContain("❯");
  });

  test("falls back to a tight tail when no separators are visible (busy state)", () => {
    const region = extractTmuxLiveRegion(BUSY_SPINNER_PANE);
    expect(region).toContain("esc to interrupt");
  });

  test("keeps the footer below the input box so the busy marker survives", () => {
    // Regression: an agent generating with its input box visible must not look
    // idle. The "esc to interrupt" footer lives below the box, so the extracted
    // region has to reach past the bottom separator.
    const region = extractTmuxLiveRegion(BUSY_WITH_INPUT_BOX_PANE);
    expect(region).toContain("❯");
    expect(region).toContain("esc to interrupt");
    // The turn's own status line directly above the box rides in (since
    // v2.1.270 it is the only busy marker on the pane); the transcript above
    // it is scrollback and stays out.
    expect(region).toContain("Dilly-dallying");
    expect(region).not.toContain("Reading the delivery path");
  });
});

describe("classifyTmuxLiveState", () => {
  test("idle: empty prompt between separators", () => {
    const region = extractTmuxLiveRegion(IDLE_PANE);
    expect(classifyTmuxLiveState(region)).toBe("idle");
  });

  test("idle even when 'Interrupted' is in scrollback only (the original bug)", () => {
    const region = extractTmuxLiveRegion(INTERRUPTED_IN_SCROLLBACK_ONLY);
    expect(classifyTmuxLiveState(region)).toBe("idle");
  });

  // Captured 2026-09-30 from a session parked on Claude Code's auto-continue.
  // Its footer says "esc to cancel"; read as Rewind, delivery's Escape
  // cancelled the continue and the next one opened a real dialog.
  test("idle: Claude Code's armed auto-continue at a usage limit is not a Rewind dialog", () => {
    const pane = [
      "⏺ Usage limit reached · continuing automatically at 6:10pm · esc to cancel",
      "",
      "✻ Cogitated for 9m 52s · done 3:44 PM",
      "─".repeat(80),
      "❯ ",
      "─".repeat(80),
      "  ⚠ Usage limit reached · limit resets 6:10pm · clau.de/wrap-up",
      "    Continuing automatically at 6:10pm · esc to cancel · /usage-credits to continue now",
      "  fresh · session 99%, resets in 1h 25m · week 27%, resets in 6d 10h",
      "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents",
    ].join("\n");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(pane))).toBe("idle");
    expect(autoContinueArmedOnPane(extractTmuxLiveRegion(pane))).toBe(true);
  });

  // The footer of the seven panes found waiting on 2026-10-04 while a fresh
  // account was active. Delivery cancels this wait (one Escape) before pasting;
  // once cancelled, the transcript's record of it must not read as still armed.
  test("the armed wait is recognised in the live region only", () => {
    const armed = [
      "─".repeat(80),
      "❯ ",
      "─".repeat(80),
      "  ⚠ Usage limit reached · limit resets Oct 5 at 3pm",
      "    Continuing automatically at Oct 5 at 3pm · esc to cancel · /usage-credits to continue now",
    ].join("\n");
    expect(autoContinueArmedOnPane(extractTmuxLiveRegion(armed))).toBe(true);
    const cancelled = [
      "⏺ Usage limit reached · continuing automatically at 6:10pm · esc to cancel",
      "  ⎿  Automatic continue cancelled · /rate-limit-options to re-arm",
      "─".repeat(80),
      "❯ ",
      "─".repeat(80),
      "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents",
    ].join("\n");
    expect(autoContinueArmedOnPane(extractTmuxLiveRegion(cancelled))).toBe(false);
  });

  test("rewind: Restore dialog with 'Enter to continue · Esc to cancel'", () => {
    const region = extractTmuxLiveRegion(REWIND_PANE);
    expect(classifyTmuxLiveState(region)).toBe("rewind");
  });

  test("interrupted: live 'What should Claude do instead?' inside input region", () => {
    const region = extractTmuxLiveRegion(INTERRUPTED_LIVE_PANE);
    expect(classifyTmuxLiveState(region)).toBe("interrupted");
  });

  test("busy: spinner glyph or 'esc to interrupt'", () => {
    const region = extractTmuxLiveRegion(BUSY_SPINNER_PANE);
    expect(classifyTmuxLiveState(region)).toBe("busy");
  });

  // Claude Code v2.1.270: no "esc to interrupt" anywhere, the footer says
  // "← for agents", and the only sign of the running turn is its own status
  // line above the composer. Read as idle, the daemon skipped a user's Escape
  // (2026-09-14). The finished form of that line must still read idle.
  test("busy on Claude Code's own turn status line with no 'esc to interrupt'", () => {
    const running = `⏺ Bash(until [ -f /tmp/never ]; do sleep 2; done)

✶ Perambulating… (50s · ↓ 161 tokens)

────────────────────────────────────────
❯
────────────────────────────────────────
  claude2 · session 14%, resets in 4h 55m · week 53%, resets in 4d 19h
  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents
`;
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(running))).toBe("busy");
    const finished = running.replace("✶ Perambulating… (50s · ↓ 161 tokens)", "✻ Churned for 1s · done 10:22 AM");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(finished))).toBe("idle");
  });

  // On Linux the spinner cycles through a plain "*" where macOS draws ✳. A
  // read that landed on that frame took a hand in the middle of a long Bash
  // call for idle, and the line settled four Implement stations on Cam's box
  // as finished (ct-60376, ct-57854, ct-61269, ct-58286; captured on Ubuntu,
  // Claude Code 2.1.307, 2026-10-22).
  test("busy on the Linux spinner's plain asterisk frame", () => {
    const running = `  Printing 15 ticks, 8 seconds apart · 16s
  ⎿  $ for i in $(seq 1 15); do echo tick $i; sleep 8; done (12s · 3 lines)
     (ctrl+b ctrl+b (twice) to run in background)

* Percolating… (23s · ↓ 320 tokens)

──────────────────────────────────────────────────
❯
──────────────────────────────────────────────────
  session 9%, resets in 4h 38m · week 56%, resets in 5d 14h
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`;
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(running))).toBe("busy");
  });

  // While hooks run, Claude Code puts their progress ahead of the elapsed time
  // inside the parentheses. Read as idle, the pane reconcile settled a session
  // mid-turn and it sat in needs input for five minutes (2026-10-02, jx7f4ks).
  test("busy when the status line names running hooks before the elapsed time", () => {
    const running = `⏺ Running timeout 500 cast check web 2>&1 | grep -E "Extern…
  ⎿  $ timeout 500 cast check web 2>&1 | head

✻ Considering… (running PreToolUse hooks… 1/2 · 36m 18s · ↓ 14.1k tokens)

────────────────────────────────────────
❯
────────────────────────────────────────
  session 23%, resets in 3h 21m · week 10%, resets in 3d 15h
  ⏵⏵ bypass permissions on · 1 shell · ← for agents
`;
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(running))).toBe("busy");
    const finished = running.replace(/✻ Considering…[^\n]*/, "✻ Churned for 1s · done 10:22 AM");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(finished))).toBe("idle");
  });

  // Claude Code 2.1.284 renders queued messages, a "⎿ Tip:" line and notices
  // between the status line and the box. Read as idle, a busy agent's queued
  // message was judged lost and written a second time (2026-09-29, jx74ek4).
  test("busy when queued messages, a tip or a notice sit between the status line and the box", () => {
    const box = `────────────────────────────────────────
❯ Press up to edit queued messages
────────────────────────────────────────
  claude7 · session 74%, resets in 22m · week 68%, resets in 2d 17h
  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents
`;
    const queued = `⏺ Running Python sleep for 120 seconds · 20s
  ⎿  $ python3 -c "import time; time.sleep(120)" (18s)
     (ctrl+b ctrl+b (twice) to run in background)

❯ https://codecast.sh/conversation/jx79nxy make sure you get all of this out

  ctrl+enter to send now

· Gitifying… (3m 23s · ↓ 282 tokens)
  ⎿  Tip: Start with small features or bug fixes, tell Claude to propose a plan

${box}`;
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(queued))).toBe("busy");
    const notice = `⏺ Typechecking the committed tree in a scratch worktree · 1m 46s
  ⎿  $ git worktree add -q /tmp/ccv HEAD (1m 42s)

· Imagining… (8m 27s · ↓ 9.2k tokens)
                                                          ✔ Update installed · Restart to update
${box}`;
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(notice))).toBe("busy");
    const finished = queued.replace("· Gitifying… (3m 23s · ↓ 282 tokens)", "✻ Cooked for 3s · done 9:09 PM");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(finished))).toBe("idle");
    // A status-shaped line above the newest transcript item is scrollback.
    const quoted = `⏺ Bash(cat old-capture.txt)
  ⎿  captured:
✶ Perambulating… (50s · ↓ 161 tokens)
⏺ Done.

✻ Churned for 2s · done 9:12 PM
${box}`;
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(quoted))).toBe("idle");
  });

  test("busy even when the input box is visible (the storm bug)", () => {
    // A generating agent renders ❯ for type-ahead; without the footer this used
    // to classify "idle" and the daemon pasted into the busy agent.
    const region = extractTmuxLiveRegion(BUSY_WITH_INPUT_BOX_PANE);
    expect(classifyTmuxLiveState(region)).toBe("busy");
  });

  test("warning: 'Press enter to continue' banner", () => {
    // Warning may appear with the prompt also visible — classifier checks region
    // and returns 'idle' if the separator-bracketed body is empty. To exercise the
    // warning path, run the classifier directly on the warning text region.
    expect(classifyTmuxLiveState("  Update available: 1.1.36 → 1.1.40\n  Press enter to continue")).toBe("warning");
  });

  test("idle beats 'Update available' persistent footer when input prompt is visible", () => {
    // Regression: Claude Code's persistent footer renders "Update available! Run:
    // brew upgrade claude-code" below the input box on every turn when an update
    // is pending. It is NOT a blocking modal — the input prompt (❯) stays usable.
    // Pre-fix, the classifier matched /Update available/ first and returned
    // "warning", which made ensureTmuxReady press Enter against the still-visible
    // banner, loop 3x, throw AGENT_STUCK_WARNING (and in practice AGENT_BUSY when
    // the agent was also working), and abandon delivery — so no Codecast-launched
    // tmux session could ever receive a message while any Claude update was
    // available. Real blocker warnings replace the input box, so prompt-visible
    // is a reliable "no modal" signal.
    const region = "❯  \n──────────────\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\n     Update available! Run: brew upgrade claude-code";
    expect(classifyTmuxLiveState(region)).toBe("idle");
  });

  test("exited: 'Resume this session with:' surfaced in the live region", () => {
    expect(classifyTmuxLiveState("Resume this session with: claude --resume abc123")).toBe("exited");
  });

  test("rewind beats interrupted when both keywords would match (Rewind dialog mentions interrupted requests in its option list)", () => {
    const region = `  Rewind
  Restore conversation
   ↑ 16 more above
    [Request interrupted by user]
    What should Claude do instead?
  ❯ (current)
  Enter to continue · Esc to cancel`;
    expect(classifyTmuxLiveState(region)).toBe("rewind");
  });

  test("unknown: no recognizable pattern → defer rather than guess", () => {
    expect(classifyTmuxLiveState("  some weird state we have never seen before")).toBe("unknown");
  });

  test("idle tolerates cursor placeholder glyphs after ❯", () => {
    expect(classifyTmuxLiveState("❯ ▋")).toBe("idle");
    expect(classifyTmuxLiveState("❯ \n  ▎")).toBe("idle");
    expect(classifyTmuxLiveState("›  ")).toBe("idle");
  });

  test("draft text in the input still classifies as idle (paste path clears it)", () => {
    // Real example pulled from cc-resume-c712d5e0 — user had typed a follow-up
    // but not pressed Enter. The classifier must let this through; refusing would
    // strand any session where the user typed something then walked away.
    expect(classifyTmuxLiveState("❯ retry the frontend deploy")).toBe("idle");
    expect(classifyTmuxLiveState("❯ commit this")).toBe("idle");
    expect(classifyTmuxLiveState("❯ yes do it")).toBe("idle");
  });

  test("modal patterns still beat ❯-with-draft-text — modal check runs first", () => {
    // If a modal happens to render with ❯ AND a modal marker, the modal wins.
    expect(classifyTmuxLiveState("Interrupted prompt\n❯ \nWhat should Claude do instead?")).toBe("interrupted");
    expect(classifyTmuxLiveState("❯ (current)\nEsc to cancel")).toBe("rewind");
  });

  test("no prompt glyph + no modal marker → unknown (defer rather than guess)", () => {
    expect(classifyTmuxLiveState("  some weird state we have never seen")).toBe("unknown");
    expect(classifyTmuxLiveState("Files touched:\n  foo.ts\n  bar.ts")).toBe("unknown");
  });
});

const claudePane = (name: string) => fs.readFileSync(path.join(import.meta.dir, "__fixtures__", "claude-panes", name), "utf8");

// Real capture from cc-claude-gkvbs98a3t3m (2026-07-06): six named teammates
// split the daemon's default 80x24 window into 55x3 agent panes, squeezing the
// lead pane to 24 columns. At that width the footer truncates mid-word — the
// "esc to interrupt" busy marker is gone — and the teammate chip list renders
// below the footer. Busy/idle can no longer be read from the footer, so the
// chip list itself must carry the classification.
const TEAMMATE_SPLIT_PANE = `✢ Crunching… (4m 52s)
  ⎿  Tip: Use git
     worktrees to run
     multiple Claude
     sessions in
     parallel.

────────────────────────
❯
────────────────────────
  ⏵⏵ bypass         ·
  Update available! R…

  ⏺ main
  ◯ navigator   Run… 15s
  ◯ reviewer-1  Run… 14s
  ◯ reviewer-2  Run… 12s
  ◯ reviewer-3  Run… 11s
  ◯ reviewer-4  Run…  9s
                ↓ 1 more
`;

// The exact live region the daemon logged while conversation jx77h6jcsa0s was
// frozen (2026-07-07 00:03Z, "Unrecognized live UI in cc-claude-y59tvn8a0bhr:0.0"):
// the teammate split had shrunk the lead pane until its separators fell under
// the 20-char detection threshold, so the no-separator 5-line fallback saw
// nothing but the chip list. Pre-fix this classified "unknown" and every
// delivery deferred — the thread froze for hours until the user killed it.
const TEAMMATE_PANEL_ONLY_REGION = ` ◯ nav…
 ◯ rev…
 ◯ rev…
 ◯ rev…
        ↓ 2 more`;

describe("teammate panel (in-process agents)", () => {
  test("split-pane capture keeps the input box AND the chip list in the region", () => {
    const region = extractTmuxLiveRegion(TEAMMATE_SPLIT_PANE);
    expect(region).toContain("❯");
    expect(region).toContain("◯ navigator");
  });

  test("a squeezed lead mid-turn classifies busy by its status line, though the footer lost its busy marker", () => {
    const region = extractTmuxLiveRegion(TEAMMATE_SPLIT_PANE);
    expect(classifyTmuxLiveState(region)).toBe("busy");
  });

  // Real captures (2026-11-23) of leads whose turn had ended while their
  // background agents stayed listed under the footer, running, waiting or
  // finished. Each read busy, and the pane reconcile promoted the lead's
  // dormant or done declaration to working: 157c9d08 sat "working" for six
  // hours at an empty prompt. Prose, agent names, task titles and numbers are
  // replaced with neutral text; every line keeps its captured shape.
  test.each([
    "lead-idle-finished-agent-chip.txt",
    "lead-idle-running-agent-chips.txt",
    "lead-idle-agent-chip-tokens.txt",
    "lead-idle-agent-chips-background-tasks.txt",
    "idle-background-shell.txt",
  ])("a lead whose turn ended reads idle under its background work: %s", (name) => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(claudePane(name)))).toBe("idle");
  });

  test("the same chip panel under a running turn still reads busy", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(claudePane("lead-busy-agent-chips.txt")))).toBe("busy");
  });

  test("a question raised under the chip panel is still a menu", () => {
    const region = `${"─".repeat(80)}
 Which branch should land first?

 ❯ 1. integrate-w1
   2. integrate-w2

  ⏺ main
  ◯ integrate-w1  Integrate wave 1`;
    expect(classifyTmuxLiveState(region)).toBe("menu");
  });

  test("the exact chips-only region that froze jx77h6jcsa0s classifies busy, not unknown", () => {
    expect(classifyTmuxLiveState(TEAMMATE_PANEL_ONLY_REGION)).toBe("busy");
  });

  test("a single-teammate panel (⏺ main + one ◯ chip) also classifies busy", () => {
    expect(classifyTmuxLiveState("  ⏺ main\n  ◯ navigator   Run… 15s")).toBe("busy");
  });

  test("one stray ◯ line without any panel signature stays unknown", () => {
    expect(classifyTmuxLiveState("  ◯ some bullet in odd output")).toBe("unknown");
  });

  test("modal patterns still beat the chip list", () => {
    expect(classifyTmuxLiveState("  ◯ navigator   Run… 15s\n  ◯ reviewer-1  Run… 14s\nWhat should Claude do instead?")).toBe("interrupted");
  });
});

describe("end-to-end: the bug case", () => {
  test("the exact pane that bricked cc-resume-f61304a3 now classifies as idle", () => {
    // From `tmux capture-pane -p -J -t cc-resume-f61304a3:0.0 -S -15` taken
    // while the daemon was in the AGENT_INTERRUPTED loop.
    const buggedPane = `❯ Sample 100 of these 1500, look at the counter party agent runs and lets
  identify root cause for this - are they all old, check the rate of this issue
   in the last month

⏺ Bash(./xrun sql "
      -- Sample 100 uncovered routed needs, joined to their markets via
      need_set…)
  ⎿  Interrupted · What should Claude do instead?

❯ [Codecast import] This Claude session was truncated to avoid overly-long
  context (which can break Claude Code /compact).
  Original: 2216 messages. Included: last 1038 messages + first user message.

────────────────────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)               ● high · /effort
`;
    const region = extractTmuxLiveRegion(buggedPane);
    const state = classifyTmuxLiveState(region);
    expect(state).toBe("idle");
  });
});

describe("paneContentAfterLaunchEcho", () => {
  // Real pane capture from intern (2026-07-10): its zshrc sourced a bash-only
  // completions file, so every fresh tmux shell printed "command not found"
  // BEFORE the daemon's launch command ran. The whole-pane fatal scan matched
  // that noise on the first 250ms poll and killed every auto-resume of
  // cc-resume-6760480d in a loop — the web attach button never found the tmux.
  const RC_NOISE = `R () {
\tgit commit --all --message="$1" && git push && ssh -t host 'deploy'
}
/Users/ec2-user/.claude/hooks/peon-ping/completions.bash:28: command not found: complete
complete:13: command not found: compdef
~: env -u CLAUDECODE CLAUDE_CODE_RESUME_THRESHOLD_MINUTES=999999999 claude --resume 6760480d-2736-463c-ba12-e303c3cbf8de --model fable --permission-mode bypassPermissions
`;

  test("strips shell rc noise above the echoed launch command", () => {
    const scanned = paneContentAfterLaunchEcho(RC_NOISE);
    expect(scanned).not.toContain("command not found");
  });

  test("excludes the echo line itself (binary name, fancy-prompt ❯ glyph)", () => {
    const fancyPrompt = `❯ env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT gemini --resume latest\n`;
    const scanned = paneContentAfterLaunchEcho(fancyPrompt);
    expect(scanned).not.toContain("❯");
    expect(scanned).not.toContain("gemini");
  });

  test("keeps agent output below the echo, including real fatal errors", () => {
    const pane = RC_NOISE + `No conversation found with session ID 6760480d\n~: `;
    const scanned = paneContentAfterLaunchEcho(pane);
    expect(scanned).toContain("No conversation found");
  });

  test("returns the full pane when no echo is visible (TUI scrolled it away)", () => {
    const pane = "⏺ Bash(ls)\n────\n❯\n────\n";
    expect(paneContentAfterLaunchEcho(pane)).toBe(pane);
  });

  // A launch longer than the typed-line cap goes through a launch script, so the
  // pane echoes `. '<dir>/launch-scripts/<uuid>.sh'` and never `env -u CLAUDECODE`.
  // Real capture from the cloud Mac (2026-10-09): every resume of a migrated
  // session read the rc noise as a crash and the session restarted without its history.
  test("strips rc noise above a launch-script echo", () => {
    const pane = `/Users/codecast/.claude/hooks/peon-ping/completions.bash:28: command not found: complete
complete:13: command not found: compdef
codecast@ip-172-31-36-163 codecast-mv-a9dad4b2 % . '/Users/codecast/.codecast/launch-scripts/34fa668d-fbd4-4b4c-9d0e-0c7a1f7f4a11.sh'
`;
    expect(paneContentAfterLaunchEcho(pane)).not.toContain("command not found");
    expect(paneContentAfterLaunchEcho(pane + "No conversation found with session ID x\n")).toContain("No conversation found");
  });

  test("returns empty when the echo is the last line (command not yet executed)", () => {
    const pane = `~: env -u CLAUDECODE claude --resume abc`;
    expect(paneContentAfterLaunchEcho(pane)).toBe("");
  });
});

// 2026-08-21: the workspace trust prompt ends in "Enter to confirm · Esc to cancel",
// which the Rewind rule matched; the Escape we then sent is this dialog's "No,
// exit", so the agent quit and the resume looped. Trust must classify first.
test("workspace trust prompt classifies as trust, not rewind", () => {
  const region = [
    " Accessing workspace:",
    " /Users/dev/src/products/web",
    " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this folder first.",
    " Claude Code'll be able to read, edit, and execute files here.",
    " ❯ 1. Yes, I trust this folder",
    "   2. No, exit",
    " Enter to confirm · Esc to cancel",
  ].join("\n");
  expect(classifyTmuxLiveState(region)).toBe("trust");
});

// ── Agent update menu, and why Enter is the wrong key (ct-48187) ────────────
// Verbatim capture from `codex 0.147.0` launched with a CODEX_HOME whose
// version.json advertised 0.153.0. Two details matter and both are load-bearing:
// the selection cursor is '›' (U+203A), not '❯', and the footer says "Press
// enter to continue" while the cursor rests on "Update now". The pane therefore
// used to classify "idle" (any '›' read as a live composer), and would have
// classified "warning" without the cursor — and BOTH of those press Enter, which
// runs `bun install -g @openai/codex` inside the agent's pane.
const CODEX_UPDATE_MENU_PANE = `
  ✨ Update available! 0.147.0 -> 0.153.0

  Release notes: https://github.com/openai/codex/releases/latest

› 1. Update now (runs \`bun install -g @openai/codex\`)
  2. Skip
  3. Skip until next version

  Press enter to continue`;

describe("agent update menu", () => {
  test("classifies as update_menu, not idle and not warning", () => {
    const region = extractTmuxLiveRegion(CODEX_UPDATE_MENU_PANE);
    expect(classifyTmuxLiveState(region)).toBe("update_menu");
  });

  test("the '›' cursor alone must never read as an idle composer", () => {
    // The regression in one line: '›' is a menu cursor here, not a prompt.
    expect(classifyTmuxLiveState("› 1. Update now\n  2. Skip\n  Press enter to continue"))
      .not.toBe("idle");
  });

  test("a real composer showing '›' still reads idle", () => {
    // The narrow match must not cost us ordinary readiness detection.
    expect(classifyTmuxLiveState("› Ask Codex to do anything\n  gpt-5.6-sol · /tmp")).toBe("idle");
  });

  test("parseInteractivePrompt sees all three options and the cursor", () => {
    const prompt = parseInteractivePrompt(CODEX_UPDATE_MENU_PANE);
    expect(prompt).not.toBeNull();
    // Before the fix the '›' row failed the option regex, so the menu parsed as
    // two options with no cursor indicator.
    expect(prompt!.options.map(o => o.label)).toEqual([
      "Update now (runs `bun install -g @openai/codex`)",
      "Skip",
      "Skip until next version",
    ]);
  });
});

// ── Codex first-launch trust dialog (ct-49609) ─────────────────────────────
// The frame is shared with the started-pane suite (test-helpers), because the
// launch path classifies the same screen (ct-49749).
//
// It looks like the update menu — a numbered option row carrying the '›'
// cursor, footer "Press enter to continue" — so it classified update_menu and
// the corrective sent Escape, which is this dialog's "No, quit". A cold codex
// pane in a directory codex had not seen parked and delivery deferred until the
// budget ran out.

describe("codex trust dialog", () => {
  test("the question itself is out of the live region — only the options are in view", () => {
    // Why the classifier keys on the option wording rather than the question:
    // codex renders the question five lines above the menu, and the live region
    // is the tight tail (no box separators on this pane).
    const region = extractTmuxLiveRegion(CODEX_TRUST_PANE);
    expect(region).not.toContain("Do you trust the contents of this directory?");
    expect(region.split("\n")).toEqual([
      "",
      "› 1. Yes, continue",
      "  2. No, quit",
      "",
      "  Press enter to continue",
    ]);
  });

  test("classifies as trust, not update_menu", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(CODEX_TRUST_PANE))).toBe("trust");
  });

  test("the corrective answers Enter on the Yes row, never Escape", () => {
    expect(planTrustPromptStep(CODEX_TRUST_PANE.split("\n"))).toEqual({
      action: "confirm",
      option: "› 1. Yes, continue",
    });
  });

  test("'> You are in <cwd>' is not mistaken for the highlight", () => {
    // That line carries a bare '>' five rows above the menu. Read as the
    // highlight it sent Down keystrokes at a dialog already sitting on "Yes".
    const onQuit = CODEX_TRUST_PANE.replace("› 1. Yes, continue", "  1. Yes, continue")
      .replace("  2. No, quit", "› 2. No, quit");
    expect(planTrustPromptStep(onQuit.split("\n"))).toEqual({ action: "move", key: "Up", times: 1 });
  });

  test("codex's update menu is untouched by the trust rule", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(CODEX_UPDATE_MENU_PANE))).toBe("update_menu");
  });
});

// ── Grok first-launch folder-trust dialog (jx702ea, 2026-09-16) ────────────
// Full-screen y/n, no cursor, options ~40 rows above the footer. The live
// region is only the version footer, so classifyTmuxLiveState cannot see it;
// grok classifies whole-pane via classifyLivePaneFor.

describe("grok trust dialog", () => {
  const grokReady = AGENT_CLIENTS.grok.promptReadyPattern;

  test("the live region is only the footer — the options are not in view", () => {
    const region = extractTmuxLiveRegion(GROK_TRUST_PANE);
    expect(region).not.toContain("Yes, proceed");
    expect(region).toContain("Grok Build");
  });

  test("a 25-line tail misses the options; the grok capture budget sees them", () => {
    const lines = GROK_TRUST_PANE.replace(/\s+$/, "").split("\n");
    expect(isGrokTrustDialog(lines.slice(-25).join("\n"))).toBe(false);
    expect(GROK_TRUST_PANE_CAPTURE_LINES).toBeGreaterThanOrEqual(80);
    expect(isGrokTrustDialog(lines.slice(-GROK_TRUST_PANE_CAPTURE_LINES).join("\n"))).toBe(true);
  });

  test("whole-pane grok classification is trust, not unknown", () => {
    expect(isGrokTrustDialog(GROK_TRUST_PANE)).toBe(true);
    expect(classifyGlyphlessClientPaneState(GROK_TRUST_PANE, grokReady)).toBe("trust");
    expect(classifyLivePaneFor("grok", GROK_TRUST_PANE)).toBe("trust");
  });

  test("codex's numbered trust dialog is not grok's", () => {
    expect(isGrokTrustDialog(CODEX_TRUST_PANE)).toBe(false);
  });

  test("an idle grok composer is not a trust dialog", () => {
    const idle = "│ ❯ \nShift+Tab:mode  │  Ctrl+x:shortcuts\n  Grok Build  1.0.30 [stable]";
    expect(isGrokTrustDialog(idle)).toBe(false);
    expect(classifyLivePaneFor("grok", idle)).toBe("idle");
  });

  test("parseInteractivePrompt does not mint a card for grok's y/n dialog", () => {
    // No numbered rows, no cursor, no "Press enter to continue" — holding this
    // as a human question is how the first delivery parked (jx702ea).
    expect(parseInteractivePrompt(GROK_TRUST_PANE)).toBeNull();
    expect(parseInteractivePrompt(GROK_TRUST_PANE, true)).toBeNull();
  });

  test("the highlight walker cannot confirm grok's dialog (no cursor — send y)", () => {
    expect(planTrustPromptStep(GROK_TRUST_PANE.split("\n")).action).toBe("none");
  });
});

// ── A resuming codex pane is not idle (ct-49614) ───────────────────────────
// Verbatim captures from `codex resume <id>` on codex-cli 0.153.4, taken by the
// D0 matrix's resume cell at 1.65s and 2.9s after the pane was rebuilt. The TUI
// paints its composer while the session still replays, so the ›-glyph rule read
// both frames "idle" and the injection pre-flight pasted into a composer the
// end-of-replay redraw then discarded — losing the message and leaving every
// retry to stack another copy at the prompt.
const CODEX_RESUMING_PANE = `
╭───────────────────────────────────────╮
│ >_ OpenAI Codex (v0.153.4)            │
│                                       │
│ model:     loading   /model to change │
│ directory: loading                    │
╰───────────────────────────────────────╯
  Resuming session…

› Ask Codex to do anything

  ? for shortcuts`;

// The same pane 1.3s later: codex has repainted its header, so the capture now
// holds two frames. The marker read from the newest frame is still live.
const CODEX_RESUMING_PANE_REPAINTED = `${CODEX_RESUMING_PANE}
╭─────────────────────────────────────────────────────────╮
│ >_ OpenAI Codex (v0.153.4)                              │
│                                                         │
│ model:       loading   /model to change                 │
│ directory:   /private/var/folders/…/matrix-codex-NDqA2Z │
│ permissions: YOLO mode                                  │
╰─────────────────────────────────────────────────────────╯
  Resuming session…

› Ask Codex to do anything

  ? for shortcuts`;

// And once the replay is over: the "Resuming session…" lines are scrollback
// above the newest header box, and the pane is genuinely ready.
const CODEX_RESUMED_PANE = `${CODEX_RESUMING_PANE_REPAINTED}
╭─────────────────────────────────────────────────────────╮
│ >_ OpenAI Codex (v0.153.4)                              │
│                                                         │
│ model:       matrix   /model to change                  │
│ directory:   /private/var/folders/…/matrix-codex-NDqA2Z │
│ permissions: YOLO mode                                  │
╰─────────────────────────────────────────────────────────╯

› matrix-preresume-57a5e763: first turn


› Ask Codex to do anything

  matrix default · /tmp/matrix-codex-NDqA2Z`;

// codex-cli 0.169 owns the whole screen: the marker stays at the top and the
// composer sits at the bottom, a screen apart. It paints this for up to 2.5s
// before exiting with "No saved session found" (ct-116387).
const CODEX_FULL_SCREEN_RESUMING_PANE = `
  >_ OpenAI Codex (v0.169.0)
     /tmp/cxrepro/cwd
  Resuming session…
${"\n".repeat(40)}
› Ask Codex to do anything

  ? for shortcuts`;

describe("codex resume", () => {
  test("a full-screen pane still replaying is 'starting', and idle once its history is painted", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(CODEX_FULL_SCREEN_RESUMING_PANE))).toBe("starting");
    const resumed = CODEX_FULL_SCREEN_RESUMING_PANE.replace("  Resuming session…", "  permissions: YOLO mode\n\n› Resuming session was slow\n\n• So it was.");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(resumed))).toBe("idle");
  });

  test("a pane still replaying its session is 'starting', not idle", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(CODEX_RESUMING_PANE))).toBe("starting");
  });

  test("a repaint that leaves the earlier frame in the capture still reads 'starting'", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(CODEX_RESUMING_PANE_REPAINTED))).toBe("starting");
  });

  test("a finished replay reads idle — the marker above the newest frame is scrollback", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(CODEX_RESUMED_PANE))).toBe("idle");
  });
});

// tr-15620 (2026-12-16): a message to a running trigger run hit five unreadable
// injects (its print-mode pane has no composer) and the rebuild killed the run.
describe("paneRebuildHold", () => {
  test("the pane of a trigger run the scheduler is running is never torn down", () => {
    runningTriggerRuns.add("ct-claude-8kgpnw");
    try {
      expect(paneRebuildHold("4ab48c20-run", "ct-claude-8kgpnw")).toBe("is a running trigger run");
    } finally {
      runningTriggerRuns.delete("ct-claude-8kgpnw");
    }
    expect(paneRebuildHold("4ab48c20-run", "ct-claude-8kgpnw")).toBeNull();
  });
  test("a trigger run's process found without its pane is held by its session id", () => {
    runningTriggerRuns.add("4ab48c20-run");
    try {
      expect(paneRebuildHold("4ab48c20-run", null)).toBe("is a running trigger run");
    } finally {
      runningTriggerRuns.delete("4ab48c20-run");
    }
    expect(paneRebuildHold("4ab48c20-run", null)).toBeNull();
  });
  test("background work holds the pane; an idle interactive pane may be rebuilt", () => {
    expect(paneRebuildHold("s1", "cc-claude-x", { busy: () => true, triggerRun: () => false })).toBe("holds open background work");
    expect(paneRebuildHold("s1", "cc-claude-x", { busy: () => false, triggerRun: () => false })).toBeNull();
  });
});

// ── Deferral is finite (ct-48187) ──────────────────────────────────────────
describe("noteUnresolvablePane", () => {
  test("rebuilds only after the threshold, counting well-spaced failures", () => {
    const store = new Map<string, { count: number; last: number }>();
    const results = [1, 2, 3, 4, 5].map(i =>
      noteUnresolvablePane("s1", "AGENT_UNKNOWN_STATE: deferring", 20_000 * i, store),
    );
    expect(results).toEqual([false, false, false, false, true]);
  });

  test("a burst during one slow boot counts once, not five times", () => {
    // The first deploy tore down a pane that was merely booting: it failed this
    // check five times in four seconds while its TUI painted.
    const store = new Map<string, { count: number; last: number }>();
    const burst = [0, 900, 1800, 2700, 3600, 4500].map(t =>
      noteUnresolvablePane("s1", "AGENT_UNKNOWN_STATE: deferring", t, store),
    );
    expect(burst).toEqual([false, false, false, false, false, false]);
    expect(store.get("s1")!.count).toBe(1);
  });

  test("a pane that recovered in between starts a fresh streak", () => {
    const store = new Map<string, { count: number; last: number }>();
    noteUnresolvablePane("s1", "AGENT_UNKNOWN_STATE", 0, store);
    noteUnresolvablePane("s1", "AGENT_UNKNOWN_STATE", 20_000, store);
    // Long gap: unrelated failures must not accumulate into a teardown.
    expect(noteUnresolvablePane("s1", "AGENT_UNKNOWN_STATE", 60 * 60_000, store)).toBe(false);
    expect(store.get("s1")!.count).toBe(1);
  });

  test("a success clears the streak", () => {
    const store = new Map<string, { count: number; last: number }>();
    for (const i of [1, 2, 3, 4]) noteUnresolvablePane("s1", "AGENT_STUCK_WARNING", 20_000 * i, store);
    clearUnresolvablePane("s1", store);
    expect(noteUnresolvablePane("s1", "AGENT_STUCK_WARNING", 100_000, store)).toBe(false);
  });

  test("ignores errors that already terminate in a rebuild", () => {
    const store = new Map<string, { count: number; last: number }>();
    for (const i of [1, 2, 3, 4, 5, 6]) {
      expect(noteUnresolvablePane("s1", "SESSION_EXITED: no agent process in the pane", 20_000 * i, store)).toBe(false);
    }
  });

  test("counts every state we cannot act on", () => {
    for (const err of ["AGENT_UNKNOWN_STATE: deferring", "AGENT_NOT_READY: live state", "AGENT_STUCK_WARNING: x", "AGENT_CAPTURE_FAILED: x"]) {
      const store = new Map<string, { count: number; last: number }>();
      const last = [1, 2, 3, 4, 5].map(i => noteUnresolvablePane("s", err, 20_000 * i, store)).pop();
      expect(last).toBe(true);
    }
  });
});


// ── Workspace trust dialog (jx745rs5, 2026-09-03) ──────────────────────────
// Verbatim from Claude Code 2.1.259 in an untrusted directory. The detail that
// caused the outage: "No, exit" is the DEFAULT highlight, so the blind Enter the
// daemon used to send chose it and the agent quit. Escape is the same option by
// another name. Both keys act on a selection nobody read.
const TRUST_DIALOG = [
  " Accessing workspace:",
  " /Users/dev/src/bookmark",
  " Quick safety check: Is this a project you created or one you trust?",
  " Claude Code'll be able to read, edit, and execute files here.",
  " Security guide",
  " \u276f No, exit",
  "   Yes, I trust this folder",
  " Enter to confirm \u00b7 Esc to cancel",
];

// Verbatim from Claude Code 2.1.357 in a git repository it does not trust yet
// (jx77qg7, 2026-12-23): new wording, no "Quick safety check". Read as Rewind, the
// Escape it got is "No, exit", so one session was resumed and quit 6,481 times.
const REPOSITORY_TRUST_DIALOG = [
  "\u2500".repeat(80),
  " Trust this repository?",
  " /home/ubuntu/src/app",
  " Files here can run code without asking. Learn more",
  " \u276f No, exit",
  "   Yes, I trust this repository",
  " enter to confirm \u00b7 esc to cancel",
];

describe("the repository wording of the trust dialog", () => {
  test("is trust, not rewind", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(REPOSITORY_TRUST_DIALOG.join("\n")))).toBe("trust");
  });

  test("moves onto the affirmative option", () => {
    expect(planTrustPromptStep(REPOSITORY_TRUST_DIALOG)).toEqual({ action: "move", key: "Down", times: 1 });
  });

  test("the words in a conversation are not the dialog", () => {
    const talk = ["\u25cf Should I trust this repository? Yes, I trust this repository's tests.", "\u2500".repeat(80), "\u276f ", "\u2500".repeat(80), "  ? for shortcuts"].join("\n");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(talk))).toBe("idle");
  });
});

describe("planTrustPromptStep", () => {
  test("moves the highlight onto the affirmative option instead of confirming", () => {
    expect(planTrustPromptStep(TRUST_DIALOG)).toEqual({ action: "move", key: "Down", times: 1 });
  });

  test("confirms only once the highlight is on the affirmative option", () => {
    const moved = TRUST_DIALOG.map(l =>
      l.includes("No, exit") ? "   No, exit" : l.includes("Yes, I trust") ? " \u276f Yes, I trust this folder" : l);
    expect(planTrustPromptStep(moved)).toEqual({
      action: "confirm",
      option: "\u276f Yes, I trust this folder",
    });
  });

  test("presses nothing when the highlight is not visible", () => {
    const noCursor = TRUST_DIALOG.map(l => l.replace("\u276f", " "));
    expect(planTrustPromptStep(noCursor).action).toBe("none");
  });

  test("presses nothing on a dialog with no affirmative option", () => {
    // A future dialog we do not understand must not be answered by guessing.
    expect(planTrustPromptStep([" \u276f No, exit", " Enter to confirm"]).action).toBe("none");
  });

  test("walks upward when the affirmative option is above the highlight", () => {
    expect(planTrustPromptStep(["   Yes, I trust this folder", " \u276f No, exit"]))
      .toEqual({ action: "move", key: "Up", times: 1 });
  });
});

// Claude Code 2.1.270's effort recommendation (real capture, 2026-09-14). Its
// highlight is the composer's ❯ glyph, which read as "idle", so delivery pasted
// into the dialog and rewrote the message every few seconds.
const EFFORT_DIALOG_TAIL = [
  "✻ Cooked for 1s · done 3:48 PM",
  "",
  "─".repeat(214),
  " We recommend Opus 5 at medium effort",
  "",
  "   Opus 5 at medium effort is faster and uses fewer tokens so that you can get more tasks done. Run /effort to toggle.",
  "",
  "   ❯ Keep high",
  "     Switch Opus 5 to medium effort",
  "",
  "",
].join("\n");

describe("unnumbered select dialog", () => {
  test("classifies as a menu only a human can answer, not idle", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(EFFORT_DIALOG_TAIL))).toBe("menu");
  });

  test("a composer holding a draft stays idle", () => {
    const composer = ["─".repeat(80), "❯ Keep high", "─".repeat(80), "  ? for shortcuts"].join("\n");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(composer))).toBe("idle");
  });

  test("the highlight walks to the chosen label, then confirms", () => {
    const lines = EFFORT_DIALOG_TAIL.split("\n");
    const target = (line: string) => selectRowHasLabel(line, "Switch Opus 5 to medium effort");
    expect(planHighlightStep(lines, target)).toEqual({ action: "move", key: "Down", times: 1 });
    const moved = lines.map((l) => l === "   ❯ Keep high" ? "     Keep high" : l === "     Switch Opus 5 to medium effort" ? "   ❯ Switch Opus 5 to medium effort" : l);
    expect(planHighlightStep(moved, target)).toEqual({ action: "confirm", option: "❯ Switch Opus 5 to medium effort" });
  });

  test("a label that is only in the title is never confirmed", () => {
    expect(planHighlightStep(EFFORT_DIALOG_TAIL.split("\n"), (l) => selectRowHasLabel(l, "Medium")).action).toBe("none");
  });
});

describe("parsePermissionModeFooter", () => {
  test("names every mode Claude Code paints in its footer", () => {
    expect(parsePermissionModeFooter("❯\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents")).toBe("bypassPermissions");
    expect(parsePermissionModeFooter("  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents")).toBe("auto");
    expect(parsePermissionModeFooter("  ⏸ manual mode on · ← for agents")).toBe("default");
    expect(parsePermissionModeFooter("  ⏵⏵ accept edits on (shift+tab to cycle)")).toBe("acceptEdits");
    expect(parsePermissionModeFooter("  ⏸ plan mode on (shift+tab to cycle)")).toBe("plan");
  });

  test("a fresh default session paints no mode line", () => {
    expect(parsePermissionModeFooter("❯\n  ? for shortcuts")).toBeUndefined();
  });

  test("the live footer (lowest line) wins over one scrolled into history", () => {
    expect(parsePermissionModeFooter("  ⏸ plan mode on\nsome output\n  ⏵⏵ auto mode on (shift+tab to cycle)")).toBe("auto");
  });
});

describe("stepPermissionMode", () => {
  // Claude Code 2.1.269 with bypass enabled, measured 2026-09-12.
  const CC_2_1_CYCLE = ["bypassPermissions", "auto", "default", "acceptEdits", "plan"] as const;
  function fakePane(cycle: readonly string[], startAt: string, opts?: { deaf?: boolean }) {
    let idx = cycle.indexOf(startAt);
    let presses = 0;
    return {
      presses: () => presses,
      io: {
        press: async () => { presses++; if (!opts?.deaf) idx = (idx + 1) % cycle.length; },
        readMode: async () => cycle[idx] as any,
        sleep: async () => {},
      },
    };
  }

  test("one press reports where the TUI's own cycle landed, never a predicted order", async () => {
    const pane = fakePane(CC_2_1_CYCLE, "bypassPermissions");
    expect(await stepPermissionMode(pane.io)).toEqual({ mode: "auto", presses: 1 });
    expect(await stepPermissionMode(pane.io)).toEqual({ mode: "default", presses: 1 });
  });

  test("a target keeps pressing until the footer names it", async () => {
    const pane = fakePane(CC_2_1_CYCLE, "acceptEdits");
    expect(await stepPermissionMode(pane.io, "bypassPermissions")).toEqual({ mode: "bypassPermissions", presses: 2 });
    expect(pane.presses()).toBe(2);
  });

  test("already on the target: no press at all", async () => {
    const pane = fakePane(CC_2_1_CYCLE, "plan");
    expect(await stepPermissionMode(pane.io, "plan")).toEqual({ mode: "plan", presses: 0 });
    expect(pane.presses()).toBe(0);
  });

  test("a launch without bypass in its cycle stops after one full lap, back where it started", async () => {
    const pane = fakePane(["default", "acceptEdits", "plan"], "plan");
    const out = await stepPermissionMode(pane.io, "bypassPermissions");
    expect(out).toEqual({ error: "bypass permissions is not in this session's shift+tab cycle" });
    expect(await pane.io.readMode()).toBe("plan");
  });

  test("a press the footer never reflects is reported, not retried", async () => {
    const pane = fakePane(CC_2_1_CYCLE, "auto", { deaf: true });
    const out = await stepPermissionMode(pane.io, undefined, { settleMs: 0 });
    expect("error" in out).toBe(true);
    expect(pane.presses()).toBe(1);
  });
});

// Claude Code's safeguards interstitial (real capture, 2026-09-15). Its cursor
// row "❯ 1. Switch to Opus 4.8" read as an idle composer, and the API retry
// banner under it read as a live spinner, so the daemon pasted a message into
// the dialog and every later message waited hours behind that paste.
const SESSION_PAUSED_PANE = [
  "  Reading Web B's health feeder and how singleton meta slots initialise",
  "  ⎿  $ cat hooks/useSyncOrgHealth.ts; echo \"=== meta keys ===\"; grep -n META store/inboxStore.ts | head -6",
  "",
  "─".repeat(120),
  " Session paused",
  "",
  "  Fable 5.1's safeguards flagged this message. Our intentionally broad safeguards allow us to deliver more capabilities faster, but can sometimes flag legitimate coding, cybersecurity, and biology tasks. Send feedback",
  "  with /feedback or learn more",
  "",
  "  Details: `[cyber]`",
  "",
  "  ❯ 1. Switch to Opus 4.8",
  "    2. Edit prompt and retry with Fable 5.1",
  "",
  "✻ Waiting for API response · will retry in 2m 40s · check your network",
].join("\n");

describe("safeguards Session paused interstitial", () => {
  test("classifies as menu, with and without the API retry banner", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(SESSION_PAUSED_PANE))).toBe("menu");
    const settled = SESSION_PAUSED_PANE.replace(/\n✻ Waiting for API response[^\n]*/, "");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(settled))).toBe("menu");
  });

  test("the paste guard parses it as a dialog despite the retry banner", () => {
    for (const structural of [false, true]) {
      const prompt = parseInteractivePrompt(SESSION_PAUSED_PANE, structural);
      expect(prompt?.options.map((o) => o.label)).toEqual(["Switch to Opus 4.8", "Edit prompt and retry with Fable 5.1"]);
    }
  });

  test("a real turn status line under a scrolled menu still proves a live composer", () => {
    const scrolled = SESSION_PAUSED_PANE.replace(/\n✻ Waiting for API response[^\n]*/, "\n✶ Perambulating… (50s · ↓ 161 tokens)");
    expect(parseInteractivePrompt(scrolled)).toBeNull();
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(scrolled))).toBe("busy");
  });
});

describe("Claude Code's bypass-permissions warning (ct-55193)", () => {
  test("reads as a confirmation to accept, never as the Rewind modal Escape would cancel", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(CLAUDE_BYPASS_WARNING_PANE))).toBe("trust");
  });

  test("a freshly launched pane showing it is answered, not left booting", () => {
    expect(classifyStartedPane(CLAUDE_BYPASS_WARNING_PANE, /❯/)).toBe("trust");
  });

  test("the answer moves the highlight off the default No, exit onto Yes, I accept", () => {
    const lines = CLAUDE_BYPASS_WARNING_PANE.split("\n");
    expect(planTrustPromptStep(lines)).toEqual({ action: "move", key: "Down", times: 1 });
    const moved = lines.map((l) => l.replace("❯ No, exit", "  No, exit").replace("  Yes, I accept", "❯ Yes, I accept"));
    expect(planTrustPromptStep(moved)).toEqual({ action: "confirm", option: expect.stringContaining("Yes, I accept") });
  });
});

// Captured 2026-10-04 from a pane parked on Claude Code 2.1.289's limit dialog.
const LIMIT_DIALOG_PANE = [
  "  ⎿  You've hit your weekly limit · resets Oct 5 at 3pm (America/New_York)",
  "✻ Cooked for 8m 31s · done 8:00 AM · 1 shell still running",
  "▔".repeat(120),
  "   What do you want to do?",
  "   ❯ 1. Stop and wait for limit to reset",
  "     2. Wait here, then continue automatically at Oct 5 at 3pm",
  "     3. Switch to usage credits",
  "   Enter to confirm · Esc to cancel",
].join("\n");

describe("Claude Code's limit dialog (2026-10-04)", () => {
  test("is a park dismissed with Escape, not a Rewind modal or a question", () => {
    expect(limitDialogOnPane(LIMIT_DIALOG_PANE)).toBe(true);
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(LIMIT_DIALOG_PANE))).toBe("limit_dialog");
  });

  test("with no usage credits to offer, its two rows are still the park", () => {
    // Oct 26: a line build read this as a question and its station settled on needs_input in 90s.
    const twoRows = LIMIT_DIALOG_PANE
      .replace("resets Oct 5 at 3pm (America/New_York)", "resets Oct 28, 10pm (UTC)")
      .replace("Wait here, then continue automatically at Oct 5 at 3pm", "Wait here, then continue automatically at Oct 28, 10pm")
      .replace("     3. Switch to usage credits\n", "");
    expect(limitDialogOnPane(twoRows)).toBe(true);
  });

  test("an ordinary numbered question is not one", () => {
    const question = LIMIT_DIALOG_PANE
      .replace("Stop and wait for limit to reset", "Keep the old schema")
      .replace("Wait here, then continue automatically at Oct 5 at 3pm", "Migrate now")
      .replace("Switch to usage credits", "Ask me later");
    expect(limitDialogOnPane(question)).toBe(false);
  });
});

// A typed draft renders in full, so a long one makes the composer box taller
// than the live region's 25-line tail: only the box's bottom rule is in it.
// jx76rqh held two messages for 90 minutes on exactly this pane.
describe("a composer box taller than the live tail", () => {
  const rule = "─".repeat(120);
  const draft = Array.from({ length: 40 }, (_, i) => `  line ${i} of a long typed report from a worker session`);
  const pane = (footer: string[]) => [
    "⏺ Checks: 310 tests pass across these changes.",
    "✻ Cogitated for 29m 14s · done 11:24 AM",
    rule,
    "❯ <session-message from=\"jx7f680\">",
    ...draft,
    "  </session-message>",
    rule,
    ...footer,
  ].join("\n");

  test("reads as the idle composer holding the draft", () => {
    const region = extractTmuxLiveRegion(pane(["  session 34%, resets in 2h 55m", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"]));
    expect(region).toContain("❯ <session-message");
    expect(classifyTmuxLiveState(region)).toBe("idle");
  });

  test("a report divider inside the draft is not a composer boundary", () => {
    const screen = pane(["  ⏵⏵ bypass permissions on (shift+tab to cycle)"])
      .replace("  </session-message>", `  ${"─".repeat(40)}\n  check: prompt fidelity\n  </session-message>`);
    const region = extractTmuxLiveRegion(screen);
    expect(region).toContain("❯ <session-message");
    expect(classifyTmuxLiveState(region)).toBe("idle");
  });

  test("a dialog under a lone rule is still read as that dialog", () => {
    const region = extractTmuxLiveRegion(pane([" Do you want to proceed?", " ❯ 1. Yes", "   2. No", " Esc to cancel · Tab to amend"]));
    expect(region).not.toContain("<session-message");
  });
});

// Real tail of cc-claude-ygh6wn8hrdd4 after an idle compaction (2026-11-07):
// the status line is painted over the composer's top rule. Read as a lone
// footer rule, the pane classified "unknown" and held five messages for hours.
describe("a composer whose top rule a status line painted over", () => {
  const pane = [
    "⏺ Task \"until ! pgrep -f \"cast check backend\" >/dev/null; do sleep 20; done\" still running in background",
    "",
    "⏺ Compacted while idle, before the prompt cache expired · turn off with \"idleCompaction\": false in settings.json",
    "",
    `✽─Jitterbugging… ───────────────────────────1──────4──13${"─".repeat(160)}`,
    "❯ ",
    "─".repeat(218),
    "  week 59%, resets in 47m",
    "  ⏵⏵ bypass permissions on · 9 shells",
  ].join("\n");

  test("keeps the composer in the live region", () => {
    expect(extractTmuxLiveRegion(pane)).toContain("❯ ");
  });

  test("reads busy, so delivery pastes into type-ahead instead of deferring", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(pane))).toBe("busy");
  });
});

describe("Claude idle-resume dialog", () => {
  const pane = [
    "Resume this conversation?",
    "This conversation has been inactive for 33d 16h 10m and is 354.6k tokens long. Resuming it will use about 6% of your 5-hour usage limit.",
    "❯ 1. Resume",
    "  2. Start a new conversation   Claude can look this one up if you refer to it later",
    "Enter to select · Esc to cancel",
  ].join("\n");

  test("is recognized by its inactivity line and its start-new option", () => {
    expect(isClaudeIdleResumeDialog(pane)).toBe(true);
    expect(isClaudeIdleResumeDialog("Resume from summary?\n❯ 1. Resume from summary\n  2. Resume full session")).toBe(false);
    expect(isClaudeIdleResumeDialog("The user said the job has been inactive for days.\n❯ ")).toBe(false);
  });

  test("the Resume row matches exactly, never the question text or a longer option", () => {
    const rows = pane.split("\n").filter((line) => isIdleResumeOptionRow(line));
    expect(rows).toEqual(["❯ 1. Resume"]);
    expect(isIdleResumeOptionRow("  1. Resume")).toBe(true);
    expect(isIdleResumeOptionRow("❯ 3. Resume from summary")).toBe(false);
  });
});

// Captured 2026-11-11 from jx7f403: the Rewind picker after repeated Escapes
// under a limit message. Its "Continue / Cancel" footer parsed as a question,
// so every message was held for an hour instead of the picker being cancelled.
const LIMIT_REWIND_PANE = [
  "  ⎿  You've hit your weekly limit · resets Nov 16 at 1pm (America/New_York)",
  "     /usage-credits to finish what you're working on.",
  "✻ Worked for 1s · done 11:42 AM",
  "▔".repeat(120),
  "   Rewind",
  "   Restore the code and/or conversation to the point before…",
  "     Your agent process exited while this work was still in progress, and codecast restarted the session.",
  "     2 files changed +31",
  "   ❯ (current)",
  "   Enter to continue · Esc to cancel",
].join("\n");

describe("Claude Code's Rewind picker (2026-11-11)", () => {
  test("is cancelled by delivery, never held as a question", async () => {
    expect(isClaudeRewindDialog(LIMIT_REWIND_PANE)).toBe(true);
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(LIMIT_REWIND_PANE))).toBe("rewind");
    await expect(inputGuard(async () => LIMIT_REWIND_PANE)()).resolves.toBeUndefined();
  });

  test("a real numbered question is still held", async () => {
    const question = [
      "⏺ Which schema should I use?",
      "   ❯ 1. Keep the old schema",
      "     2. Migrate now",
      "   Enter to confirm · Esc to cancel",
    ].join("\n");
    expect(isClaudeRewindDialog(question)).toBe(false);
    await expect(inputGuard(async () => question)()).rejects.toThrow(/waiting for a human answer/);
  });
});

// Claude Code's "We recommend compacting earlier" offer, captured from a live
// pane on 2026-11-13. Its "‹ 400k ›" picker holds a › the idle rule read as a
// composer caret, so messages were pasted into the dialog and held for good.
const COMPACT_OFFER_PANE = `⏺ The batch finished; results are in the run log.

✻ Waiting for 2 dynamic workflows to finish

────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 We recommend compacting earlier

   Each message re-sends the whole conversation, so long conversations use up your plan's usage limits faster. With your current settings, Claude Code autocompacts (replaces older messages with a summary) at 1m tokens
   (default via auto setting). Compacting earlier can reduce usage, but it happens more often, and some details can be lost each time.

   Want to autocompact at 400k tokens instead? Your model doesn't change. Switch back any time with /autocompact.

     Autocompact at ‹ 400k › tokens
     Keep auto (1m tokens)

   ↑/↓ choose · ←/→ change size · enter confirm · esc not now`;

describe("Claude Code suggestion dialog (esc not now)", () => {
  test("classifies as offer_dialog, not idle", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(COMPACT_OFFER_PANE))).toBe("offer_dialog");
  });

  // The next unknown dialog will not say "esc not now". A › or ❯ inside a row
  // is never a composer caret, so such a dialog must not read idle.
  test("a mid-row › in an unrecognised dialog does not read idle", () => {
    const unknownFooter = COMPACT_OFFER_PANE.replace("esc not now", "esc maybe later");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(unknownFooter))).not.toBe("idle");
  });
});

// A named session (`claude -n 'Fix the login bug'`, Claude Code 2.1.325, 120
// columns) writes its title into the composer's top rule. Captured live for
// GitHub #88: the untitled-rule test rejected it, the region fell to the bottom
// rule and footer, and every delivery logged "Unrecognized live UI" and deferred.
const TITLED_RULE_TOP = `${"─".repeat(100)} Fix the login bug ─`;
const TITLED_IDLE_PANE = [
  "                                                                                                    ◐ medium · /effort",
  TITLED_RULE_TOP,
  `❯ Try "fix typecheck errors"`,
  "─".repeat(120),
  "",
  "  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents",
].join("\n");

describe("composer whose top rule carries the session title (GitHub #88)", () => {
  test("an idle titled composer classifies idle, not unknown", () => {
    const region = extractTmuxLiveRegion(TITLED_IDLE_PANE);
    expect(region).toContain("❯");
    expect(classifyTmuxLiveState(region)).toBe("idle");
  });

  test("a running turn above a titled composer still reads busy", () => {
    const pane = TITLED_IDLE_PANE.replace("◐ medium · /effort", "\n✶ Perambulating… (50s · ↓ 161 tokens)\n");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(pane))).toBe("busy");
  });

  test("a draft opening with a numbered line under a titled rule is the composer, not a menu", () => {
    const pane = TITLED_IDLE_PANE.replace(`❯ Try "fix typecheck errors"`, "❯ 5) and then the rest of the draft");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(pane))).toBe("idle");
  });

  test("the title may sit anywhere in the rule; prose with dashes is never a rule", () => {
    expect(isTitledRule(`── My session ${"─".repeat(60)}`)).toBe(true);
    expect(isTitledRule(TITLED_RULE_TOP)).toBe(true);
    expect(isTitledRule("── note ──")).toBe(false);
    expect(isTitledRule(`${"─".repeat(30)}`)).toBe(false);
    expect(isTitledRule("the build ── which failed ── is green now")).toBe(false);
  });

  test("the usage limit dialog in a titled session is still the limit park", () => {
    const pane = [TITLED_RULE_TOP, ...LIMIT_DIALOG_PANE.split("\n")].join("\n");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(pane))).toBe("limit_dialog");
  });
});

// Real tail of cc-resume-launch-lead-session-setup (2026-11-17): a typed
// scheduled task taller than the composer scrolled inside it, so the box's top
// rule reads "↑ 2 more" and the ❯ row is out of view. The pane classified
// "unknown" and the message held for over two hours, and the composer reader
// took the transcript's older "❯ continue" for the draft.
describe("a composer scrolled past its ❯ row", () => {
  const rule = "─".repeat(120);
  const draft = [
    "  1. Read sd-2749 (press pitch and investor email) and sd-2750 (launch-week posts).",
    "  2. Re-read the counts and update the drafts if they have moved.",
    "  3. If sd-2749 is option 1: prepare the press pitch. Esc to cancel is not a dialog here.",
    "  4. End with cast state.",
  ];
  const pane = (top: string, bottom = rule) => [
    "❯ continue",
    "⏺ Both launch cards are now current and waiting on Dev's yes.",
    "✻ Churned for 32s · done Monday 5:29 PM",
    "",
    top,
    ...draft,
    bottom,
    "",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
  ].join("\n");
  const scrolledTop = `─── ↑ 2 more ${"─".repeat(100)}`;

  test("reads as the idle composer, not unknown", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(pane(scrolledTop)))).toBe("idle");
  });

  // A named session (`claude -n`, /rename) writes its title into the same rule.
  // Captured from Claude Code 2.1.348, 100 columns.
  test("a named session's scrolled rule reads the same", () => {
    const named = `─── ↑ 46 more ${"─".repeat(62)} fix the build · step 2 ─`;
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(pane(named)))).toBe("idle");
    expect(tmuxComposerText(pane(named))).toBe(draft.join("\n"));
    expect(composerScrolledPastCaret(pane(named))).toBe(true);
    const prose = "── ↑ 46 more ── and then some prose that ends with no rule";
    expect(composerScrolledPastCaret(pane(prose))).toBe(false);
  });

  test("a running turn above it still reads busy", () => {
    const busy = pane(scrolledTop).replace("✻ Churned for 32s · done Monday 5:29 PM", "✶ Perambulating… (50s · ↓ 161 tokens)");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(busy))).toBe("busy");
  });

  test("the composer text is the box under the rule, not the transcript's last ❯", () => {
    expect(tmuxComposerText(pane(scrolledTop))).toBe(draft.join("\n"));
  });

  test("a payload whose tail fills the box is recognized as its tail", () => {
    const payload = ["<scheduled-task title=\"Launch morning\">", "Steps:", ...draft.map((l) => l.trim())].join("\n");
    expect(tmuxComposerHoldsPayload(pane(scrolledTop), payload)).toBe(false);
    expect(tmuxComposerText(pane(scrolledTop))?.replace(/^\s+/gm, "")).toBe(draft.map((l) => l.trim()).join("\n"));
  });

  test("a bottom rule counting lines below ends the composer", () => {
    const head = pane(rule, `─── ↓ 5 more ${"─".repeat(100)}`).replace("❯ continue\n", "").replace(draft[0], `❯ ${draft[0].trim()}`);
    expect(tmuxComposerText(head)).toBe([` ${draft[0].trim()}`, ...draft.slice(1)].join("\n"));
  });
});

// Claude Code 2.1.326 in fullscreen mode, 220x50, holding a 71-row typed draft
// (captured from a real pane on 2026-11-17): the composer shows its last 20
// rows, the ❯ row is off the screen, and the top rule counts the hidden rows.
// Ten sessions held their queues behind this pane, one for 11 hours.
describe("a fullscreen composer whose draft overflows the box", () => {
  const rule = "─".repeat(220);
  const overflowRule = (hidden: number) => `─── ↑ ${hidden} more ${"─".repeat(203)}`;
  const shown = Array.from({ length: 19 }, (_, i) => `  line ${i + 52} of the long typed message, with enough words to look like real text`);
  const pane = (footer: string[], above = ["❯ <scheduled-task title=\"Worker jx74bhg ended its turn\">", "⏺ This notice is from the worker's restart turn.", "✻ Cogitated for 15s · done 11:30 PM"]) => [
    ...above,
    overflowRule(51),
    ...shown,
    "  </session-message>",
    rule,
    ...footer,
  ].join("\n");
  const FOOTER = ["  [someone] ~/code/project (main) Opus 5.5 | ctx 20% | 7d:70%", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"];

  test("reads as the idle composer", () => {
    const region = extractTmuxLiveRegion(pane(FOOTER));
    expect(region).toContain("↑ 51 more");
    expect(region).not.toContain("scheduled-task");
    expect(classifyTmuxLiveState(region)).toBe("idle");
  });

  test("reads as busy while a turn runs above it", () => {
    const region = extractTmuxLiveRegion(pane(FOOTER, ["⏺ Reading the report", "✶ Spelunking… (39s · ↓ 2.6k tokens · thought for 1s)"]));
    expect(classifyTmuxLiveState(region)).toBe("busy");
  });

  test("a taller window, where the box outgrows the live tail, reads the same", () => {
    const tall = pane(FOOTER).replace(shown[0], Array.from({ length: 30 }, (_, i) => `  earlier row ${i}`).join("\n") + "\n" + shown[0]);
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(tall))).toBe("idle");
  });

  test("the composer text is the visible end of the draft, and only this box counts as scrolled", () => {
    expect(tmuxComposerText(pane(FOOTER))?.split("\n")).toEqual([...shown, "  </session-message>"]);
    expect(composerScrolledPastCaret(pane(FOOTER))).toBe(true);
    // A quoted overflow rule in the transcript above a plain composer is not the box.
    const quoted = [overflowRule(48), "  ## Service tiers", rule, "❯ ", rule, ...FOOTER].join("\n");
    expect(composerScrolledPastCaret(quoted)).toBe(false);
    expect(composerScrolledPastCaret(["⏺ Done.", rule, "❯ short draft", rule, ...FOOTER].join("\n"))).toBe(false);
    // A select list's own overflow marker is not a composer.
    expect(composerScrolledPastCaret(["   ↑ 16 more above", " ❯ option", rule, " Esc to cancel"].join("\n"))).toBe(false);
  });
});
