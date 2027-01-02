import { expect, test, setSystemTime } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { insertTask } from "./lib/triggerInsert";
import { cancelTasksBoundToConversation, reactivateTasksCanceledOnKill } from "./lib/agentTaskRows";

const auth = { api_token: "watch-test" };
const minute = 60_000;
const watch = {
  title: "Database stalls", prompt: "Investigate", precheck: "exit 1", watch: true,
  schedule_type: "recurring" as const, interval_ms: minute, created_device_id: "offline",
};

async function fixture() {
  const t = convexTest(schema, allModules);
  const owner = await t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name: "Owner" });
    await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(auth.api_token), name: "test", created_at: 1, last_used_at: 1 });
    return user_id;
  });
  const { id } = await t.run((ctx) => insertTask(ctx, owner, { ...watch, run_at: Date.now() - 4 * minute, display_summary: watch.title }));
  const args = { ...auth, task_id: id };
  return {
    t, owner, id, args, claim: { ...args, daemon_id: "daemon", require_watch: true },
    sweep: () => t.mutation(internal.agentTasks.reclaimStaleTasks, {}),
    notices: () => t.run((ctx) => ctx.db.query("notifications").collect()),
    row: () => t.run((ctx) => ctx.db.get(id)),
  };
}

test("an offline machine alerts once per outage, even after reading, and a quiet check restores coverage", async () => {
  const { t, owner, id, args, sweep, notices, row, claim } = await fixture();
  await sweep();
  const [alert] = await notices();
  expect(alert.recipient_user_id).toBe(owner);
  expect(alert.message).toContain("overdue");
  expect(alert.read).toBe(false);
  await t.run((ctx) => ctx.db.patch(alert._id, { read: true }));
  await sweep();
  expect(await notices()).toHaveLength(1);
  expect(await t.mutation(api.agentTasks.claimTask, claim)).toBeTruthy();
  expect((await row())?.watch_alert_id).toBe(alert._id);
  await t.mutation(api.agentTasks.skipTaskRun, { ...args, daemon_id: "daemon", command: watch.precheck, timed_out: false, exit_code: 1, duration_ms: 1, reason: "quiet" });
  expect((await row())?.watch_alert_id).toBeUndefined();
  await t.run((ctx) => ctx.db.patch(id, { run_at: Date.now() - 4 * minute }));
  await sweep();
  await sweep();
  expect(await notices()).toHaveLength(2);
  await t.mutation(api.agentTasks.claimTask, claim);
  await t.mutation(api.agentTasks.completeTaskRun, { ...args, daemon_id: "daemon" });
  expect((await notices()).every((n) => n.read)).toBe(true);
  expect((await row())?.watch_alert_id).toBeUndefined();
});

test("only overdue scheduled watches alert, and a held backlog cannot hide their prechecks", async () => {
  const { t, owner, id, sweep, notices } = await fixture();
  await t.run(async (ctx) => {
    await ctx.db.patch(id, { run_at: Date.now() - 2 * minute });
    await insertTask(ctx, owner, { ...watch, watch: undefined, run_at: 1, display_summary: "Ordinary" });
  });
  const due = await t.query(api.agentTasks.getDueTasks, { ...auth, limit: 1 });
  expect(due).toHaveLength(2);
  expect(due.map((task) => task._id)).toContain(id);
  await sweep();
  await t.run((ctx) => ctx.db.patch(id, { status: "paused", run_at: 1 }));
  await sweep();
  expect(await notices()).toEqual([]);
});

test("creation, edits and a claim racing an edit all require a recurring shell gate", async () => {
  const { t, args, claim, row } = await fixture();
  for (const edit of [{ precheck: "  " }, { schedule_type: "once" as const }]) {
    await expect(t.mutation(api.agentTasks.createTask, { ...auth, ...watch, ...edit })).rejects.toThrow("--watch");
    await expect(t.mutation(api.agentTasks.updateTask, { ...args, ...edit })).rejects.toThrow("--watch");
  }
  await t.mutation(api.agentTasks.updateTask, { ...args, watch: false, precheck: "" });
  expect(await t.mutation(api.agentTasks.claimTask, claim)).toBeNull();
  expect((await row())?.watch).toBeUndefined();
  await expect(t.mutation(api.agentTasks.updateTask, { ...args, watch: true })).rejects.toThrow("--watch");
  await t.mutation(api.agentTasks.updateTask, { ...args, watch: true, precheck: "exit 0" });
  expect((await row())?.watch).toBe(true);
});

