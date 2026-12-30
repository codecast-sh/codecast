import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { TOKEN, world } from "./workQueue.testkit";
const NOW = Date.UTC(2030, 0, 7, 12);
beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => setSystemTime());
async function setup(scheduleType: "once" | "event" = "once") {
  const w = await world();
  const home = await w.conv("wake001", { message_count: 3 });
  const task = await w.t.run(ctx => ctx.db.insert("agent_tasks", {
    user_id: w.user, originating_conversation_id: home, title: "Check", prompt: "Look",
    schedule_type: scheduleType, run_at: NOW, mode: "apply", status: "scheduled",
    retry_count: 0, max_retries: 3, run_count: 0, created_at: NOW,
    ...(scheduleType === "event" ? { pending_events: [{ event_type: "pr_comment", title: "First", at: NOW }] } : {}),
  }));
  const claim = (daemon: string, legacy = false) => w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: task, daemon_id: daemon, ...(legacy ? {} : { delivery_protocol: "claim-v1" as const }) });
  const send = (daemon: string, generation?: number) => w.t.mutation(api.pendingMessages.sendMessageToSession, {
    api_token: TOKEN, conversation_id: home, origin: "scheduler",
    content: `<scheduled-task title="Check" task-id="${task}">Look</scheduled-task>`,
    ...(generation === undefined ? {} : { trigger_claim: { task_id: task, generation, daemon_id: daemon } }),
  });
  const complete = (daemon: string, generation?: number) => w.t.mutation(api.agentTasks.completeTaskRun, {
    api_token: TOKEN, task_id: task, daemon_id: daemon,
    ...(generation === undefined ? {} : { firing_generation: generation }),
  });
  const wake = async () => {
    await w.t.mutation(api.conversations.cliSetSessionVisibility, { api_token: TOKEN, session: String(home), action: "kill" });
    await w.t.mutation(api.pendingMessages.sendMessageToSession, { api_token: TOKEN, conversation_id: home, content: "continue", human: true });
  };
  const messages = () => w.t.run(async ctx => (await ctx.db.query("pending_messages").collect()).filter(m => m.origin === "scheduler"));
  return { ...w, task, home, claim, send, complete, wake, messages };
}
for (const sameDaemon of [false, true]) {
  test(`a delayed send cannot use a replacement claim, same daemon ${sameDaemon}`, async () => {
    const s = await setup();
    const first = (await s.claim("first"))!;
    await s.wake();
    setSystemTime(new Date(NOW + 120_000));
    const daemon = sameDaemon ? "first" : "second";
    const second = (await s.claim(daemon))!;
    expect(await s.send("first", first.firing_generation)).toBeNull();
    const message = await s.send(daemon, second.firing_generation);
    expect(message).not.toBeNull();
    expect(await s.send(daemon, second.firing_generation)).toBe(message);
    expect(await s.messages()).toHaveLength(1);
    expect(await s.complete("first", first.firing_generation)).toBe(false);
    expect(await s.complete(daemon, second.firing_generation)).toBe(true);
  });
}
for (const legacy of [false, true]) {
  test(`an expired rejected send cannot consume a firing, legacy ${legacy}`, async () => {
    const s = await setup();
    const first = (await s.claim("first"))!;
    setSystemTime(new Date(NOW + 360_000));
    expect(await s.send("first", legacy ? undefined : first.firing_generation)).toBeNull();
    expect(await s.complete("first")).toBe(false);
    expect(await s.messages()).toHaveLength(0);
    await s.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
    expect((await s.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN })).map(t => t._id)).toContain(s.task);
    const next = (await s.claim("next"))!;
    expect(await s.send("next", next.firing_generation)).not.toBeNull();
    expect(await s.complete("next", next.firing_generation)).toBe(true);
  });
}

test("a hand-back settles a firing whose message is in, and gives back one that sent nothing", async () => {
  const s = await setup();
  const first = (await s.claim("same"))!;
  const back = (claimed_at?: number) => s.t.mutation(api.agentTasks.handBackFirings, { api_token: TOKEN, daemon_id: "same", firings: [{ task_id: s.task, claimed_at }] });
  expect(first.firing_claimed_at).toBe(NOW);
  expect(await back(NOW - 1)).toBe(0);
  expect(await back(first.firing_claimed_at)).toBe(1);
  const next = (await s.claim("same"))!;
  expect(next.firing_generation).toBe((first.firing_generation ?? 0) + 1);
  expect(await s.send("same", first.firing_generation)).toBeNull();
  expect(await s.send("same", next.firing_generation)).not.toBeNull();
  expect(await back(next.firing_claimed_at)).toBe(0);
  expect((await s.t.run(ctx => ctx.db.get(s.task)))?.status).toBe("completed");
  expect(await s.claim("same")).toBeNull();
  expect(await s.messages()).toHaveLength(1);
});

