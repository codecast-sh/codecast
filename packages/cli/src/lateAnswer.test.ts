import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ANSWER_CLOCK_SKEW_MS, LateAnswerError, judgeTmux, lateAnswerNotice, lateSdkAnswer, refuseLateTmuxAnswer, scanTranscript, tellLateAnswer, waitingCall } from "./lateAnswer.js";
import { rowSentAt, setForcedPastDialog } from "./pendingPromptHold.js";
import { isDeliveryVerdict } from "./daemon.js";
import { UndeliverableMessageError } from "./terminalHold.js";
import { parsePollMessage } from "./pollMessage.js";
import { defaultConfigDir } from "./config/configDir.js";
import { isolateCodecastDirEachTest } from "./test-helpers/codecastDir.js";

const NOW = Date.parse("2026-12-25T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;

const call = (id: string, name: string, at: number, message = `msg_${id}`) => JSON.stringify({ type: "assistant", timestamp: iso(at), message: { id: message, role: "assistant", content: [{ type: "tool_use", id, name, input: {} }] } });
const result = (id: string, at: number) => JSON.stringify({ type: "user", timestamp: iso(at), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const transcript = (...lines: string[]) => lines.join("\n") + "\n";

const says = (text: string, at: number, message: string) => JSON.stringify({ type: "assistant", timestamp: iso(at), message: { id: message, role: "assistant", content: [{ type: "text", text }] } });

const options = (...labels: string[]) => labels.map((label) => ({ label }));
const questionMenu = { question: "Which colour?", options: options("Red", "Blue", "Type something.") };
const permissionMenu = { question: "Do you want to proceed?", options: options("Yes", "Yes, and don't ask again", "No") };
const planMenu = { question: "Would you like to proceed?", options: options("Yes, and auto-accept edits", "Yes, and manually approve edits", "No, keep planning") };
const terminalMenu = { question: "Continue?", options: options("Continue (confirm)", "Cancel (cancel)"), isConfirmation: true };
const selectList = { question: "We recommend Opus 5 at medium effort", options: options("Keep high", "Switch"), unnumbered: true };

const poll = (over: Record<string, unknown> = {}) => parsePollMessage(JSON.stringify({ __cc_poll: true, keys: ["1"], display: "Start (clear context)", ...over }))!;

describe("which call is waiting (tmux)", () => {
  test("the newest call without a result is the one the terminal shows", () => {
    const scan = scanTranscript(transcript(call("t1", "Read", NOW), result("t1", NOW + 1), call("t2", "Bash", NOW + 5_000)));
    expect(waitingCall(scan)?.id).toBe("t2");
  });

  test("a call an interrupted turn left open long ago is not what waits", () => {
    const scan = scanTranscript(transcript(call("old", "Bash", NOW - 3600_000), call("new", "ExitPlanMode", NOW)));
    expect(waitingCall(scan)?.id).toBe("new");
  });

  test("in one message's batch the first open call is the one on screen", () => {
    const scan = scanTranscript(transcript(call("a", "AskUserQuestion", NOW, "m1"), call("b", "Bash", NOW + 1, "m1")));
    expect(waitingCall(scan)?.id).toBe("a");
  });

  test("a question asked beside a subagent that still runs is the one on screen when the screen shows a question", () => {
    const scan = scanTranscript(transcript(call("agent", "Task", NOW, "m1"), call("q", "AskUserQuestion", NOW + 1, "m1")));
    expect(judgeTmux(poll({ tool_use_id: "q" }), scan, NOW, questionMenu)).toBeNull();
    // Another screen (the subagent's own permission) is not the question's.
    expect(judgeTmux(poll({ tool_use_id: "q" }), scan, NOW, permissionMenu)?.reason).toBe("another-waits");
  });

  test("a subagent's calls are not the session's", () => {
    const side = JSON.stringify({ type: "assistant", isSidechain: true, timestamp: iso(NOW), message: { id: "s", content: [{ type: "tool_use", id: "sub", name: "Bash" }] } });
    expect(scanTranscript(transcript(call("t1", "ExitPlanMode", NOW - 1), side)).unresolved.map((c) => c.id)).toEqual(["t1"]);
  });
});

describe("an open call the agent has left behind", () => {
  test("is not waiting once the agent said something newer, with or without calls", () => {
    const plan = call("plan", "ExitPlanMode", NOW - 5 * MIN, "m1");
    const talked = scanTranscript(transcript(plan, says("Fine, no plan then.", NOW, "m2")));
    expect(waitingCall(talked)).toBeNull();
    expect(judgeTmux(poll({ tool_use_id: "plan" }), talked, NOW)?.reason).toBe("no-longer-waiting");
    const worked = scanTranscript(transcript(plan, call("read", "Read", NOW, "m2"), result("read", NOW + 1)));
    expect(judgeTmux(poll({ tool_use_id: "plan" }), worked, NOW)?.reason).toBe("no-longer-waiting");
  });

  test("still waits when the words came with it, in the same message", () => {
    const scan = scanTranscript(transcript(says("Here is the plan.", NOW - 1, "m1"), call("plan", "ExitPlanMode", NOW, "m1")));
    expect(judgeTmux(poll({ tool_use_id: "plan" }), scan, NOW, planMenu)).toBeNull();
  });
});

describe("the screen is compared with the call, because the transcript trails it", () => {
  const batch = scanTranscript(transcript(call("q", "AskUserQuestion", NOW - MIN, "m1"), call("b", "Bash", NOW - MIN, "m1")));

  test("a question answered at the terminal, its result not written yet, while the next call's permission is open", () => {
    for (const menu of [permissionMenu, planMenu, terminalMenu, selectList]) expect(judgeTmux(poll({ tool_use_id: "q" }), batch, NOW, menu)?.reason).toBe("another-waits");
    expect(judgeTmux(poll({ tool_use_id: "q" }), batch, NOW, questionMenu)).toBeNull();
  });

  test("a plan's answer never goes to a question, a permission or a terminal dialog, and goes to a plan menu whatever its words", () => {
    const plan = scanTranscript(transcript(call("plan", "ExitPlanMode", NOW - MIN, "m1"), call("b", "Bash", NOW - MIN, "m1")));
    for (const menu of [permissionMenu, questionMenu, terminalMenu, selectList]) expect(judgeTmux(poll({ tool_use_id: "plan" }), plan, NOW, menu)?.reason).toBe("another-waits");
    for (const menu of [planMenu, { ...planMenu, question: "Ready to code?" }]) expect(judgeTmux(poll({ tool_use_id: "plan" }), plan, NOW, menu)).toBeNull();
  });
});

describe("judging an answer by the transcript", () => {
  const permissionWaits = scanTranscript(transcript(call("plan", "ExitPlanMode", NOW - 5 * MIN), result("plan", NOW - 4 * MIN), call("bash", "Bash", NOW)));

  test("a plan's answer while a permission waits is late", () => {
    expect(judgeTmux(poll({ tool_use_id: "plan" }), permissionWaits, NOW - MIN)?.reason).toBe("no-longer-waiting");
  });

  test("an answer to a call that is open but not the one waiting is late", () => {
    const two = scanTranscript(transcript(call("plan", "ExitPlanMode", NOW - 2 * MIN), call("bash", "Bash", NOW)));
    expect(judgeTmux(poll({ tool_use_id: "plan" }), two, NOW)?.reason).toBe("another-waits");
  });

  test("an answer in time goes through", () => {
    expect(judgeTmux(poll({ tool_use_id: "bash" }), permissionWaits, NOW)).toBeNull();
  });

  test("an id the transcript never shows is late", () => {
    expect(judgeTmux(poll({ tool_use_id: "toolu_nowhere" }), permissionWaits, NOW)?.reason).toBe("not-in-transcript");
  });

  describe("an answer with no id", () => {
    test("sent before the waiting call opened is late", () => {
      expect(judgeTmux(poll(), permissionWaits, NOW - 10 * MIN)?.reason).toBe("sent-before-open");
    });

    test("sent after it opened goes through", () => {
      expect(judgeTmux(poll(), permissionWaits, NOW + 5_000)).toBeNull();
    });

    test("sent too close to the opening to tell goes through, as before", () => {
      expect(judgeTmux(poll(), permissionWaits, NOW - ANSWER_CLOCK_SKEW_MS + 1)).toBeNull();
      expect(judgeTmux(poll(), permissionWaits, NOW - ANSWER_CLOCK_SKEW_MS - 1)?.reason).toBe("sent-before-open");
    });

    test("with no send time known it goes through", () => {
      expect(judgeTmux(poll(), permissionWaits, undefined)).toBeNull();
    });

    test("with no call waiting it goes through", () => {
      expect(judgeTmux(poll(), scanTranscript(transcript(call("a", "Read", NOW), result("a", NOW + 1))), NOW - MIN)).toBeNull();
    });
  });
});

describe("judging an answer by the SDK's pending requests", () => {
  const bash = { toolUseId: "bash", createdAt: NOW };
  const question = { toolUseId: "q", createdAt: NOW - 5 * MIN };

  test("an id that is not the open question's is late, whether another request waits or none does", () => {
    expect(lateSdkAnswer(poll({ tool_use_id: "plan" }), [bash], undefined, NOW)?.reason).toBe("another-waits");
    expect(lateSdkAnswer(poll({ tool_use_id: "plan" }), [question], question, NOW)?.reason).toBe("another-waits");
    expect(lateSdkAnswer(poll({ tool_use_id: "plan" }), [], undefined, NOW)?.reason).toBe("no-longer-waiting");
  });

  test("a permission's id never lets an answer reach a question", () => {
    expect(lateSdkAnswer(poll({ tool_use_id: "bash" }), [bash, question], question, NOW)?.reason).toBe("another-waits");
  });

  test("words for a request that is gone still go in as a message when nothing waits, and not when something does", () => {
    const words = poll({ keys: ["4"], text: "Split step 2.", tool_use_id: "plan" });
    expect(lateSdkAnswer(words, [], undefined, NOW)).toBeNull();
    expect(lateSdkAnswer(words, [bash], undefined, NOW)?.reason).toBe("another-waits");
  });

  test("the open question's id goes through, also beside a permission", () => {
    expect(lateSdkAnswer(poll({ tool_use_id: "q" }), [bash, question], question, NOW)).toBeNull();
  });

  test("without an id, sent before what waits opened is late and after it is not", () => {
    expect(lateSdkAnswer(poll(), [bash], undefined, NOW - 10 * MIN)?.reason).toBe("sent-before-open");
    expect(lateSdkAnswer(poll(), [bash], undefined, NOW + 1)).toBeNull();
    expect(lateSdkAnswer(poll(), [bash], undefined, NOW - ANSWER_CLOCK_SKEW_MS + 1)).toBeNull();
    expect(lateSdkAnswer(poll(), [bash], undefined, undefined)).toBeNull();
  });

  test("without an id, a permission that opened after the question does not make the question's answer late", () => {
    expect(lateSdkAnswer(poll(), [question, bash], question, NOW - 2 * MIN)).toBeNull();
    expect(lateSdkAnswer(poll(), [question, bash], question, NOW - 9 * MIN)?.reason).toBe("sent-before-open");
  });

  test("a grok host numbers its calls itself, so only the time is judged there", () => {
    expect(lateSdkAnswer(poll({ tool_use_id: "toolu_from_grok_card" }), [question], question, NOW, "grok")).toBeNull();
    expect(lateSdkAnswer(poll({ tool_use_id: "x" }), [question], question, NOW - 15 * MIN, "grok")?.reason).toBe("sent-before-open");
  });
});

describe("what the person is told", () => {
  test("it says nothing was pressed and keeps the notes of Request changes", () => {
    const err = new LateAnswerError("another-waits", poll({ keys: ["4"], text: "Split step 2.", display: "Requested changes" }));
    const notice = lateAnswerNotice(err);
    expect(notice).toContain("Requested changes");
    expect(notice).toContain("came too late");
    expect(notice).toContain("No key was pressed");
    expect(notice).toContain("Split step 2.");
  });

  test("a refused answer is said in the session and only a refused answer", async () => {
    const said: Array<{ conversationId: string; subtype: string; content: string }> = [];
    const sync = { addMessage: async (m: any) => { said.push(m); } };
    await tellLateAnswer(sync, "conv1", new LateAnswerError("no-longer-waiting", poll()));
    await tellLateAnswer(sync, "conv1", new UndeliverableMessageError("something else"));
    expect(said.map((m) => [m.conversationId, m.subtype])).toEqual([["conv1", "answer_too_late"]]);
  });

  test("the delivery path counts a late answer as a verdict, not a failure to retry", () => {
    expect(isDeliveryVerdict(new LateAnswerError("no-longer-waiting", poll()))).toBe(true);
  });
});

describe("the tmux check, from the pane to the transcript", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

  function setup(initial: string | null, sessionId = "sess-1") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "late-answer-"));
    dirs.push(dir);
    const file = path.join(dir, "t.jsonl");
    if (initial !== null) fs.writeFileSync(file, initial);
    const logs: string[] = [];
    const naps: number[] = [];
    const deps = (over: { onSleep?: () => void } = {}) => ({
      tmuxExec: async () => ({ stdout: `${sessionId}\n` }),
      findSessionFile: async () => (initial === null ? null : { path: file }),
      log: (l: string) => logs.push(l),
      sleep: async (ms: number) => { naps.push(ms); over.onSleep?.(); },
    });
    return { file, logs, naps, deps };
  }

  test("a late plan answer while a permission waits throws before any key", async () => {
    const t = setup(transcript(call("plan", "ExitPlanMode", NOW - 5 * MIN), result("plan", NOW - 4 * MIN), call("bash", "Bash", NOW)));
    await expect(refuseLateTmuxAnswer("%1", poll({ tool_use_id: "plan" }), "claude", "m1", null, t.deps())).rejects.toBeInstanceOf(LateAnswerError);
    expect(t.naps).toEqual([]);
  });

  test("an answer for the waiting call passes", async () => {
    const t = setup(transcript(call("bash", "Bash", NOW)));
    await refuseLateTmuxAnswer("%1", poll({ tool_use_id: "bash" }), "claude", "m1", null, t.deps());
  });

  test("a call the transcript writes a moment after its card shows is waited for", async () => {
    const t = setup(transcript(call("earlier", "Read", NOW - 1000), result("earlier", NOW - 900)));
    const deps = t.deps({ onSleep: () => fs.appendFileSync(t.file, call("plan", "ExitPlanMode", NOW) + "\n") });
    await refuseLateTmuxAnswer("%1", poll({ tool_use_id: "plan" }), "claude", "m1", null, deps);
    expect(t.naps.length).toBe(1);
  });

  test("a call the transcript never shows is refused once the wait is over", async () => {
    const t = setup(transcript(call("earlier", "Read", NOW - 1000)));
    await expect(refuseLateTmuxAnswer("%1", poll({ tool_use_id: "plan" }), "claude", "m1", null, t.deps())).rejects.toMatchObject({ reason: "not-in-transcript" });
    expect(t.naps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(2_000);
  });

  test("an old-form answer is judged by the time the row was sent", async () => {
    const t = setup(transcript(call("bash", "Bash", Date.now())));
    setForcedPastDialog("old-form-late", false, Date.now() - 10 * MIN);
    await expect(refuseLateTmuxAnswer("%1", poll(), "claude", "old-form-late", null, t.deps())).rejects.toMatchObject({ reason: "sent-before-open" });
    setForcedPastDialog("old-form-timely", false, Date.now() + 1000);
    await refuseLateTmuxAnswer("%1", poll(), "claude", "old-form-timely", null, t.deps());
  });

  describe("an old-form answer whose menu the transcript does not hold yet", () => {
    isolateCodecastDirEachTest("late-answer-config-");
    const quiet = () => transcript(call("earlier", "Read", Date.now() - 20 * MIN), result("earlier", Date.now() - 20 * MIN));

    test("waits for the call to be written, and is refused when it predates it", async () => {
      const t = setup(quiet());
      setForcedPastDialog("lagging", false, Date.now() - 10 * MIN);
      const deps = t.deps({ onSleep: () => fs.appendFileSync(t.file, call("bash", "Bash", Date.now()) + "\n") });
      await expect(refuseLateTmuxAnswer("%1", poll(), "claude", "lagging", permissionMenu, deps)).rejects.toMatchObject({ reason: "sent-before-open" });
      expect(t.naps.length).toBe(1);
    });

    test("an answer too fresh to be late is not held up", async () => {
      const t = setup(quiet());
      setForcedPastDialog("fresh", false, Date.now() - 1000);
      await refuseLateTmuxAnswer("%1", poll(), "claude", "fresh", permissionMenu, t.deps());
      expect(t.naps).toEqual([]);
    });

    test("a question, which the transcript holds only once answered, opened when the hook saw it asked", async () => {
      const t = setup(quiet());
      const asked = path.join(defaultConfigDir(), "ask-input", "sess-1.json");
      fs.mkdirSync(path.dirname(asked), { recursive: true });
      fs.writeFileSync(asked, "{}");
      setForcedPastDialog("before-question", false, Date.now() - 10 * MIN);
      await expect(refuseLateTmuxAnswer("%1", poll(), "claude", "before-question", questionMenu, t.deps())).rejects.toMatchObject({ reason: "sent-before-open" });
      fs.utimesSync(asked, new Date(Date.now() - 15 * MIN), new Date(Date.now() - 15 * MIN));
      await refuseLateTmuxAnswer("%1", poll(), "claude", "before-question", questionMenu, t.deps());
      expect(t.naps).toEqual([]);
    });
  });

  test("with no transcript to read the answer goes as before, and the log says why", async () => {
    const t = setup(null);
    await refuseLateTmuxAnswer("%1", poll({ tool_use_id: "plan" }), "claude", "m1", null, t.deps());
    expect(t.logs.join("\n")).toContain("pressing it as before");
  });

  test("a pane of another agent is not judged by a Claude transcript", async () => {
    const t = setup(transcript(call("bash", "Bash", NOW)));
    await refuseLateTmuxAnswer("%1", poll({ tool_use_id: "plan" }), "codex", "m1", null, t.deps());
  });

  test("only the tail of a long transcript is read, from a whole line", async () => {
    const filler = JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(1000) } });
    const t = setup(Array.from({ length: 3000 }, () => filler).join("\n") + "\n" + call("bash", "Bash", NOW) + "\n");
    await refuseLateTmuxAnswer("%1", poll({ tool_use_id: "bash" }), "claude", "m1", null, t.deps());
  });
});

