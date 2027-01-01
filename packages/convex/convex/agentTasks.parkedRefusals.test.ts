// Why a parked Codex profile run is not continued, as each reader gets it: the trigger's owner, the session that set the
// trigger, and anyone else. The reasons name no account and no profile, so all of them read the true one; a pin failure
// still says only that the pin was not available.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { OLD_DAEMON_PIN_ERROR, PIN_NEVER_FALLS_BACK, isPinFailure, runSummaryForOthers } from "@codecast/shared/contracts/triggerAgent";
import { resumeProfileRun, sendRunPrompt, startProfileRun } from "../../cli/src/codexTriggerRun";
import { fakeCodexRunHost } from "../../cli/src/test-helpers/codexRunHost";
import { failureForArmingSession } from "./lib/agentTaskPins";
import { claim, parked } from "./agentTasks.parkedOwner.testkit";

setDefaultTimeout(60_000);

const resumes = { codex_parked_resume: true, device_id: "dev" };
const PROFILE = "work";
const task = { codex_profile: PROFILE, last_run_failed: true };

/** What the daemon says when it cannot take the thread up, by the code that says it. */
async function daemonReasons(): Promise<string[]> {
  const profile = { id: PROFILE } as never;
  const reason = async (arrange: (f: ReturnType<typeof fakeCodexRunHost>) => void, conversationId = "conv-parked", saved = true) => {
    const f = fakeCodexRunHost({ threadId: "thread-parked" });
    if (saved) f.savedConversations.add("conv-parked");
    arrange(f);
    return resumeProfileRun(f.host, { taskId: "t1", profile, record: async () => {} }, { conversationId, threadId: "thread-parked", generation: 1 }).then(() => "", (e: Error) => e.message);
  };
  return [
    await reason(() => {}, ""),
    await reason(() => {}, "conv-parked", false),
    await reason((f) => { f.fail.noServer = true; }),
    await reason((f) => { f.fail.staysSaved = true; }),
  ];
}

/** What the server says when the claim names a thread the daemon may not take up. */
async function serverReasons(): Promise<string[]> {
  const out: string[] = [];
  for (const [conv, patch] of [
    [{ codex_profile: "other" }, undefined],
    [{ owner_device_id: "elsewhere" }, undefined],
    [{}, { session_id: "not-the-thread" }],
  ] as const) {
    const p = await parked("codex", { mode: "off", conv: { codex_profile: PROFILE, ...conv }, task: { codex_profile: PROFILE } });
    if (patch) await p.w.t.run((ctx: any) => ctx.db.patch(p.conv, patch));
    out.push((await claim(p.w, p.id, resumes)).parked_run_refusal);
  }
  return out;
}

describe("the reasons a parked thread is not continued", () => {
  test("every one, from the code that words it, reads as it is to the session that set the trigger and to anyone else", async () => {
    const reasons = [...await daemonReasons(), ...await serverReasons()];
    expect(reasons).toHaveLength(7);
    for (const text of reasons) {
      expect(text).toBeTruthy();
      expect(text).toContain("nothing was started in its place");
      expect(isPinFailure(text)).toBe(false);
      expect(failureForArmingSession(task, text)).toBe(text);
      expect(runSummaryForOthers(text, task)).toBe(text);
      expect(text.toLowerCase()).not.toContain(PROFILE);
    }
    expect(new Set(reasons).size).toBe(7);
  });

  test("a profile named like a word of the reason is taken out of it wherever it stands, and the reason stays", async () => {
    const [text] = await daemonReasons();
    const read = runSummaryForOthers(text, { codex_profile: "session", last_run_failed: true });
    expect(read).toContain("[hidden]");
    expect(read).toContain("nothing was started in its place");
    expect(failureForArmingSession({ codex_profile: "session" }, text)).toBe(read);
  });
});

describe("a pin failure is still told as one", () => {
  const pinFailures = [
    `Codex profile "${PROFILE}" is not on this machine. Restore it, or change the trigger's profile. ${PIN_NEVER_FALLS_BACK}`,
    `The account this trigger is pinned to is not signed in (saved: spare, ${PROFILE}). ${PIN_NEVER_FALLS_BACK}`,
    `Codex profile "${PROFILE}" could not be read (saved: spare)`,
  ];
  test.each(pinFailures)("%s", (text) => {
    expect(isPinFailure(text)).toBe(true);
    expect(failureForArmingSession(task, text)).toBe("the account or profile this trigger is pinned to was not available");
    const others = runSummaryForOthers(text, task)!;
    expect(others).toContain("was not available");
    expect(others).not.toContain(PROFILE);
  });

  test("an older daemon's refusal of a trigger it cannot run reads as it did: its own words, to every reader", () => {
    expect(isPinFailure(OLD_DAEMON_PIN_ERROR)).toBe(false);
    expect(failureForArmingSession(task, OLD_DAEMON_PIN_ERROR)).toBe(OLD_DAEMON_PIN_ERROR);
    expect(runSummaryForOthers(OLD_DAEMON_PIN_ERROR, task)).toBe(OLD_DAEMON_PIN_ERROR);
  });
});