test("a failure report counts a try for its own claim only, and settles a firing whose message is in", async () => {
  const s = await setup();
  const row = async () => (await s.t.run(ctx => ctx.db.get(s.task)))!;
  const fail = (firing_generation?: number) => s.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: s.task, daemon_id: "same", error: "refused", firing_generation });
  const first = (await s.claim("same"))!;
  expect(await fail(first.firing_generation)).toBe(true);
  expect((await row()).retry_count).toBe(1);
  // The refused claim is over: its send can no longer queue.
  expect(await s.send("same", first.firing_generation)).toBeNull();
  setSystemTime(new Date(NOW + 120_000));
  const next = (await s.claim("same"))!;
  expect(await fail(first.firing_generation)).toBe(false);
  expect((await row()).status).toBe("running");
  expect(await s.send("same", next.firing_generation)).not.toBeNull();
  expect(await fail(next.firing_generation)).toBe(true);
  expect((await row()).status).toBe("completed");
  expect((await row()).last_run_failed).not.toBe(true);
  expect(await s.messages()).toHaveLength(1);
});

test("claim replies are stable on retry and distinct within one clock tick", async () => {
  const s = await setup();
  const first = await s.claim("same");
  expect((await s.claim("same"))?.firing_generation).toBe(first?.firing_generation);
  await s.wake();
  const next = await s.claim("same");
  expect(next?.firing_generation).toBe((first?.firing_generation ?? 0) + 1);
  expect(await s.send("same", first?.firing_generation)).toBeNull();
  expect(await s.complete("same", first?.firing_generation)).toBe(false);
  expect(await s.send("same", next?.firing_generation)).not.toBeNull();
});

test("a receipt deduplicates retries even after expiry and completion", async () => {
  const s = await setup();
  const claim = await s.claim("first");
  const message = await s.send("first", claim?.firing_generation);
  expect(message).not.toBeNull();
  setSystemTime(new Date(NOW + 360_000));
  expect(await s.send("first", claim?.firing_generation)).toBe(message);
  expect(await s.complete("first", claim?.firing_generation)).toBe(true);
  expect(await s.send("first", claim?.firing_generation)).toBe(message);
  expect(await s.messages()).toHaveLength(1);
});

test("an unchanged legacy daemon delivers once against the new server", async () => {
  const s = await setup();
  expect(await s.claim("old", true)).not.toBeNull();
  const content = (await s.t.query(api.agentTasks.injectFrame, { api_token: TOKEN, task_id: s.task }))!;
  const send = () => s.t.mutation(api.pendingMessages.sendMessageToSession, {
    api_token: TOKEN, conversation_id: s.home, origin: "scheduler", content,
  });
  const receipt = await send();
  expect(receipt).not.toBeNull();
  expect(await send()).toBe(receipt);
  expect(await s.complete("old")).toBe(true);
  expect(await s.messages()).toHaveLength(1);
});

test("a passed changes gate survives a send lost before enqueue", async () => {
  const s = await setup();
  await s.t.run(ctx => ctx.db.patch(s.task, { schedule_type: "recurring", interval_ms: 60_000, precheck: "printf changed", precheck_mode: "changes", precheck_state: "before" }));
  await s.claim("first");
  expect(await s.t.mutation(api.agentTasks.passTaskPrecheck, {
    api_token: TOKEN, task_id: s.task, daemon_id: "first",
    command: "printf changed", precheck_mode: "changes", precheck_state: "after", message: "Original change",
  })).toBe(true);
  setSystemTime(new Date(NOW + 360_000));
  await s.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
  const next = (await s.claim("next"))!;
  expect(next.retry_count).toBeGreaterThan(0);
  expect((await s.t.run(ctx => ctx.db.get(s.task)))?.retry_count).toBe(0);
  expect((await s.claim("next"))?.precheck_message).toBe("Original change");
  expect(next.precheck_state).toBe("after");
  expect(next.precheck_message).toBe("Original change");
  const frame = await s.t.query(api.agentTasks.injectFrame, { api_token: TOKEN, task_id: s.task });
  expect(frame).toContain("Original change");
  expect(await s.send("next", next.firing_generation)).not.toBeNull();
  expect(await s.complete("next", next.firing_generation)).toBe(true);
  expect(await s.messages()).toHaveLength(1);
});

test("lease recovery settles an accepted send whose reply was lost", async () => {
  const s = await setup();
  const claim = await s.claim("first");
  const message = await s.send("first", claim?.firing_generation);
  setSystemTime(new Date(NOW + 360_000));
  await s.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
  expect((await s.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN })).map(t => t._id)).not.toContain(s.task);
  expect(await s.send("first", claim?.firing_generation)).toBe(message);
  expect(await s.messages()).toHaveLength(1);
});

test("recovering an event send consumes its batch and keeps later arrivals", async () => {
  const s = await setup("event");
  const first = await s.claim("first");
  const message = await s.send("first", first?.firing_generation);
  const late = { event_type: "pr_comment", title: "Later", at: NOW + 1, after_claim: true };
  await s.t.run(async ctx => {
    const task = (await ctx.db.get(s.task))!;
    await ctx.db.patch(s.task, { pending_events: [...task.pending_events!, late] });
  });
  setSystemTime(new Date(NOW + 360_000));
  await s.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
  expect((await s.t.run(ctx => ctx.db.get(s.task)))?.pending_events).toEqual([late]);
  const next = await s.claim("second");
  expect(await s.send("first", first?.firing_generation)).toBeNull();
  expect(await s.send("second", next?.firing_generation)).not.toBe(message);
  expect(await s.complete("second", next?.firing_generation)).toBe(true);
  expect(await s.messages()).toHaveLength(2);
  expect((await s.t.run(ctx => ctx.db.get(s.task)))?.pending_events).toBeUndefined();
});

