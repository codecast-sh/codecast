// Messages that reach the SDK backend while a question is open (test-helpers/sdkBackendWorld.ts).

import { describe, expect, test } from "bun:test";
import { SdkQuestionOpenError } from "./backend.js";
import { setForcedPastDialog } from "../pendingPromptHold.js";
import { askedQuestion, T, useBackends } from "../test-helpers/sdkBackendWorld.js";
import { until } from "./testing/harness.js";

useBackends();

describe("ClaudeSdkBackend", () => {
  const pick = JSON.stringify({ __cc_poll: true, keys: ["2"], display: "Blue" });


  test("a message a machine sent is held while a question is open, then goes in once it is answered", async () => {
    const b = await askedQuestion();
    await expect(b.backend.deliver("conv1", "m2", "The pull request was merged.", undefined, { machine: true })).rejects.toBeInstanceOf(SdkQuestionOpenError);
    // Not a deny, not an answer: the question is as the person left it.
    expect(await b.open()).toEqual(["AskUserQuestion"]);
    expect(b.closed).toEqual([]);
    expect(b.activity.some((a) => a.turnCompletedAt)).toBe(false);
    expect(await b.backend.deliver("conv1", "m3", pick, undefined, { machine: false })).toBe("answered");
    await until(() => b.closed.length > 0, 240_000, "question closed");
    expect(await b.open()).toEqual([]);
    // The turn the answer let finish is over before the held message goes in.
    await until(() => b.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    expect(await b.backend.deliver("conv1", "m2", "The pull request was merged.", undefined, { machine: true })).toBe("sent");
    await b.finish();
  }, T);

  test("a message the person typed still closes the question and goes in", async () => {
    const b = await askedQuestion();
    expect(await b.backend.deliver("conv1", "m2", "Actually, do it later.", undefined, { machine: false })).toBe("sent");
    expect(await b.open()).toEqual([]);
    expect(b.closed).toEqual(["conv1"]);
    await b.finish();
  }, T);

  // "Send again" on a refused answer sends the person's words as an ordinary message. Taken for the answer of
  // whatever question is open when it lands, it would deny that question with words the person wrote for another.
  test("a Send again is held while a question is open, never made its answer, and goes in once it is closed", async () => {
    const b = await askedQuestion();
    const words = "Blue buttons should go in step 2 of the plan";
    await expect(b.backend.deliver("conv1", "m2", words, undefined, { lateResend: true })).rejects.toBeInstanceOf(SdkQuestionOpenError);
    expect(await b.open()).toEqual(["AskUserQuestion"]);
    expect(b.closed).toEqual([]);
    expect(b.activity.some((a) => a.turnCompletedAt)).toBe(false);
    // The person's own typed message, sent the same way, still answers it.
    expect(await b.backend.deliver("conv1", "m3", pick, undefined, { machine: false })).toBe("answered");
    await until(() => b.closed.length > 0, 240_000, "question closed");
    await until(() => b.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
    expect(await b.backend.deliver("conv1", "m2", words, undefined, { lateResend: true })).toBe("sent");
    await b.finish();
  }, T);

  test("a poll answer reaches the question even when marked as a machine's", async () => {
    const b = await askedQuestion();
    expect(await b.backend.deliver("conv1", "m2", pick, undefined, { machine: true })).toBe("answered");
    expect(await b.open()).toEqual([]);
    await until(() => b.activity.some((a) => a.turnCompletedAt), 240_000, "turn end");
  }, T);

  test("a forced message from a machine goes through and closes the question", async () => {
    const b = await askedQuestion();
    expect(await b.backend.deliver("conv1", "m2", "Send anyway.", undefined, { machine: true, forced: true })).toBe("sent");
    expect(await b.open()).toEqual([]);
    await b.finish();
  }, T);
});
