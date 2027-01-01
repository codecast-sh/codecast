// Why a parked Codex profile run is not continued, as each reader gets it: the trigger's owner, the session that set the
// trigger, and anyone else. The reasons name no account and no profile, so all of them read the true one; a pin failure
// still says only that the pin was not available.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { OLD_DAEMON_PIN_ERROR, PIN_NEVER_FALLS_BACK, isPinFailure, runSummaryForOthers } from "@codecast/shared/contracts/triggerAgent";
import { resumeProfileRun } from "../../cli/src/codexTriggerRun";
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

  test("an older daemon's refusal reads as it did", () => {
    expect(isPinFailure(OLD_DAEMON_PIN_ERROR)).toBe(OLD_DAEMON_PIN_ERROR.includes(PIN_NEVER_FALLS_BACK));
  });
});