test("a prior receipt at the same timestamp cannot consume a replacement event batch on wake", async () => {
  const s = await setup("event");
  const first = await s.claim("same");
  const message = (await s.send("same", first?.firing_generation))!;
  await s.t.run(ctx => ctx.db.patch(message, { status: "delivered", delivered_at: NOW }));
  expect(await s.complete("same", first?.firing_generation)).toBe(true);
  const nextBatch = [{ event_type: "pr_comment", title: "Next", at: NOW }];
  await s.t.run(ctx => ctx.db.patch(s.task, { pending_events: nextBatch, run_at: NOW }));
  expect(await s.claim("same")).not.toBeNull();
  await s.wake();
  const row = await s.t.run(ctx => ctx.db.get(s.task));
  expect(row?.status).toBe("scheduled");
  expect(row?.pending_events).toEqual(nextBatch);
  expect(row?.run_at).toBe(NOW);
});

for (const recover of [false, true]) {
  test(`an in-flight legacy send remains accepted across deployment, recovery ${recover}`, async () => {
    const s = await setup();
    await s.claim("legacy");
    await s.t.run(async ctx => {
      await ctx.db.patch(s.task, { firing_generation: undefined, firing_message_id: undefined });
      await ctx.db.insert("pending_messages", {
        conversation_id: s.home, from_user_id: s.user, owner_user_id: s.user, origin: "scheduler",
        content: `<scheduled-task task-id="${s.task}">Look</scheduled-task>`,
        status: "delivered", created_at: NOW, delivered_at: NOW, retry_count: 0,
      });
    });
    if (recover) {
      setSystemTime(new Date(NOW + 360_000));
      await s.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
    } else expect(await s.complete("legacy")).toBe(true);
    expect((await s.t.run(ctx => ctx.db.get(s.task)))?.status).toBe("completed");
    expect(await s.messages()).toHaveLength(1);
  });
}

for (const sameDaemon of [false, true]) {
  test(`legacy frame identity fences a delayed send, same daemon ${sameDaemon}`, async () => {
    const s = await setup();
    await s.claim("old", true);
    const oldFrame = (await s.t.query(api.agentTasks.injectFrame, { api_token: TOKEN, task_id: s.task }))!;
    await s.wake();
    setSystemTime(new Date(NOW + 120_000));
    const daemon = sameDaemon ? "old" : "new";
    await s.claim(daemon, true);
    const frame = (await s.t.query(api.agentTasks.injectFrame, { api_token: TOKEN, task_id: s.task }))!;
    const send = (content: string) => s.t.mutation(api.pendingMessages.sendMessageToSession, {
      api_token: TOKEN, conversation_id: s.home, origin: "scheduler", content,
    });
    expect(await send(oldFrame)).toBeNull();
    const receipt = await send(frame);
    expect(receipt).not.toBeNull();
    expect(await send(frame)).toBe(receipt);
    expect(await s.complete(daemon)).toBe(true);
    expect(await s.messages()).toHaveLength(1);
  });
}

test("an old daemon with a pre-deployment claim can enqueue and complete once", async () => {
  const s = await setup();
  await s.claim("old", true);
  await s.t.run(ctx => ctx.db.patch(s.task, { firing_generation: undefined, firing_protocol: undefined }));
  const receipt = await s.send("old");
  expect(receipt).not.toBeNull();
  expect(await s.send("old")).toBe(receipt);
  expect(await s.complete("old")).toBe(true);
  expect(await s.messages()).toHaveLength(1);
});

test("an unbound frame cannot borrow a versioned claim", async () => {
  const s = await setup();
  await s.claim("new");
  expect(await s.send("old")).toBeNull();
  expect(await s.complete("new")).toBe(false);
  expect(await s.messages()).toHaveLength(0);
});

test("editing a gate discards its pending delivery continuation", async () => {
  const s = await setup();
  await s.t.run(ctx => ctx.db.patch(s.task, {
    schedule_type: "recurring", interval_ms: 60_000, precheck: "printf old", precheck_mode: "changes", precheck_state: "old",
    precheck_message: "Old change", precheck_delivery_pending: true, retry_count: 0,
  }));
  await s.asUser.mutation(api.agentTasks.webUpdate, { task_id: s.task, precheck: "printf new" });
  const row = (await s.t.run(ctx => ctx.db.get(s.task)))!;
  expect(row.precheck_delivery_pending).toBeUndefined();
  expect(row.precheck_message).toBeUndefined();
  expect(row.precheck_state).toBeUndefined();
  expect(row.retry_count).toBe(0);
});
