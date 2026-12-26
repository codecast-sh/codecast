// Stories from the review of the wake choice: a message nobody read, taken back and built again, must lose nobody.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { settleWakes } from "./prWake.testkit";
import { flushHandBacks } from "./prWake.testkit";
import { bindShepherd, wakeLimits, wakeShepherd } from "./prShepherd";
import { applyPause, applyResume } from "./agentTasks";
import { CONV, MIN, T0, handedOver, world } from "./prShepherd.world.testkit";

afterEach(() => setSystemTime());

describe("a paused pull request in a message taken back", () => {
  test("a comment on another pull request sends the message without it, and keeps its reasons for the resume", async () => {
    const w = await handedOver();
    expect(w.told()).toEqual([1, 2, 3]);
    // PR 3 follows on PR 2's trigger. A person pauses PR 3's own trigger, and a comment lands on PR 1 after the grace.
    await applyPause(w.ctx, w.trig(3));
    await flushHandBacks(w.ctx, w.scheduled);
    setSystemTime(T0 + 4 * MIN);
    w.comment(1, "c1");
    await wakeShepherd(w.ctx, "pr_1" as any, "review_comment_created", "samvit on a.ts:1");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.told()).toEqual([1, 2]);
    // It is not on the message, so its wake is not either: what it was woken for waits for the resume.
    expect(w.pr(3).shepherd_wake_task_id).toBeUndefined();
    expect(w.pr(3).shepherd_last_wake_at).toBeUndefined();
    expect(w.pr(3).shepherd_pending_reasons).toContain("review_comment_created");
    // Resuming wakes it again, on its own trigger, with what waited.
    setSystemTime(T0 + 20 * MIN);
    w.finish(2);
    await applyResume(w.ctx, w.trig(3));
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toEqual(["task_3"]);
    expect(w.promptOf("task_3")).toContain("a.ts");
  });
});

describe("every reason of a message nobody read comes back", () => {
  test("a red check and a comment in one message: the check goes green, and the comment is still told", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2, checks_state: "success" }]);
    w.comment(1, "c1");
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed", "lint");
    await wakeShepherd(w.ctx, "pr_1" as any, "review_comment_created", "samvit on a.ts:1");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.told()).toEqual([1]);
    // The check goes green. Then PR 2 hears a comment, after the grace.
    w.pr(1).checks_state = "success";
    setSystemTime(T0 + 4 * MIN);
    w.comment(2, "c2");
    await wakeShepherd(w.ctx, "pr_2" as any, "review_comment_created", "samvit on a.ts:1");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.told()).toEqual([1, 2]);
  });

  test("pausing and resuming one pull request keeps the comment that rode with its failed check", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }]);
    w.comment(1, "c1");
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed", "lint");
    await wakeShepherd(w.ctx, "pr_1" as any, "review_comment_created", "samvit on a.ts:1");
    await settleWakes(w.ctx, w.scheduled);
    w.pr(1).checks_state = "success";
    await applyPause(w.ctx, w.trig(1));
    await flushHandBacks(w.ctx, w.scheduled);
    expect(w.pr(1).shepherd_pending_reasons).toContain("review_comment_created");
    await applyResume(w.ctx, w.trig(1));
    await settleWakes(w.ctx, w.scheduled);
    expect(w.told()).toEqual([1]);
  });
});