describe("when an answer was sent", () => {
  test("a message handed over on reconnect was written when its own id says, never later than the server took it", () => {
    const wrote = NOW - 40 * MIN;
    expect(rowSentAt({ created_at: NOW, client_id: `optimistic_${wrote}_k3x9` })).toBe(wrote);
    expect(rowSentAt({ created_at: NOW, client_id: `optimistic_${NOW + MIN}_k3x9` })).toBe(NOW);
    expect(rowSentAt({ created_at: NOW, client_id: "late-answer_1" })).toBe(NOW);
    expect(rowSentAt({ created_at: NOW })).toBe(NOW);
  });
});

describe("the daemon's wiring (source scans: the delivery loop is too large to drive from here)", () => {
  const source = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");

  test("the branch that cancels an undeliverable message also says a late answer was refused", () => {
    const branch = source.slice(source.indexOf("err instanceof UndeliverableMessageError || err instanceof CloudAgentUnsentError"));
    expect(branch.slice(0, 900)).toContain("tellLateAnswer(syncService, msg.conversation_id, err)");
  });

  test("each scanned row hands its server time to the check, and every poll goes through it before a key", () => {
    expect(source).toContain("setForcedPastDialog(msg._id, forced, rowSentAt(msg))");
    const poll = source.slice(source.indexOf("async function injectViaTmuxInner"));
    expect(poll.indexOf("if (!fallbackText) await refuseLateAnswer(target, poll")).toBeGreaterThan(0);
    expect(poll.indexOf("refuseLateAnswer(target, poll")).toBeLessThan(poll.indexOf('send-keys", "-t", target, "Escape"'));
  });
});
