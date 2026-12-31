import { describe, expect, test } from "bun:test";
import { verifyTmuxSubmitAfterPaste } from "./daemon.js";
import { PROMPT, scriptedIO } from "./test-helpers/tmuxSubmitVerifyIO.js";

// Regression coverage for the cold-boot inject race (conversation jx7ev2w):
// a freshly spawned Claude renders its shell within ~1s but doesn't consume
// stdin for several more seconds. The paste sits pty-buffered (pane frozen),
// and when the buffer drains the queued Enter is coalesced into the paste
// burst — so the message sits in the composer unsubmitted. The verify loop
// must keep watching through the frozen phase and press a discrete Enter
// once the text appears, instead of exiting early.

const BOOT_PANE = `
 ▐▛███▜▌   Claude Code v2.1.175
▝▜█████▛▘  Fable 5 with high effort · Claude Max

────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ don't ask on (shift+tab to cycle)
`;

const STUCK_PANE = `
 ▐▛███▜▌   Claude Code v2.1.175
▝▜█████▛▘  Fable 5 with high effort · Claude Max

────────────────────────────────────────
❯ settings ui looks like crap - also it is slow also its broken
────────────────────────────────────────
  ⏵⏵ don't ask on (shift+tab to cycle)
`;

const WORKING_PANE = `
❯ settings ui looks like crap - also it is slow also its broken

· Osmosing… (3s · ↓ 120 tokens)
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ don't ask on · esc to interrupt
`;

const EXITED_PANE = `
Resume this session with: claude --resume abc
$
`;

