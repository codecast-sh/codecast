// Answers that reach the SDK backend after what they answer has closed (test-helpers/sdkBackendWorld.ts).

import { describe, expect, test } from "bun:test";
import { LateAnswerError, lateAnswerNotice } from "../lateAnswer.js";
import { setForcedPastDialog } from "../pendingPromptHold.js";
import { askedQuestion, makeBackend, T, useBackends, worlds } from "../test-helpers/sdkBackendWorld.js";
import { fakeWorld, until, type FakeWorld } from "./testing/harness.js";

useBackends();

describe("ClaudeSdkBackend", () => {
  // A person's answer to a plan or a question names the call it answers. It goes to that call only while the
  // call is the one waiting: a late one never answers what is open by then (the daemon says so; lateAnswer.test.ts).
  describe("an answer that arrives late", () => {
    const plan = (over: Record<string, unknown> = {}) => JSON.stringify({ __cc_poll: true, keys: ["1"], display: "Start (clear context)", tool_use_id: "toolu_old_plan", ...over });
    const requestChanges = JSON.stringify({ __cc_poll: true, keys: ["4"], text: "Split step 2 in two.", display: "Requested changes", tool_use_id: "toolu_old_plan" });
    const userLines = (world: FakeWorld) => world.fakeLog().filter((l) => l.startsWith("user ")).length;

    // A Bash permission waits and no card of the person's is open.
    async function permissionWaits() {
      const world = fakeWorld(["tool-allow"]);
      worlds.push(world);
      const b = makeBackend(world);
      await b.backend.start("conv1", world.spec());
      await b.backend.deliver("conv1", "m1", "run it");
      await until(() => b.permissions.length > 0, 240_000, "permission");
      const pending = async () => (await b.backend.ensure("conv1"))!.state!.pending.map((p) => p.toolName);
      expect(await pending()).toEqual(["Bash"]);
      return { ...b, world, pending };
    }

    test("a plan answered while a permission waits presses nothing and is refused", async () => {
      const b = await permissionWaits();
      const before = userLines(b.world);
      await expect(b.backend.deliver("conv1", "m2", plan())).rejects.toBeInstanceOf(LateAnswerError);
      expect(await b.pending()).toEqual(["Bash"]);
      expect(b.activity.some((a) => a.turnCompletedAt)).toBe(false);
      expect(userLines(b.world)).toBe(before);
      await b.backend.stop("conv1", { forget: true });
    }, T);

    test("Request changes against a permission is refused and its notes are never typed into the session", async () => {
      const b = await permissionWaits();
      const before = userLines(b.world);
      const err = await b.backend.deliver("conv1", "m2", requestChanges).catch((e) => e);
      expect(err).toBeInstanceOf(LateAnswerError);
      expect(lateAnswerNotice(err)).toContain("Split step 2 in two.");
      expect(await b.pending()).toEqual(["Bash"]);
      expect(userLines(b.world)).toBe(before);
      await b.backend.stop("conv1", { forget: true });
    }, T);

    test("an answer without an id sent before the permission opened is refused too", async () => {
      const b = await permissionWaits();
      setForcedPastDialog("m2", false, { created_at: Date.now() - 10 * 60_000 });
      await expect(b.backend.deliver("conv1", "m2", plan({ tool_use_id: undefined }))).rejects.toBeInstanceOf(LateAnswerError);
      expect(await b.pending()).toEqual(["Bash"]);
      await b.backend.stop("conv1", { forget: true });
    }, T);

    test("an answer without an id sent after the permission opened goes as it did before", async () => {
      const b = await permissionWaits();
      setForcedPastDialog("m2", false, { created_at: Date.now() });
      // No question is open, so the keys have nothing to press: dropped, as before.
      expect(await b.backend.deliver("conv1", "m2", plan({ tool_use_id: undefined }))).toBe("dropped");
      expect(await b.pending()).toEqual(["Bash"]);
      await b.backend.stop("conv1", { forget: true });
    }, T);

    test("a question's answer in time still answers it, with its id and without one", async () => {
      for (const withId of [true, false]) {
        const b = await askedQuestion();
        const id = (await b.backend.ensure("conv1"))!.state!.pending[0].toolUseId;
        setForcedPastDialog("m2", false, { created_at: Date.now() });
        const answer = JSON.stringify({ __cc_poll: true, keys: ["2"], display: "Blue", ...(withId ? { tool_use_id: id } : {}) });
        expect(await b.backend.deliver("conv1", "m2", answer)).toBe("answered");
        await until(() => b.closed.length > 0, 240_000, "question closed");
        await b.backend.stop("conv1", { forget: true });
      }
    }, T);

    test("a late answer to an earlier question does not answer the newer one", async () => {
      const b = await askedQuestion();
      const stale = JSON.stringify({ __cc_poll: true, keys: ["2"], display: "Blue", tool_use_id: "toolu_earlier_question" });
      await expect(b.backend.deliver("conv1", "m2", stale)).rejects.toBeInstanceOf(LateAnswerError);
      expect(await b.open()).toEqual(["AskUserQuestion"]);
      expect(b.closed).toEqual([]);
      await b.backend.stop("conv1", { forget: true });
    }, T);
  });
});