// The texts as the code on main writes them today, word for word: a daemon or a server that has not been updated still sends them,
// whatever this code says, and every reader gets the true one. Each ends with the pin sentence, which is no pin failure here.
describe("the refusals an older daemon or server sends", () => {
  const PIN = "The run was not started on another account: a pin is a choice about who pays";
  const MAIN_WRITES = [
    `The run's thread is not on this machine, so it was not continued and nothing was started in its place. ${PIN}`,
    `The run's thread could not be brought up in its Codex profile on this machine, so it was not continued and nothing was started in its place. ${PIN}`,
    `The run's session is not on the server, so it was not continued and nothing was started in its place. ${PIN}`,
    `The run's thread now runs under another Codex profile than the trigger's, so it was not continued and nothing was started in its place. ${PIN}`,
    `The run's thread is on another machine, so it was not continued and nothing was started in its place. ${PIN}`,
  ];
  test.each(MAIN_WRITES)("%s", (text) => {
    expect(PIN_NEVER_FALLS_BACK).toBe(PIN);
    expect(isPinFailure(text)).toBe(false);
    expect(failureForArmingSession(task, text)).toBe(text); // not "the account or profile this trigger is pinned to was not available"
    expect(runSummaryForOthers(text, task)).toBe(text); // the owner's and anyone else's view alike
    expect(text.toLowerCase()).not.toContain(PROFILE);
  });
});

// The reasons a run does not start that name no pin: the session it runs in could not be made, or its prompt could not be queued.
// They reach every reader as they are. A caught error's text, which can hold a path or a name from the system, is not in them.
describe("the reasons a profile run does not start that refuse no pin", () => {
  const CAUGHT = "ENOENT: no such file /home/nn/client-x/.secret-project";
  const startOf = (over: Record<string, unknown>) => ({ taskId: "t1", profile: { id: PROFILE, model: undefined, home: "/h/work-home", homeKind: "profile" }, cwd: "/repo", prompt: "go", sandbox: "danger-full-access", approvalPolicy: "never", memory: { noMemory: false, config: (base: unknown) => (base ? { config: base } : {}) }, register: async () => "conv-1", send: async () => "m1", record: async () => {}, ...over }) as never;
  const reasons = async () => [
    (await startProfileRun(fakeCodexRunHost().host, startOf({ register: async () => undefined })).catch((e) => e)).message,
    (await startProfileRun(fakeCodexRunHost().host, startOf({ register: async () => { throw new Error(CAUGHT); } })).catch((e) => e)).message,
    (await sendRunPrompt(startOf({ send: async () => null }), { conversationId: "conv-1", threadId: "t", profile: PROFILE, prompt: "created" }, "go").catch((e) => e)).message,
  ] as string[];

  test("each reads as it is to the session that set the trigger and to anyone else, and none holds the caught error's text", async () => {
    const texts = await reasons();
    expect(texts).toEqual([
      "The run's session could not be created (its folder is not synced on this machine), so its prompt was not sent",
      "The run's session could not be created on the server, so its prompt was not sent",
      "The run's prompt could not be queued, so the run did not start",
    ]);
    for (const text of texts) {
      expect(isPinFailure(text)).toBe(false);
      expect(failureForArmingSession(task, text)).toBe(text);
      expect(runSummaryForOthers(`Failed: ${text}`, task)).toBe(`Failed: ${text}`);
      expect(text).not.toMatch(/ENOENT|client-x|secret-project|\/home\//);
    }
  });

  test("a start that did refuse the pin is still told as one", async () => {
    const f = fakeCodexRunHost();
    f.fail.noServer = true;
    const text = (await startProfileRun(f.host, startOf({})).catch((e) => e)).message as string;
    expect(text).toContain(PIN_NEVER_FALLS_BACK);
    expect(isPinFailure(text)).toBe(true);
    expect(failureForArmingSession(task, text)).toBe("the account or profile this trigger is pinned to was not available");
  });

  // What a daemon that is not updated writes today, word for word: it keeps reading as it did.
  test.each([
    `The run's session could not be created on the server (cannot read /x/y), so its prompt was not sent. ${PIN_NEVER_FALLS_BACK}`,
    `The run's session could not be created (its folder is not synced on this machine), so its prompt was not sent. ${PIN_NEVER_FALLS_BACK}`,
    `The run's prompt could not be queued, so the run did not start. ${PIN_NEVER_FALLS_BACK}`,
  ])("an older daemon's %s", (text) => {
    expect(isPinFailure(text)).toBe(true);
    expect(failureForArmingSession(task, text)).toBe("the account or profile this trigger is pinned to was not available");
    expect(runSummaryForOthers(text, task)).toContain("was not available");
  });
});
