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
import { typedMenuReply } from "./typedPollAnswer.js";
import { parseInteractivePrompt } from "./interactivePrompt.js";
import { shellQuote, spawnHarness, waitFor } from "./test-helpers/messagingHarness.js";
import { PLAN_MENUS, planPane } from "./test-helpers/planMenuFixtures.js";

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
function sessionWithDialog(lines: string[], opts: { freeTextRow?: string; stamp?: string; extra?: Record<string, string[]>; screen?: string } = {}) {
  const project = join(home, ".claude", "projects", "-late-answer");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${SESSION}.jsonl`), lines.join("\n") + "\n");
  for (const [id, other] of Object.entries(opts.extra ?? {})) writeFileSync(join(project, `${id}.jsonl`), other.join("\n") + "\n");
  const cwd = mkdtempSync(join(tmpdir(), "codecast-late-answer-"));
  const statePath = join(cwd, "state.json");
  const fixture = fileURLToPath(new URL("./test-helpers/questionMenuTui.ts", import.meta.url));
  // `screen`: a fixed pane (it takes no key and records none), for a menu the stand-in does not draw.
  if (opts.screen) writeFileSync(join(cwd, "screen.txt"), opts.screen);
  const command = opts.screen ? `cat ${shellQuote(join(cwd, "screen.txt"))}; exec sleep 300` : `exec bun ${[fixture, statePath, ...(opts.freeTextRow ? [opts.freeTextRow] : [])].map(shellQuote).join(" ")}`;
  const pane = spawnHarness({ cwd, jsonlPath: statePath, command });
  spawnSync("tmux", ["set-option", "-t", pane.tmuxSession, "@codecast_session_id", opts.stamp ?? SESSION]);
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
    setForcedPastDialog("old-form-late", false, { created_at: Date.now() - 10 * MIN });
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

// The late check comes first: a plan card answered after its plan went, on a menu that also has no line for it, is told it came too late.
test.skipIf(!Bun.which("tmux"))("a late plan answer on a menu with no clear line is refused as late, not as lacking the line", async () => {
  const noClear = PLAN_MENUS.find((m) => m.clear === null)!;
  const { pane, target, done } = sessionWithDialog(permissionWaits(), { screen: planPane(noClear.rows) });
  try {
    await waitFor(() => pane.capturePane().includes("Would you like to proceed?"));
    const err = await injectViaTmux(target, answer({ tool_use_id: "plan" }), "claude").then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(LateAnswerError);
    expect(err).toMatchObject({ reason: "no-longer-waiting" });
    expect(lateAnswerNotice(err as LateAnswerError)).toContain("came too late");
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
      setForcedPastDialog(id, false, { created_at: Date.now() });
      await injectViaTmux(target, answer({ keys: ["3"], display: "Both: cap 2 + slow tier", ...(withId ? { tool_use_id: "q2" } : {}) }), "claude", { delivery: { messageId: id, conversationId: "conv-late" } });
      await waitFor(() => state().picked.length > 0);
      expect(state()).toMatchObject({ declined: 0, picked: ["3"], delivered: [] });
    } finally {
      done();
    }
  }
}, 120_000);

// The check can wait two seconds for the transcript to show the call, and the person can answer at the terminal meanwhile.
// The words then have no menu to go to and go in as a message: they were dropped, with no notice, because the text to fall
// back on was worked out while the menu was still open.
test.skipIf(!Bun.which("tmux"))("words whose menu closes during the wait for the transcript go in as a message", async () => {
  const forms = [
    { words: "use DuckDB instead", poll: { keys: [], text: "use DuckDB instead", display: undefined } },
    { words: "Both of them, but the slow tier first", poll: { keys: ["3"], display: "Both: cap 2 + slow tier", typed: "Both of them, but the slow tier first" } },
  ];
  for (const { words, poll } of forms) {
    const { pane, state, target, done } = sessionWithDialog([]);
    try {
      await waitFor(() => pane.capturePane().includes("Esc to cancel"));
      const id = `closes-${words.length}`;
      setForcedPastDialog(id, false, { created_at: Date.now() - 10 * MIN });
      const sent = injectViaTmux(target, answer(poll), "claude", { delivery: { messageId: id, conversationId: "conv-late", sessionId: SESSION } });
      await new Promise((r) => setTimeout(r, 900));
      expect(state()).toEqual(UNTOUCHED);
      spawnSync("tmux", ["send-keys", "-t", target, "1"]);
      await sent;
      await waitFor(() => state().delivered.length > 0);
      expect(state()).toMatchObject({ menuOpen: false, declined: 0, picked: ["1"], delivered: [words] });
    } finally {
      done();
    }
  }
}, 120_000);

// Claude Code 2.1.357 and 2.1.358 end the question menu with "Type something else". The old check knew only "Type something",
// read the menu as another dialog, and refused every answer in time, which left the agent blocked.
test.skipIf(!Bun.which("tmux"))("an answer in time reaches a question menu, whatever its free-text row says", async () => {
  for (const freeTextRow of ["Type something else", "Write your own answer"]) {
    const { pane, state, target, done } = sessionWithDialog([call("q2", "AskUserQuestion", Date.now() - 5000)], { freeTextRow });
    try {
      await waitFor(() => pane.capturePane().includes("Esc to cancel"));
      const id = `row-${freeTextRow.length}`;
      setForcedPastDialog(id, false, { created_at: Date.now() });
      await injectViaTmux(target, answer({ keys: ["3"], display: "Both: cap 2 + slow tier", tool_use_id: "q2" }), "claude", { delivery: { messageId: id, conversationId: "conv-late" } });
      await waitFor(() => state().picked.length > 0);
      expect(state()).toMatchObject({ declined: 0, picked: ["3"], delivered: [] });
    } finally {
      done();
    }
  }
}, 120_000);

// /clear gives the session a new id and nothing updates the pane's stamp: it still names the session before.
test.skipIf(!Bun.which("tmux"))("after /clear the delivery's own session is judged, not the pane's stamp", async () => {
  const before = "99999999-2222-4333-8444-555555555555";
  const old = [call("q-before", "AskUserQuestion", Date.now() - 9 * MIN), result("q-before", Date.now() - 8 * MIN)];
  for (const delivery of [{ messageId: "after-clear", conversationId: "conv-late", sessionId: SESSION }, { messageId: "after-clear", conversationId: "conv-late" }]) {
    const { pane, state, target, done } = sessionWithDialog([call("q-after", "AskUserQuestion", Date.now() - 5000)], { stamp: before, extra: { [before]: old } });
    try {
      await waitFor(() => pane.capturePane().includes("Esc to cancel"));
      const sent = injectViaTmux(target, answer({ keys: ["3"], display: "Both: cap 2 + slow tier", tool_use_id: "q-after" }), "claude", { delivery });
      if (delivery.sessionId) {
        await sent;
        await waitFor(() => state().picked.length > 0);
        expect(state()).toMatchObject({ picked: ["3"] });
      } else {
        // The old stamp's transcript never shows the question: what the daemon did before the delivery named its session.
        await expect(sent).rejects.toMatchObject({ reason: "not-in-transcript" });
        expect(state()).toEqual(UNTOUCHED);
      }
    } finally {
      done();
    }
  }
}, 120_000);

// "Send again" sends the person's words as a message. Typed at a question menu, the converter would read "Cap at 2 full suites"
// as the option and press it. Marked as a Send again, they wait for the menu to close.
test.skipIf(!Bun.which("tmux"))("a Send again is not turned into a key by the question menu on screen", async () => {
  const words = "Cap at 2 full suites";
  const { pane, state, target, done } = sessionWithDialog([call("q2", "AskUserQuestion", Date.now() - 5000)], { freeTextRow: "Type something else" });
  try {
    await waitFor(() => pane.capturePane().includes("Esc to cancel"));
    expect(typedMenuReply(parseInteractivePrompt(pane.capturePane())!, words)).toContain('"keys":["1"]');
    setForcedPastDialog("again-1", false, { created_at: Date.now(), client_id: "late-answer_1700000000000" });
    await expect(injectViaTmux(target, words, "claude", { delivery: { messageId: "again-1", conversationId: "conv-late", sessionId: SESSION } })).rejects.toThrow("human answer");
    expect(state()).toEqual(UNTOUCHED);
  } finally {
    done();
  }
}, 60_000);

// A window too short for the question scrolls its first option away, and the card still offers it. When the transcript
// shows that very question waiting, its number is the question's own.
test.skipIf(!Bun.which("tmux"))("a card's number counts for the question the transcript shows waiting, though its line is not on screen", async () => {
  const { pane, state, target, done } = sessionWithDialog([call("q2", "AskUserQuestion", Date.now() - 5000)]);
  try {
    await waitFor(() => pane.capturePane().includes("Esc to cancel"));
    const gone = { display: "An option that scrolled off" };
    await expect(injectViaTmux(target, answer(gone), "claude")).rejects.toBeInstanceOf(LateAnswerError);
    await expect(injectViaTmux(target, answer({ ...gone, tool_use_id: "q1" }), "claude")).rejects.toBeInstanceOf(LateAnswerError);
    // A form's first key is for its first question, which may have been answered at the terminal by now.
    await expect(injectViaTmux(target, answer({ display: `${gone.display}, Blue`, keys: ["1", "1", "Enter"], tool_use_id: "q2" }), "claude")).rejects.toBeInstanceOf(LateAnswerError);
    // The same where one of its questions takes several picks, which marks the whole form.
    await expect(injectViaTmux(target, answer({ display: `${gone.display}, Blue`, keys: ["1", "Right", "2", "Enter"], multi: true, tool_use_id: "q2" }), "claude")).rejects.toBeInstanceOf(LateAnswerError);
    expect(state()).toEqual(UNTOUCHED);
    await injectViaTmux(target, answer({ ...gone, tool_use_id: "q2" }), "claude");
    await waitFor(() => state().picked.length > 0);
    expect(state().picked).toEqual(["1"]);
  } finally {
    done();
  }
}, 60_000);