test("a claim made under load takes a trigger that only messages a session, and not one edited since to start a run or a check", async () => {
  const { t, args, claim, home, id, row } = await withHome("claude_code");
  const set = (fields: Record<string, unknown>) => t.run((ctx) => ctx.db.patch(id, { watch: undefined, precheck: undefined, originating_conversation_id: home, ...fields }));
  await set({ originating_conversation_id: undefined });
  expect(await t.mutation(api.agentTasks.claimTask, claim)).toBeNull();
  await set({ precheck: "exit 0" });
  expect(await t.mutation(api.agentTasks.claimTask, claim)).toBeNull();
  expect((await row())?.status).toBe("scheduled");
  await set({});
  expect((await t.mutation(api.agentTasks.claimTask, claim))?._id).toBe(args.task_id);
});

test("a lost claim on an offline machine still alerts once, while a live lease does not", async () => {
  const { t, claim, id, notices, sweep } = await fixture();
  await t.mutation(api.agentTasks.claimTask, claim);
  await sweep();
  expect(await notices()).toHaveLength(0);
  await t.run((ctx) => ctx.db.patch(id, { lease_expires_at: Date.now() - 1 }));
  await sweep();
  await sweep();
  expect(await notices()).toHaveLength(1);
});

test("lost claims on an online device do not postpone the overdue threshold", async () => {
  const { t, id, claim, sweep, notices, row, owner } = await fixture();
  const slot = Date.now();
  const device = await t.run(async (ctx) => {
    await ctx.db.patch(id, { interval_ms: 5 * minute, run_at: slot });
    return ctx.db.insert("devices", { user_id: owner, device_id: "offline", last_seen: slot, label: "Test", platform: "linux" });
  });
  try {
    for (let lapse = 1; lapse <= 6; lapse++) {
      expect(await t.mutation(api.agentTasks.claimTask, claim)).toBeTruthy();
      const now = slot + lapse * 6 * minute;
      setSystemTime(now);
      await t.run((ctx) => ctx.db.patch(device, { last_seen: now }));
      await sweep();
      expect((await row())?.cadence_slot_at).toBe(slot);
      expect(await notices()).toHaveLength(lapse < 3 ? 0 : 1);
    }
  } finally {
    setSystemTime();
  }
});

test("a future cadence slot does not hide an overdue manual firing", async () => {
  const { t, id, sweep, notices } = await fixture();
  const now = Date.now();
  try {
    setSystemTime(now);
    await t.run((ctx) => ctx.db.patch(id, { requested_run_source: "manual", run_at: now - 3 * minute, cadence_slot_at: now + minute }));
    await sweep();
    expect(await notices()).toHaveLength(0);
    setSystemTime(now + 1);
    await sweep();
    expect(await notices()).toHaveLength(1);
  } finally {
    setSystemTime();
  }
});

for (const kind of ["retry", "limit", "recheck", "resume"] as const) {
  test(`a watch waits three intervals from its ${kind} before alerting`, async () => {
    const { t, id, owner, claim, args, sweep, notices, row } = await fixture();
    const now = Date.now();
    const daemon = { ...args, daemon_id: claim.daemon_id };
    try {
      setSystemTime(now);
      await t.run((ctx) => ctx.db.patch(id, { interval_ms: 5 * minute, run_at: now - 60 * minute }));
      if (kind === "resume") {
        await t.mutation(api.agentTasks.pauseTask, args);
        await t.mutation(api.agentTasks.resumeTask, args);
      } else {
        await t.mutation(api.agentTasks.claimTask, claim);
        if (kind === "recheck") {
          await t.mutation(api.agentTasks.completeTaskRun, { ...daemon, rearm_at: now + 30 * minute });
        } else {
          if (kind === "limit") await t.run((ctx) => ctx.db.insert("conversations", {
            user_id: owner, session_id: "parked", status: "active", pending_api_error_kind: "limit",
            agent_type: "claude_code", started_at: now, updated_at: now, message_count: 1, is_private: false,
          }));
          await t.mutation(api.agentTasks.failTaskRun, { ...daemon, run_session_uuid: kind === "limit" ? "parked" : undefined, error: "Interrupted" });
        }
      }
      const armed = await row();
      if (kind === "limit") expect(armed?.parked_run_session_uuid).toBe("parked");
      const due = kind === "resume" ? now : armed!.run_at!;
      setSystemTime(due + 30_000);
      await sweep();
      expect(await notices()).toHaveLength(0);
      setSystemTime(due + 15 * minute + 1);
      await sweep();
      expect(await notices()).toHaveLength(1);
    } finally {
      setSystemTime();
    }
  });
}

async function withHome(agent_type: "codecast" | "claude_code") {
  const f = await fixture();
  const home = await f.t.run((ctx) => ctx.db.insert("conversations", {
    user_id: f.owner, agent_type, session_id: "watch-home", status: "active",
    started_at: Date.now(), updated_at: Date.now(), message_count: 1, is_private: false,
  }));
  return { ...f, home };
}