describe("verifyTmuxSubmitAfterPaste", () => {
  test("text that landed in the shell an exited agent left behind is not a delivery", async () => {
    const shell = `ERROR: No saved session found with ID c54a4a9c.\nubuntu@host:~$ ${PROMPT}\nsettings: command not found\nubuntu@host:~$ `;
    const opts = { prePaste: "› Ask Codex to do anything", pasteConfirmed: true, payloadObserved: true, contentPrefix: PROMPT };
    expect((await verifyTmuxSubmitAfterPaste(scriptedIO([shell], { agentGone: async () => true }).io, opts)).outcome).toBe("exited");
    expect((await verifyTmuxSubmitAfterPaste(scriptedIO([shell], { agentGone: async () => false }).io, opts)).outcome).toBe("delivered");
  });

  test("hi submits without extra Enters when it also appears in the footer", async () => {
    const pane = (draft: string, activity = "") => `${activity}\n❯ ${draft}\n────────────────────\n  bypass permissions on (shift+tab to cycle)`;
    const { io, actions } = scriptedIO([pane("", "● Thinking"), pane("", "● Thinking")]);
    const result = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: pane(""),
      pasteConfirmed: true,
      contentPrefix: "hi",
    });
    expect(result.outcome).toBe("delivered");
    expect(actions).toEqual([]);
  });

  test("cold boot: waits through frozen pane, presses Enter when text appears, confirms submit", async () => {
    // Pane frozen (identical to pre-paste) for 10 ticks, then the pty buffer
    // drains (text visible in box), then Claude starts working.
    const frames = [
      ...Array(10).fill(BOOT_PANE),
      STUCK_PANE,
      WORKING_PANE,
    ];
    const { io, actions } = scriptedIO(frames);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: false, // pane unchanged 400ms after paste — the real failure signature
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("delivered");
    expect(actions).toEqual(["enter"]); // one discrete Enter once the text rendered, no re-paste
  });

  test("cold boot slower than the old 2s loop budget still recovers", async () => {
    // 20 frozen ticks = 8s of boot; old loop gave up at 2s.
    const frames = [...Array(20).fill(BOOT_PANE), STUCK_PANE, WORKING_PANE];
    const { io, actions } = scriptedIO(frames);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: false,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("delivered");
    expect(actions).toEqual(["enter"]);
  });

  test("does not re-paste while the pane is frozen (would double the message)", async () => {
    // Frozen for the whole deadline: no evidence, so no destructive action.
    const { io, actions } = scriptedIO([BOOT_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: false,
      contentPrefix: PROMPT,
      deadlineMs: 4000,
    });
    expect(res.outcome).toBe("agent_prompt_stalled");
    expect(actions).toEqual([]);
  });

  test("warm session: activity on first check exits immediately", async () => {
    const { io, actions } = scriptedIO([WORKING_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: true,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("delivered");
    expect(actions).toEqual([]);
  });

  test("stuck input gets a discrete Enter after each redraw until it submits", async () => {
    // Text renders but the first Enter doesn't take (still mid-boot); the
    // client redraws, which shows it is reading input, and the next one does.
    const REDRAWN_STUCK_PANE = STUCK_PANE.replace("(shift+tab to cycle)", "(shift+tab to cycle) ");
    const frames = [STUCK_PANE, STUCK_PANE, REDRAWN_STUCK_PANE, WORKING_PANE];
    const { io, actions } = scriptedIO(frames);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: true,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("delivered");
    expect(actions).toEqual(["enter", "enter"]);
  });

  test("a pane that never redraws gets one Enter, not one per tick", async () => {
    // A starved client shows a stale frame and has not read the last Enter;
    // each further press queues behind it and later lands as a newline in a
    // paste burst (jx751p3, 2026-11-07: about 230 Enters in 7 minutes buried
    // the prompt). The window stalls instead, and the retry submits from the
    // prompt.
    const { io, actions } = scriptedIO([STUCK_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: true,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("agent_prompt_stalled");
    expect(actions).toEqual(["enter"]);
  });

  test.each(["[Pasted text #1 +3 lines]", "[Pasted text #98]"])("collapsed paste %s gets a discrete Enter instead of being re-pasted", async chip => {
    const PASTED_PANE = `
────────────────────────────────────────
❯ ${chip}
────────────────────────────────────────
  paste again to expand
`;
    const { io, actions } = scriptedIO([PASTED_PANE, WORKING_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: true,
      contentPrefix: "first line that is hidden by the paste chip",
      bracketedPaste: true,
    });
    expect(res.outcome).toBe("delivered");
    expect(res.rePasted).toBe(false);
    expect(actions).toEqual(["enter"]);
  });

  test("a delayed paste on a repainting pane is submitted without another paste", async () => {
    const LIVE_EMPTY = BOOT_PANE.replace("Claude Max", "Claude Max ");
    const frames = [...Array(8).fill(LIVE_EMPTY), STUCK_PANE, WORKING_PANE];
    const { io, actions } = scriptedIO(frames);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: false,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("delivered");
    expect(res.rePasted).toBe(false);
    expect(actions).toEqual(["enter"]);
  });

  test("agent exited: reports exited so the caller can throw SESSION_EXITED", async () => {
    const { io } = scriptedIO([EXITED_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: false,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("exited");
  });

  test("text visible in transcript (not input box) counts as submitted", async () => {
    const TRANSCRIPT_PANE = `
> settings ui looks like crap - also it is slow also its broken

────────────────────────────────────────
❯
────────────────────────────────────────
`;
    const { io, actions } = scriptedIO([TRANSCRIPT_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: true,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("delivered");
    expect(actions).toEqual([]);
  });

  // Mid-turn inject: a follow-up pasted while the agent is still generating lands
  // in Claude Code's native type-ahead queue — rendered as a `❯ <text>` line above
  // the live composer with "↓ to manage" in the footer — and submits when the turn
  // ends. The verifier must read that queued line as proof-of-submit and ack
  // WITHOUT pressing Enter or re-pasting. Re-pasting a busy pane is precisely the
  // "paste storm" that once justified waiting for idle (now removed: ensureTmuxReady
  // reports busy and the caller injects straight into the queue). Panes captured
  // live from Claude Code 2.1.181; verified end-to-end (the queued message ran and
  // printed its marker once the turn finished).
  const QUEUED_PROMPT = "QUEUED_FOLLOWUP: after the sleep, print the words BANANA_PHONE";

  const BUSY_BEFORE_QUEUE_PANE = `
⏺ I started the command in the background. It will take ~40 seconds.

✻ Brewed for 14s · 1 shell still running
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ bypass permissions on · 1 shell · esc to interrupt
`;

  const BUSY_WITH_QUEUED_MSG_PANE = `
⏺ I started the command in the background. It will take ~40 seconds.

✻ Brewed for 14s · 1 shell still running

❯ QUEUED_FOLLOWUP: after the sleep, print the words BANANA_PHONE

· Baking…
  ⎿  Tip: Use /permissions to pre-approve bash, edit, and MCP tools
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ bypass permissions on · 1 shell · esc to interrupt · ↓ to manage
`;

  test("busy pane: pasted follow-up queues natively and acks without a paste storm", async () => {
    const { io, actions } = scriptedIO([BUSY_WITH_QUEUED_MSG_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BUSY_BEFORE_QUEUE_PANE,
      pasteConfirmed: true,
      contentPrefix: QUEUED_PROMPT.slice(0, 40),
    });
    expect(res.outcome).toBe("delivered");
    expect(res.rePasted).toBe(false);
    expect(actions).toEqual([]); // no Enter into the live box, no re-paste into a busy pane
  });

  // ct-40212: on a cold-boot pane whose paste was dropped, the pty-buffered
  // C-a/C-k clearing bytes submit as a garbage message and start a turn. That
  // turn's activity looks exactly like success, so the old loop acked the
  // delivery and the briefing was silently lost. Activity is only acceptable
  // evidence when the paste was confirmed or some trace of OUR payload was
  // seen.
  const GARBAGE_TURN_PANE = `
> 

⠹ Osmosing… (2s · ↓ 40 tokens)
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ bypass permissions on · esc to interrupt
`;

  test("garbage turn: waits for the buffered payload before submitting", async () => {
    const frames = [...Array(4).fill(GARBAGE_TURN_PANE), STUCK_PANE, WORKING_PANE];
    const { io, actions } = scriptedIO(frames);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: false,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("delivered");
    expect(res.rePasted).toBe(false);
    expect(actions).toEqual(["enter"]);
  });

  test("garbage turn with payload never appearing: honest timeout with payload flags for the caller's throw", async () => {
    const { io, actions } = scriptedIO([GARBAGE_TURN_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: false,
      contentPrefix: PROMPT,
      deadlineMs: 4000,
    });
    expect(res.outcome).toBe("agent_prompt_stalled");
    expect(res.payloadCheckable).toBe(true);
    expect(res.payloadSeen).toBe(false);
    expect(actions).toEqual([]);
  });

  test("redelivery ambiguity (prefix already on screen pre-paste) keeps the legacy activity accept", async () => {
    // When the prefix was visible before the paste, its absence/presence proves
    // nothing — the loop must not hold deliveries hostage to an uncheckable
    // question, so plain activity still acks.
    const PRE_PASTE_WITH_PREFIX = WORKING_PANE; // transcript already shows the text
    const ACTIVE_PANE = WORKING_PANE.replace("· Osmosing… (3s", "⠋ thinking… (4s"); // live redraw with a real activity token
    const { io, actions } = scriptedIO([ACTIVE_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: PRE_PASTE_WITH_PREFIX,
      pasteConfirmed: false,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("delivered");
    expect(res.payloadCheckable).toBe(false);
    expect(actions).toEqual([]);
  });
});

// 2026-09-03: a resume's "continue" sat in the composer for good. The verify
// loop caught one frame without a prompt glyph (the TUI mid-redraw) and acked
// "submitted"; the daemon then reported "thinking" and the row went terminal.
// A single frame is thin evidence — the loop must look once more and, if the
// text is still at the prompt, press Enter instead of acking.
// ---------------------------------------------------------------------------
// Per-client submit evidence (the D0 matrix's CI half, ct-49536)
//
// Each pair below was captured from a live pane of that client (2026-09-06):
// the composer holding the pasted payload, then the same pane one Enter later
// with the turn running. The verifier has to read "submitted" from four
// different vocabularies — claude's spinner word, codex's "esc to interrupt"
// footer, grok's braille spinner and "[stop]" chrome, and opencode's pane with
// no prompt glyph at all — so a client whose chrome changes fails here without
// needing its binary on the runner.
// ---------------------------------------------------------------------------

const MATRIX_PAYLOAD = "matrix payload first line\nsecond line\n\nfourth after a blank line";

const CLIENT_FRAMES: Record<string, { idle: string; pasted: string; running: string; glyphless?: true }> = {
  claude: {
    idle: `
 ▐▛███▛█   Claude Code v2.1.263
  ▝▝ ▝▝    /private/tmp/matrix-claude
────────────────────────────────────────────────────────────────────────
❯ Try "how do I log an error?"
────────────────────────────────────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents
`,
    pasted: `
 ▐▛███▛█   Claude Code v2.1.263
  ▝▝ ▝▝    /private/tmp/matrix-claude
────────────────────────────────────────────────────────────────────────
❯ [Pasted text #1 +3 lines]
────────────────────────────────────────────────────────────────────────
  paste again to expand
`,
    running: `
 ▐▛███▛█   Claude Code v2.1.263
  ▝▝ ▝▝    /private/tmp/matrix-claude
❯ matrix payload first line
  second line
  fourth after a blank line
✽ Hashing…
                                                       ● high · /effort
────────────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────────────
  paste again to expand
`,
  },
  codex: {
    idle: `
╭─────────────────────────────────────────╮
│ >_ OpenAI Codex (v0.153.4)              │
╰─────────────────────────────────────────╯
› Ask Codex to do anything
  ? for shortcuts
`,
    pasted: `
› matrix payload first line
  second line
  fourth after a blank line
  matrix default · /private/tmp/matrix-codex
`,
    running: `
› matrix payload first line
  second line
  fourth after a blank line
⚠ Model metadata for \`matrix\` not found. Defaulting to fallback metadata.
• Working (1s • esc to interrupt)
› Ask Codex to do anything
  matrix default · /private/tmp/matrix-codex
`,
  },
  grok: {
    idle: `
  /private/tmp/matrix-grok
  ╭────────────────────────────────────────────────────────────────────╮
  │ ❯                                                                  │
  ╰──────────────────────────────── matrix · always-approve ───────────╯
  Shift+Tab:mode  │  Ctrl+x:shortcuts
`,
    pasted: `
  ╭────────────────────────────────────────────────────────────────────╮
  │ ❯ [Pasted: 4 lines]                                                │
  ╰──────────────────────────────── matrix · always-approve ───────────╯
  Enter:send  │  Shift+Tab:mode  │  Ctrl+x:shortcuts
`,
    running: `
  /private/tmp/matrix-grok                                    1.5K / 200K
     ❯ matrix payload first line                                 9:32 PM
       second line
        …
    ⠴ Waiting for response… 1.7s                    1.7s ⇣1.51k [stop]
  ╭────────────────────────────────────────────────────────────────────╮
  │ ❯                                                                  │
  ╰──────────────────────────────── matrix · always-approve ───────────╯
  Shift+Tab:mode  │  Esc:cancel  │  Ctrl+x:shortcuts
`,
  },
  opencode: {
    glyphless: true,
    idle: `
                    ┃
                    ┃  Ask anything… "Fix broken tests"
                    ┃
                    ┃  Build · matrix-model matrix
                                   tab agents  ctrl+p commands
  /private/tmp/matrix-opencode                          1.18.29
`,
    pasted: `
                    ┃
                    ┃  [Pasted ~4 lines]
                    ┃
                    ┃  Build · matrix-model matrix
                                   tab agents  ctrl+p commands
  /private/tmp/matrix-opencode                          1.18.29
`,
    running: `
  ┃  matrix payload first line
  ┃  second line
  ┃
  ┃  fourth after a blank line
     ▣  Build · matrix-model
  ┃  Build · matrix-model matrix
   ⬝⬝⬝⬝⬝⬝⬝⬝  esc interrupt              tab agents  ctrl+p commands
`,
  },
};

describe("verifyTmuxSubmitAfterPaste — real client turn-started frames", () => {
  for (const [client, frames] of Object.entries(CLIENT_FRAMES)) {
    test(`${client}: the running turn reads as submitted, with no extra keys`, async () => {
      const { io, actions } = scriptedIO([frames.running]);
      const result = await verifyTmuxSubmitAfterPaste(io, {
        prePaste: frames.idle,
        pasteConfirmed: true,
        contentPrefix: MATRIX_PAYLOAD.slice(0, 40),
        bracketedPaste: true,
        deadlineMs: 4_000,
      });
      expect(result.outcome).toBe("delivered");
      // The caller already sent the gate's Enter; a second one would submit
      // whatever the person at the keyboard typed next.
      expect(actions).toEqual([]);
    });

    test(`${client}: the payload still sitting in the composer is ${frames.glyphless ? "invisible to the pane verifier" : "answered with a discrete Enter"}`, async () => {
      const { io, actions } = scriptedIO([frames.pasted]);
      const result = await verifyTmuxSubmitAfterPaste(io, {
        prePaste: frames.idle,
        pasteConfirmed: true,
        contentPrefix: MATRIX_PAYLOAD.slice(0, 40),
        bracketedPaste: true,
        deadlineMs: 2_000,
      });
      if (frames.glyphless) {
        // opencode draws no prompt glyph, so "our text is still in the box"
        // and "the turn is running" are the same picture and the verifier acks.
        // That is why opencode's turn state comes from its SQLite store and not
        // from this loop — the pane cannot answer the question.
        expect(result.outcome).toBe("delivered");
        return;
      }
      // The chip (or the text) is still at the prompt: the Enter was swallowed
      // into the paste burst, so the loop presses a discrete one and keeps
      // watching rather than acking a message nobody submitted.
      expect(result.outcome).toBe("agent_prompt_stalled");
      expect(actions).toContain("enter");
    });
  }
});

describe("verifyTmuxSubmitAfterPaste — a lone frame is not a submit", () => {
  const REDRAW_BLANK_PANE = `
 ▐▛███▜▌   Claude Code v2.1.175
▝▜█████▛▘  Fable 5 with high effort · Claude Max


`;
  // Transcript above the box carries a word the activity regex matches
  // ("Read"), while the composer still holds our text.
  const STUCK_WITH_TRANSCRIPT_KEYWORD_PANE = `
⏺ Read the settings file and found nothing.
────────────────────────────────────────
❯ settings ui looks like crap - also it is slow also its broken
────────────────────────────────────────
  ⏵⏵ don't ask on (shift+tab to cycle)
`;

  test("a promptless redraw with the text still in the box gets a discrete Enter, not an ack", async () => {
    const { io, actions } = scriptedIO([REDRAW_BLANK_PANE, STUCK_PANE, STUCK_PANE, WORKING_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: true,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("delivered");
    // One Enter at the first stuck frame; the identical frame after it has not
    // read that Enter yet, so it gets none.
    expect(actions).toEqual(["enter"]);
  });

  test("an activity-looking frame with the text still at the prompt gets a discrete Enter", async () => {
    const { io, actions } = scriptedIO([STUCK_WITH_TRANSCRIPT_KEYWORD_PANE, STUCK_WITH_TRANSCRIPT_KEYWORD_PANE, WORKING_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: true,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("delivered");
    expect(actions[0]).toBe("enter");
  });

  test("the same holds when the prefix was already on screen (uncheckable payload)", async () => {
    const { io, actions } = scriptedIO([REDRAW_BLANK_PANE, STUCK_PANE, WORKING_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: STUCK_PANE, // transcript already showed the text before the paste
      pasteConfirmed: false,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("delivered");
    expect(res.payloadCheckable).toBe(false);
    expect(actions).toEqual(["enter"]);
  });

  test("a genuine submit (box empty on the second look) still acks without extra keys", async () => {
    const { io, actions } = scriptedIO([REDRAW_BLANK_PANE, WORKING_PANE]);
    const res = await verifyTmuxSubmitAfterPaste(io, {
      prePaste: BOOT_PANE,
      pasteConfirmed: true,
      contentPrefix: PROMPT,
    });
    expect(res.outcome).toBe("delivered");
    expect(actions).toEqual([]);
  });
});