describe("a machine asleep on another pull request's run", () => {
  const chains = (w: ReturnType<typeof world>) => w.scheduled.filter((s) => s.args?.pr_id === "pr_1");

  test("a comment waits for the run to end, however long it takes, and is told then", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2, checks_state: "success" }]);
    w.claim(2);
    w.comment(1, "c1");
    await wakeShepherd(w.ctx, "pr_1" as any, "review_comment_created", "samvit on a.ts:1");
    // Past the twenty tries the run itself has, and well beyond.
    const answers = await settleWakes(w.ctx, w.scheduled, 40);
    expect(answers.at(-1)?.reason).toBe("retry_scheduled");
    expect(w.pr(1).shepherd_pending_reasons).toEqual(["review_comment_created"]);
    // From then on it looks again every quarter of an hour.
    const next = chains(w);
    expect(next).toHaveLength(1);
    expect(next[0].delay).toBe(15 * MIN);
    // The machine wakes, the run ends: the comment goes out.
    w.finish(2);
    await settleWakes(w.ctx, w.scheduled, 5);
    expect(w.armed()).toEqual(["task_1"]);
    expect(w.pr(1).shepherd_wake_chain_until).toBeUndefined();
  });

  test("the chain ends when the pull request closes or the shepherd is turned off, and a new event never leaves two", async () => {
    for (const how of ["closed", "off"]) {
      setSystemTime(T0);
      const w = world([{ number: 1 }, { number: 2, checks_state: "success" }]);
      w.claim(2);
      w.comment(1, "c1");
      await wakeShepherd(w.ctx, "pr_1" as any, "review_comment_created", "samvit on a.ts:1");
      await settleWakes(w.ctx, w.scheduled, 30);
      expect(chains(w)).toHaveLength(1);
      if (how === "closed") w.pr(1).state = "merged"; else w.pr(1).shepherd_enabled = false;
      const answers = await settleWakes(w.ctx, w.scheduled, 5);
      expect(answers.map((a) => a.reason)).toEqual([how === "closed" ? "terminal" : "disabled"]);
      expect(chains(w)).toHaveLength(0);
      expect(w.pr(1).shepherd_wake_chain_until).toBeUndefined();
    }
    // A second event after the first chain's mark ran out starts its own chain, and the old one stops on finding it.
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2, checks_state: "success" }]);
    w.claim(2);
    w.comment(1, "c1");
    await wakeShepherd(w.ctx, "pr_1" as any, "review_comment_created", "samvit on a.ts:1");
    await settleWakes(w.ctx, w.scheduled, 30);
    w.comment(1, "c2");
    await wakeShepherd(w.ctx, "pr_1" as any, "review_comment_created", "samvit on a.ts:1");
    const answers = await settleWakes(w.ctx, w.scheduled, 25);
    expect(answers.map((a) => a.reason)).toContain("delivered");
    expect(chains(w)).toHaveLength(1);
  });

  test("a run of its own pull request still gives up after its tries", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }]);
    w.claim(1);
    w.comment(1, "c1");
    await wakeShepherd(w.ctx, "pr_1" as any, "review_comment_created", "samvit on a.ts:1");
    const answers = await settleWakes(w.ctx, w.scheduled, 40);
    expect(answers.at(-1)?.reason).toBe("still_running");
    expect(w.pr(1).shepherd_pending_reasons).toEqual([]);
    expect(chains(w)).toHaveLength(0);
  });
});

describe("a trigger a person paused", () => {
  /** One pull request, paused from its trigger's own page, with a comment that came in before and waits. */
  async function pausedWithComment() {
    setSystemTime(T0);
    const w = world([{ number: 1 }], { team_memberships: [{ _id: "m1", user_id: "user_1", team_id: "team_1" }] });
    w.comment(1, "c1");
    await wakeShepherd(w.ctx, "pr_1" as any, "review_comment_created", "samvit on a.ts:1");
    await settleWakes(w.ctx, w.scheduled);
    await applyPause(w.ctx, w.trig(1));
    await flushHandBacks(w.ctx, w.scheduled);
    expect(w.trig(1).status).toBe("paused");
    expect(w.pr(1).shepherd_pending_reasons).toEqual(["review_comment_created"]);
    return w;
  }
  const triggers = (w: ReturnType<typeof world>) => w.db._tables.agent_tasks.filter((t: any) => t.event_filter?.event_type === "pr_shepherd");

  test("the page's own question says it is paused, and says nothing of it for a running shepherd", async () => {
    const w = await pausedWithComment();
    w.ctx.auth = { getUserIdentity: async () => ({ subject: "user_1|session" }) };
    expect(await (wakeLimits as any)._handler(w.ctx, { pr_id: "pr_1" })).toEqual({ paused: true });
    await applyResume(w.ctx, w.trig(1));
    expect(await (wakeLimits as any)._handler(w.ctx, { pr_id: "pr_1" })).toBeNull();
  });

  test("changing the choice leaves it paused, makes no second trigger, and resuming sends what waits", async () => {
    const w = await pausedWithComment();
    await bindShepherd(w.ctx, w.pr(1), CONV, true, "everything");
    await flushHandBacks(w.ctx, w.scheduled);
    expect(w.pr(1).shepherd_wakes).toBe("everything");
    expect(triggers(w)).toHaveLength(1);
    expect(w.trig(1).status).toBe("paused");
    expect(w.pr(1).shepherd_task_id).toBe("task_1");
    expect(w.pr(1).shepherd_pending_reasons).toEqual(["review_comment_created"]);
    expect(w.armed()).toEqual([]);
    await applyResume(w.ctx, w.trig(1));
    await settleWakes(w.ctx, w.scheduled);
    expect(w.told()).toEqual([1]);
  });

  test("turning it on with no choice is asking for it to run: it resumes, and sends what waits", async () => {
    const w = await pausedWithComment();
    await bindShepherd(w.ctx, w.pr(1), CONV, true);
    await settleWakes(w.ctx, w.scheduled);
    expect(triggers(w)).toHaveLength(1);
    expect(w.trig(1).status).toBe("scheduled");
    expect(w.told()).toEqual([1]);
  });

  test("binding it to another session is a move, as before: the paused trigger is stood down and a new one made", async () => {
    const w = await pausedWithComment();
    await bindShepherd(w.ctx, w.pr(1), "conv_2" as any, true, "work");
    expect(w.trig(1).status).toBe("completed");
    expect(triggers(w).filter((t: any) => t.status === "scheduled")).toHaveLength(1);
    expect(w.pr(1).shepherd_task_id).not.toBe("task_1");
  });
});