for (const stop of ["pause", "kill"] as const) {
  test(`${stop} closes the alert and a later outage after restart alerts once`, async () => {
    const { t, args, owner, home, sweep, notices, row } = await withHome("claude_code");
    await t.mutation(api.agentTasks.updateTask, { ...args, originating_conversation_id: home });
    await sweep();
    const [first] = await notices();
    expect(first.read).toBe(false);
    if (stop === "pause") await t.mutation(api.agentTasks.pauseTask, args);
    else expect(await t.run((ctx) => cancelTasksBoundToConversation(ctx, owner, home))).toBe(1);
    expect((await row())?.watch_alert_id).toBeUndefined();
    expect((await notices())[0].read).toBe(true);
    try {
      setSystemTime(Date.now() + 7 * 86_400_000);
      if (stop === "pause") await t.mutation(api.agentTasks.resumeTask, args);
      else expect(await t.run((ctx) => reactivateTasksCanceledOnKill(ctx, owner, home))).toBe(1);
      await sweep();
      expect(await notices()).toHaveLength(1);
      setSystemTime(Date.now() + 60 * minute);
      await sweep();
      await sweep();
      expect(await notices()).toHaveLength(2);
      expect((await notices()).filter((n) => !n.read)).toHaveLength(1);
    } finally {
      setSystemTime();
    }
  });
}

test("a watch cannot be created on, moved to or enabled on a hosted session", async () => {
  const { t, args, owner, home, row } = await withHome("codecast");
  const hosted = { originating_conversation_id: home, interval_ms: 86_400_000 };
  await expect(t.run((ctx) => insertTask(ctx, owner, { ...watch, ...hosted, display_summary: watch.title }))).rejects.toThrow(/hosted session/);
  await expect(t.mutation(api.agentTasks.updateTask, { ...args, ...hosted })).rejects.toThrow(/hosted session/);
  expect((await row())?.originating_conversation_id).toBeUndefined();
  await t.mutation(api.agentTasks.updateTask, { ...args, ...hosted, watch: false });
  await expect(t.mutation(api.agentTasks.updateTask, { ...args, watch: true })).rejects.toThrow(/hosted session/);
  await t.mutation(api.agentTasks.updateTask, { ...args, originating_conversation_id: null, watch: true });
  expect((await row())?.watch).toBe(true);
});

test("a stopping daemon hands back a firing that never started: due at once, no retry counted, its slot kept", async () => {
  const { t, id, claim, row } = await fixture();
  const before = await row();
  const claimed = await t.mutation(api.agentTasks.claimTask, claim);
  const firings = [{ task_id: id, claimed_at: claimed!.firing_claimed_at }];
  const back = { ...auth, daemon_id: claim.daemon_id, firings };
  expect(await t.mutation(api.agentTasks.handBackFirings, { ...back, daemon_id: "other" })).toBe(0);
  expect((await row())?.status).toBe("running");
  expect(await t.mutation(api.agentTasks.handBackFirings, back)).toBe(1);
  const after = await row();
  expect(after).toMatchObject({ status: "scheduled", run_at: before!.run_at, retry_count: 0, run_count: 0 });
  expect(after?.lease_holder).toBeUndefined();
  expect((await t.query(api.agentTasks.getDueTasks, auth)).map((task) => task._id)).toEqual([id]);
  expect(await t.mutation(api.agentTasks.handBackFirings, back)).toBe(0);
});

test("a hand-back leaves a started run, and a firing the restarted daemon claimed since, as they are", async () => {
  const { t, id, owner, claim, row } = await fixture();
  const now = Date.now();
  const handBack = (claimed_at?: number) =>
    t.mutation(api.agentTasks.handBackFirings, { ...auth, daemon_id: claim.daemon_id, firings: [{ task_id: id, claimed_at }] });
  try {
    setSystemTime(now);
    const first = await t.mutation(api.agentTasks.claimTask, claim);
    // The claim's answer was lost, so the daemon cannot say when it was.
    expect(await handBack()).toBe(1);
    setSystemTime(now + 5_000);
    // The same daemon identity, after its restart.
    const second = await t.mutation(api.agentTasks.claimTask, claim);
    expect(await handBack(first!.firing_claimed_at)).toBe(0);
    expect((await row())?.status).toBe("running");
    await t.run((ctx) => ctx.db.insert("conversations", {
      user_id: owner, session_id: "run", status: "active", agent_type: "claude_code", agent_task_id: id,
      started_at: now, updated_at: now, message_count: 1, is_private: false,
    }));
    expect(await handBack(second!.firing_claimed_at)).toBe(0);
    expect((await row())?.status).toBe("running");
  } finally {
    setSystemTime();
  }
});
