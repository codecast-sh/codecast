import { killIsolatedTmuxServer } from "./test-helpers/isolatedTmuxServer.js";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { injectViaTmux, resetSessionFileIndexForTests } from "./daemon.js";
import { LateAnswerError, lateAnswerNotice } from "./lateAnswer.js";
import { setForcedPastDialog } from "./pendingPromptHold.js";
import { shellQuote, spawnHarness, waitFor } from "./test-helpers/messagingHarness.js";

// A plan or a question answered from a card that was open a while ago (a phone back
// online, a send retried until it landed) pressed its keys into whatever the terminal
// showed by then: a plan's "Start" pressed 1 on a permission for `rm -rf dist`, which
// is Yes. The answer names its call, and the daemon presses it only while that call is
// the one the transcript shows waiting. The pane here stands in for the open dialog:
// any key that reaches it shows in its state.

afterAll(killIsolatedTmuxServer);

const SESSION = "11111111-2222-4333-8444-555555555555";
const MIN = 60_000;
const call = (id: string, name: string, at: number) => JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), message: { id: `msg_${id}`, role: "assistant", content: [{ type: "tool_use", id, name, input: {} }] } });
const result = (id: string, at: number) => JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });

let home: string;
let realHome: string | undefined;
beforeEach(() => {
  realHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "late-answer-home-"));
  process.env.HOME = home;
  resetSessionFileIndexForTests();
});
afterEach(() => {
  process.env.HOME = realHome;
  resetSessionFileIndexForTests();
  rmSync(home, { recursive: true, force: true });
});

/** A pane showing an open dialog, a session whose transcript is `lines`. */
function sessionWithDialog(lines: string[]) {
  const project = join(home, ".claude", "projects", "-late-answer");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${SESSION}.jsonl`), lines.join("\n") + "\n");
  const cwd = mkdtempSync(join(tmpdir(), "codecast-late-answer-"));
  const statePath = join(cwd, "state.json");
  const fixture = fileURLToPath(new URL("./test-helpers/questionMenuTui.ts", import.meta.url));
  const pane = spawnHarness({ cwd, jsonlPath: statePath, command: `exec bun ${[fixture, statePath].map(shellQuote).join(" ")}` });
  spawnSync("tmux", ["set-option", "-t", pane.tmuxSession, "@codecast_session_id", SESSION]);
  const state = (): { menuOpen: boolean; declined: number; picked: string[]; delivered: string[] } => JSON.parse(readFileSync(statePath, "utf8"));
  return { pane, state, target: `${pane.tmuxSession}:0.0`, done: () => { pane.tearDown(); rmSync(cwd, { recursive: true, force: true }); } };
}

const answer = (over: Record<string, unknown>) => JSON.stringify({ __cc_poll: true, keys: ["1"], display: "Start (clear context)", ...over });
const UNTOUCHED = { menuOpen: true, declined: 0, picked: [], delivered: [] };

// The plan was approved earlier, and a permission for a Bash call waits now.
const permissionWaits = () => [call("plan", "ExitPlanMode", Date.now() - 5 * MIN), result("plan", Date.now() - 4 * MIN), call("bash", "Bash", Date.now() - 1000)];

test.skipIf(!Bun.which("tmux"))("a plan answered late while a permission waits presses nothing", async () => {
  const { pane, state, target, done } = sessionWithDialog(permissionWaits());
  try {
    await waitFor(() => pane.capturePane().includes("Esc to cancel"));
    await expect(injectViaTmux(target, answer({ tool_use_id: "plan" }), "claude")).rejects.toBeInstanceOf(LateAnswerError);
    expect(state()).toEqual(UNTOUCHED);
  } finally {
    done();
  }
}, 60_000);

test.skipIf(!Bun.which("tmux"))("the same with an answer from an older app, sent before the permission opened", async () => {
  const { pane, state, target, done } = sessionWithDialog(permissionWaits());
  try {
    await waitFor(() => pane.capturePane().includes("Esc to cancel"));
    setForcedPastDialog("old-form-late", false, Date.now() - 10 * MIN);
    await expect(injectViaTmux(target, answer({}), "claude", { delivery: { messageId: "old-form-late", conversationId: "conv-late" } })).rejects.toBeInstanceOf(LateAnswerError);
    expect(state()).toEqual(UNTOUCHED);
  } finally {
    done();
  }
}, 60_000);

test.skipIf(!Bun.which("tmux"))("Request changes against a permission types nothing, and its notes stay in the notice", async () => {
  const { pane, state, target, done } = sessionWithDialog(permissionWaits());
  try {
    await waitFor(() => pane.capturePane().includes("Esc to cancel"));
    const changes = answer({ keys: ["4"], text: "Split step 2 in two.", display: "Requested changes", tool_use_id: "plan" });
    const err = await injectViaTmux(target, changes, "claude").catch((e) => e);
    expect(err).toBeInstanceOf(LateAnswerError);
    expect(lateAnswerNotice(err)).toContain("Split step 2 in two.");
    expect(state()).toEqual(UNTOUCHED);
  } finally {
    done();
  }
}, 60_000);

test.skipIf(!Bun.which("tmux"))("a late answer to an earlier question does not pick an option of the newer one", async () => {
  const { pane, state, target, done } = sessionWithDialog([call("q1", "AskUserQuestion", Date.now() - 9 * MIN), result("q1", Date.now() - 8 * MIN), call("q2", "AskUserQuestion", Date.now() - 1000)]);
  try {
    await waitFor(() => pane.capturePane().includes("Esc to cancel"));
    await expect(injectViaTmux(target, answer({ keys: ["2"], display: "Blue", tool_use_id: "q1" }), "claude")).rejects.toBeInstanceOf(LateAnswerError);
    expect(state()).toEqual(UNTOUCHED);
  } finally {
    done();
  }
}, 60_000);

test.skipIf(!Bun.which("tmux"))("a plan the transcript still shows open is not answered on another menu's screen", async () => {
  const { pane, state, target, done } = sessionWithDialog([call("plan", "ExitPlanMode", Date.now() - 5000)]);
  try {
    await waitFor(() => pane.capturePane().includes("Esc to cancel"));
    await expect(injectViaTmux(target, answer({ tool_use_id: "plan" }), "claude")).rejects.toMatchObject({ reason: "another-waits" });
    expect(state()).toEqual(UNTOUCHED);
  } finally {
    done();
  }
}, 60_000);

test.skipIf(!Bun.which("tmux"))("an answer in time still picks its option, with its id and without one", async () => {
  for (const withId of [true, false]) {
    const { pane, state, target, done } = sessionWithDialog([call("q2", "AskUserQuestion", Date.now() - 5000)]);
    try {
      await waitFor(() => pane.capturePane().includes("Esc to cancel"));
      const id = `in-time-${withId}`;
      setForcedPastDialog(id, false, Date.now());
      await injectViaTmux(target, answer({ keys: ["3"], display: "Both: cap 2 + slow tier", ...(withId ? { tool_use_id: "q2" } : {}) }), "claude", { delivery: { messageId: id, conversationId: "conv-late" } });
      await waitFor(() => state().picked.length > 0);
      expect(state()).toMatchObject({ declined: 0, picked: ["3"], delivered: [] });
    } finally {
      done();
    }
  }
}, 120_000);
