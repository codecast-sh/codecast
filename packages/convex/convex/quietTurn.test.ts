// A session that went quiet with its work unfinished: continued once per human
// request, and whoever answers for it told whenever it is not.
import { quietTurnMessage } from "./lib/recoverQuietTurn";
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { DORMANT_CLAIM_TTL_MS } from "@codecast/shared/contracts";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import type { SettleVerdict } from "./idleSummary";
import schema from "./schema";
import { stopAndSendForUser } from "./daemonCommandUtils";
import { writeMessageBatch } from "./messages";
import { scheduleNeedsInputCheck } from "./managedSessions";
import { scheduleParkCheck } from "./lib/parkCheck";
import { enqueuePendingMessage } from "./pendingMessages";

const HOUR = 60 * 60_000;

/** What the classifier's reading writes: a stall is a needs_input verdict that says so. */
type Reading = SettleVerdict | "stalled";
const reading = (read: Reading) => read === "stalled"
  ? { settle_verdict: "needs_input" as const, settle_stalled: true, idle_summary: "Tell it to run the fix" }
  : { settle_verdict: read };

async function quiet(status: string, conv: Record<string, unknown> = {}, ago = 3 * HOUR) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const at = now - ago;
  const id = await t.run(async ctx => {
    const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
    await ctx.db.insert("system_config", { key: "quiet_turn_recovery", value: JSON.stringify({ enabled: true, userIds: [user_id], excludedDeviceIds: [] }), updated_at: now });
    await ctx.db.insert("devices", { user_id, device_id: "test-host", label: "Test", platform: "darwin", last_seen: now });
    const id = await ctx.db.insert("conversations", {
      owner_device_id: "test-host",
      user_id, agent_type: "claude_code", session_id: "quiet", started_at: at, updated_at: at,
      message_count: 2, is_private: true, status: "active", last_person_turn_at: at, ...conv,
    } as any);
    await ctx.db.insert("managed_sessions", {
      session_id: "quiet", user_id, pid: 1, started_at: at, last_heartbeat: now,
      conversation_id: id, agent_status: status, agent_status_updated_at: at,
    } as any);
    for (const [role, content] of [["user", "Fix the test"], ["assistant", "Now running the fix:"]]) {
      await ctx.db.insert("messages", { conversation_id: id, timestamp: at + (role === "user" ? 0 : 1), role, content } as any);
    }
    return id;
  });
  const patch = (fields: Record<string, unknown>) => t.run(ctx => ctx.db.patch(id, fields as any));
  const row = async () => (await t.run(ctx => ctx.db.get(id)))! as any;
  const tail = async () => (await t.query(internal.idleSummary.getMessagesForSummary, { conversation_id: id }))!;
  const settle = async (read: Reading, args: { status_ts?: number; revision?: string } = { status_ts: at }) =>
    t.mutation(internal.idleSummary.setIdleSummary, { conversation_id: id, revision: (await tail()).revision, ...reading(read), ...args });
  const queued = () => t.run(ctx => ctx.db.query("pending_messages").collect());
  /** The queued continuation was delivered and its turn ended the way the last one did. */
  const delivered = () => patch({ has_pending_messages: false, updated_at: at });
  const jobs = async (name: string) => (await t.run(ctx => ctx.db.system.query("_scheduled_functions").collect())).filter((j: any) => j.name.includes(name)) as any[];
  const placed = async () => (await t.query(internal.idleSummary.silentCheck, { conversation_id: id })).waiting;
  const check = () => t.mutation(internal.idleSummary.classifySettle, { conversation_id: id, status_ts: at });
  /** A subagent of the session, producing until its status is set to something settled. */
  const worker = async () => {
    const child = await t.run(async ctx => {
      const { user_id } = (await ctx.db.get(id))!;
      const child = await ctx.db.insert("conversations", {
        user_id, agent_type: "claude_code", session_id: "worker", started_at: at, updated_at: now, message_count: 2,
        is_private: true, status: "active", is_subagent: true, parent_conversation_id: id,
      } as any);
      await ctx.db.insert("managed_sessions", {
        session_id: "worker", user_id, pid: 2, started_at: at, last_heartbeat: now,
        conversation_id: child, agent_status: "working", agent_status_updated_at: now,
      } as any);
      return child;
    });
    return { ends: () => t.run(async ctx => {
      const session = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", q => q.eq("conversation_id", child)).first();
      await ctx.db.patch(session!._id, { agent_status: "done" });
      await ctx.db.patch(child, { status: "completed", updated_at: at });
    }) };
  };
  return { t, id, at, now, patch, row, tail, settle, queued, delivered, jobs, placed, check, worker };
}

for (const status of ["idle", "dormant", "hibernated"] as const) {
  test(`a ${status} turn resumes once, only while its request is current and has no wake`, async () => {
    const w = await quiet(status);
    const { revision } = await w.tail();
    for (const status_ts of [undefined, w.at - 1]) await w.settle("stalled", { status_ts });
    expect(await w.queued()).toHaveLength(0);
    await w.patch({ transcript_revision: 1 });
    await w.settle("stalled", { status_ts: w.at, revision });
    expect(await w.queued()).toHaveLength(0);
    for (const held of [{ armed_trigger_kind: "once" }, { thread_state_status: "blocked" }]) {
      await w.patch(held);
      await w.settle("stalled");
      expect(await w.queued()).toHaveLength(0);
      await w.patch(Object.fromEntries(Object.keys(held).map(k => [k, undefined])));
    }
    await w.settle("stalled");
    await w.settle("stalled");
    expect(await w.queued()).toHaveLength(1);
  }, 30_000);
}

describe("a stalled session is never left silent", () => {
  test("a done pin over unfinished work is continued, and once that is spent the person is told", async () => {
    const w = await quiet("done", { thread_state: "Fixed", thread_state_status: "done" });
    await w.patch({ thread_state_at: w.at });
    expect(await w.placed()).toBe(false);
    await w.settle("stalled");
    expect(await w.queued()).toHaveLength(1);
    expect(await w.jobs("checkNeedsInput")).toHaveLength(0);
    await w.delivered();
    await w.settle("stalled");
    expect(await w.queued()).toHaveLength(1);
    expect((await w.row()).settle_verdict).toBe("needs_input");
    expect(await w.placed()).toBe(true);
    expect(await w.jobs("checkNeedsInput")).toHaveLength(1);
  }, 30_000);

  test("a done claim stands over a machine wait", async () => {
    const w = await quiet("done");
    await w.settle("machine_wait");
    expect(await w.queued()).toHaveLength(0);
    expect(await w.placed()).toBe(false);
  }, 30_000);

  test("a closed session a machine woke comes back instead of stalling out of sight", async () => {
    const closed = Date.now() - 4 * HOUR;
    const w = await quiet("idle", { inbox_closed_at: closed, inbox_stashed_at: closed, inbox_stash_hidden: true });
    await w.settle("stalled");
    expect(await w.queued()).toHaveLength(0);
    expect((await w.row()).inbox_stashed_at).toBeUndefined();
    expect(await w.placed()).toBe(true);
  }, 30_000);

  test("a wake the system sees holds the continuation back", async () => {
    const w = await quiet("idle", { parked_wake_kind: "blocker" });
    await w.settle("stalled");
    expect(await w.queued()).toHaveLength(0);
  }, 30_000);

  test("a worker still producing keeps the stall out of Needs You until it ends", async () => {
    for (const status of ["idle", "done"]) {
      const w = await quiet(status);
      const worker = await w.worker();
      await w.settle("stalled");
      expect(await w.queued()).toHaveLength(0);
      expect(await w.placed()).toBe(false);
      await worker.ends();
      expect(await w.placed()).toBe(true);
    }
  }, 30_000);

  test("an open question of its own holds the continuation back; a priority card does not", async () => {
    for (const [card, sent] of [[undefined, 0], [{}, 1]] as const) {
      const w = await quiet("idle");
      await w.t.run(async ctx => {
        const { user_id } = (await ctx.db.get(w.id))!;
        await ctx.db.insert("session_decisions", { conversation_id: w.id, user_id, status: "pending", question: "Which?", options: [], blocking: true, created_at: w.at, ...(card ? { priority_card: card } : {}) } as any);
      });
      await w.settle("stalled");
      expect(await w.queued()).toHaveLength(sent);
    }
  }, 30_000);
});

describe("the check of a parked session", () => {
  // The turn was read when it parked; what these cover is the wake being lost later.
  const read = { settle_verdict: "machine_wait", settle_verdict_at: Date.now() };

  test("runs when the claim expires, which counts from the last activity, not the status", async () => {
    const w = await quiet("dormant", read, DORMANT_CLAIM_TTL_MS + 1000);
    const updated_at = w.at + 5000;
    await w.patch({ updated_at });
    expect(await w.check()).toEqual({ scheduled: false, reason: "declared" });
    const [again] = await w.jobs("classifySettle");
    expect(Math.abs(again.scheduledTime - (updated_at + DORMANT_CLAIM_TTL_MS + 1000))).toBeLessThan(2000);
    expect(again.args[0].status_ts).toBe(w.at);
    await w.patch({ updated_at: w.at - 1000 });
    expect(await w.check()).toEqual({ scheduled: true });
  }, 30_000);

  test("comes back while a wake holds the park, and stops at a new status", async () => {
    const w = await quiet("dormant", { ...read, armed_trigger_kind: "once" });
    expect(await w.check()).toEqual({ scheduled: false, reason: "declared" });
    const [again] = await w.jobs("classifySettle");
    expect(again.scheduledTime).toBeGreaterThanOrEqual(w.now + DORMANT_CLAIM_TTL_MS);
    expect(await w.t.mutation(internal.idleSummary.classifySettle, { conversation_id: w.id, status_ts: w.at - 1 })).toEqual({ scheduled: false, reason: "superseded" });
    expect(await w.jobs("classifySettle")).toHaveLength(1);
  }, 30_000);

  test("comes back while a worker is producing, and reads the session once the worker is gone", async () => {
    for (const [status, reason] of [["dormant", "declared"], ["waiting", "declared"], ["hibernated", "status_hibernated"]]) {
      const w = await quiet(status, read);
      const worker = await w.worker();
      expect(await w.check()).toEqual({ scheduled: false, reason });
      const [again] = await w.jobs("classifySettle");
      expect(again.args[0].status_ts).toBe(w.at);
      await worker.ends();
      expect(await w.check()).toEqual({ scheduled: true });
      await w.settle("stalled");
      expect(await w.queued()).toHaveLength(1);
    }
  }, 30_000);

  test("keeps the question a hibernated session already asked", async () => {
    const w = await quiet("hibernated", { settle_verdict: "needs_input", settle_verdict_at: Date.now() });
    expect(await w.check()).toEqual({ scheduled: false, reason: "current" });
    expect(await w.jobs("classifySettle")).toHaveLength(0);
  }, 30_000);
});

async function pressStop(w: Awaited<ReturnType<typeof quiet>>) {
  const owner = (await w.row()).user_id;
  await w.t.withIdentity({ subject: owner + "|login" }).mutation(api.conversations.sendEscapeToSession, {
    conversation_id: w.id, request_id: "stop-1", pressed_at: Date.now(),
  });
}

test("Stop prevents recovery even when the interruption arrives after the classifier started", async () => {
  const w = await quiet("idle");
  const { revision } = await w.tail();
  await pressStop(w);
  await w.settle("stalled", { status_ts: w.at, revision });
  expect(await w.queued()).toHaveLength(0);
  await w.patch({ last_person_turn_at: Date.now() });
  await w.settle("stalled");
  expect(await w.queued()).toHaveLength(0);
});

test("a machine wait is never continued: it may be a colleague's answer still to come", async () => {
  for (const status of ["idle", "dormant", "hibernated"]) {
    const w = await quiet(status);
    await w.settle("machine_wait");
    expect(await w.queued(), status).toHaveLength(0);
  }
});

test("Stop withdraws an undelivered continuation", async () => {
  const w = await quiet("idle");
  await w.settle("stalled");
  expect(await w.queued()).toHaveLength(1);
  await pressStop(w);
  expect((await w.queued())[0]?.status).toBe("cancelled");
});

for (const delivery_status of ["claimed", "delivery-started", "ambiguous"] as const) {
  test(`Stop still sends Escape when recovery delivery is ${delivery_status}`, async () => {
    const w = await quiet("idle");
    await w.settle("stalled");
    const [message] = await w.queued();
    await w.t.run(ctx => ctx.db.patch(message!._id, { delivery_protocol_version: 1, delivery_status }));
    await pressStop(w);
    expect((await w.row()).quiet_turn_stopped_at).toBeGreaterThan(0);
    expect((await w.queued())[0]?.delivery_status).toBe(delivery_status);
    const commands = await w.t.run(ctx => ctx.db.query("daemon_commands").collect());
    expect(commands.filter(c => c.command === "escape")).toHaveLength(1);
  });
}

for (const result of ["stalled", "needs_input", "timeout"] as const) {
  test(`the idle push waits for recovery and handles ${result}`, async () => {
    const w = await quiet("idle");
    await w.t.run(async ctx => {
      const conv = (await ctx.db.get(w.id))!;
      await ctx.db.patch(conv.user_id, { notification_preferences: { session_idle: true, session_idle_digest: false } } as any);
      await scheduleNeedsInputCheck(ctx, w.id, "idle", w.at);
    });
    const [check] = await w.jobs("classifySettle");
    await w.t.mutation(internal.idleSummary.classifySettle, check.args[0]);
    const [model] = await w.jobs("generateIdleSummary");
    const pending = async () => (await w.jobs("checkNeedsInput")).filter(job => job.state.kind === "pending");
    const [fallback] = await pending();
    expect(fallback.scheduledTime).toBeGreaterThan(check.scheduledTime);
    expect(model.args[0].idle_push_id).toBe(fallback._id);
    if (result !== "timeout") {
      await w.t.mutation(internal.idleSummary.setIdleSummary, {
        ...model.args[0], revision: (await w.tail()).revision, ...reading(result),
      });
    }
    const pushes = await pending();
    expect(await w.queued()).toHaveLength(result === "stalled" ? 1 : 0);
    if (result === "stalled") {
      expect(pushes).toHaveLength(0);
      return;
    }
    expect(pushes).toHaveLength(1);
    expect(pushes[0]._id === fallback._id).toBe(result === "timeout");
    expect((await w.t.mutation(internal.notifications.checkNeedsInput, pushes[0].args[0])).notified).toBe(true);
    if (result === "timeout") {
      // Retire the manually fired fallback before the late answer arrives.
      await w.t.run(ctx => ctx.scheduler.cancel(fallback._id));
      await w.t.mutation(internal.idleSummary.setIdleSummary, {
        ...model.args[0], revision: (await w.tail()).revision, ...reading("stalled"),
      });
      expect(await w.queued()).toHaveLength(0);
    }
  }, 30_000);
}

test("without recovery the idle push keeps its original grace period", async () => {
  const w = await quiet("idle");
  await w.t.run(async ctx => {
    await ctx.db.delete((await ctx.db.query("system_config").unique())!._id);
    await scheduleNeedsInputCheck(ctx, w.id, "idle", w.at);
  });
  const [check] = await w.jobs("classifySettle");
  const [push] = await w.jobs("checkNeedsInput");
  expect(push.scheduledTime).toBeLessThanOrEqual(check.scheduledTime);
});

async function transcript(w: Awaited<ReturnType<typeof quiet>>, content: string, timestamp: number) {
  await w.t.run(async ctx => {
    await writeMessageBatch(ctx, (await ctx.db.get(w.id))!, {
      conversation_id: w.id, echo_ids: true, messages: [
        { role: "user", content, timestamp },
        { role: "assistant", content: "Starting the fix now.", timestamp: timestamp + 1 },
      ],
    });
  });
}

test("a new queued request retires the older continuation before delivery and Stop", async () => {
  const w = await quiet("idle");
  await w.settle("stalled");
  const [older] = await w.queued();
  const newer = await w.t.run(async ctx => {
    const conv = (await ctx.db.get(w.id))!;
    return enqueuePendingMessage(ctx, conv, conv.user_id, { content: "Fix the second test", human: true });
  });
  expect((await w.t.run(ctx => ctx.db.get(older!._id)))?.status).toBe("cancelled");
  await w.t.run(ctx => ctx.db.patch(newer, { status: "delivered" }));
  await w.patch({ last_person_turn_at: w.now, has_pending_messages: false });
  await pressStop(w);
  expect((await w.queued()).some(m => m.status === "pending")).toBe(false);
});

test("Stop finds a continuation still pending under an older turn key", async () => {
  const w = await quiet("idle");
  await w.settle("stalled");
  await w.patch({ last_person_turn_at: w.now });
  await pressStop(w);
  expect((await w.queued())[0]?.status).toBe("cancelled");
});

test("only a fresh terminal request releases Stop during transcript sync", async () => {
  const w = await quiet("idle");
  await pressStop(w);
  const stopped = (await w.row()).quiet_turn_stopped_at;
  await transcript(w, "Fix the original test", stopped - 1000);
  await transcript(w, "[Request interrupted by user]", stopped + 10);
  expect((await w.row()).quiet_turn_stopped_at).toBe(stopped);
  await transcript(w, "Fix the second test", stopped + 20);
  expect((await w.row()).quiet_turn_stopped_at).toBeUndefined();
  expect((await w.row()).last_person_turn_at).toBe(stopped + 20);
  await w.patch({ updated_at: w.at });
  await w.settle("stalled");
  expect(await w.queued()).toHaveLength(1);
}, 30_000);

for (const fresh of [true, false]) {
  test(`Stop and send ${fresh ? "releases an earlier" : "preserves a later"} Stop through queue release and echo`, async () => {
    const w = await quiet("idle");
    await pressStop(w);
    const { user_id, quiet_turn_stopped_at: stopped } = await w.row();
    const content = "Fix the second test";
    const pressed = stopped + (fresh ? 10 : -10);
    const result = await w.t.run(ctx => stopAndSendForUser(ctx, user_id, w.id, content, "replace", pressed, "replace-1"));
    expect(result.interrupted).toBe(false);
    const [sent] = await w.queued();
    expect(sent?.status).toBe("pending");
    await w.t.run(async ctx => {
      await writeMessageBatch(ctx, (await ctx.db.get(w.id))!, {
        conversation_id: w.id, echo_ids: true,
        messages: [{ role: "user", content, timestamp: stopped + 20, delivery_ids: [sent!._id] }],
      });
    });
    const row = await w.row();
    expect(row.last_person_turn_at).toBe(stopped + 20);
    expect(row.quiet_turn_stopped_at).toBe(fresh ? undefined : stopped);
  }, 30_000);
}

test("a late echo of a send before Stop does not release it", async () => {
  const w = await quiet("idle");
  const content = "Check the second test";
  const sent = await w.t.run(async ctx => {
    const conv = (await ctx.db.get(w.id))!;
    return enqueuePendingMessage(ctx, conv, conv.user_id, { content, human: true });
  });
  await pressStop(w);
  const stopped = (await w.row()).quiet_turn_stopped_at;
  await w.t.run(async ctx => {
    await writeMessageBatch(ctx, (await ctx.db.get(w.id))!, {
      conversation_id: w.id, echo_ids: true,
      messages: [{ role: "user", content, timestamp: stopped + 10, delivery_ids: [sent] }],
    });
  });
  expect((await w.row()).quiet_turn_stopped_at).toBe(stopped);
});

test("a terminal request supersedes an undelivered continuation", async () => {
  const w = await quiet("idle");
  await w.settle("stalled");
  await transcript(w, "Fix the second test", w.now);
  expect((await w.queued())[0]?.status).toBe("cancelled");
});

test("only a new human send releases Stop, and replaying the old click is harmless", async () => {
  const w = await quiet("idle");
  await pressStop(w);
  for (const human of [false, true]) {
    await w.t.run(async ctx => {
      const conv = (await ctx.db.get(w.id))!;
      await enqueuePendingMessage(ctx, conv, conv.user_id, { content: "Continue", human });
    });
    await pressStop(w);
    expect(!!(await w.row()).quiet_turn_stopped_at).toBe(!human);
  }
});

test("recovery checks the switch and the owning machine when the answer arrives", async () => {
  for (const hold of ["missing", "disabled", "invalid", "excluded", "offline", "reserved", "unknown"]) {
    const w = await quiet("idle");
    const revision = (await w.tail()).revision;
    await w.t.run(async ctx => {
      const setting = (await ctx.db.query("system_config").unique())!;
      const device = (await ctx.db.query("devices").unique())!;
      switch (hold) {
        case "missing": return ctx.db.delete(setting._id);
        case "disabled": return ctx.db.patch(setting._id, { value: '{"enabled":false,"excludedDeviceIds":[]}' });
        case "invalid": return ctx.db.patch(setting._id, { value: "bad json" });
        case "excluded": return ctx.db.patch(setting._id, { value: '{"enabled":true,"userIds":"all","excludedDeviceIds":["test-host"]}' });
        case "offline": return ctx.db.patch(device._id, { last_seen: w.at });
        case "reserved": return ctx.db.patch(device._id, { reserved_for: "release" });
        case "unknown": return ctx.db.delete(device._id);
      }
    });
    for (const answer of ["machine_wait", "stalled"] as const) {
      await w.settle(answer, { revision, status_ts: w.at });
      expect(await w.queued(), hold).toHaveLength(0);
    }
    expect((await w.row()).settle_verdict, hold).toBe("needs_input");
  }
}, 30_000);

for (const stamped of [true, false]) {
  test(`the continue says it is codecast's own, and ${stamped ? "its echo" : "an echo that lost its stamp"} never buys another`, async () => {
    const w = await quiet("idle");
    await w.settle("stalled");
    const [sent] = await w.queued();
    expect(sent).toMatchObject({ content: quietTurnMessage, origin: "scheduler", recovery: true });
    expect(sent!.human).toBeUndefined();
    const echoed = w.now + 1000;
    await w.t.run(async ctx => {
      await ctx.db.patch(sent!._id, { status: "injected" });
      await writeMessageBatch(ctx, (await ctx.db.get(w.id))!, {
        conversation_id: w.id, echo_ids: true, messages: [
          { role: "user", content: quietTurnMessage, timestamp: echoed, ...(stamped ? { delivery_ids: [sent!._id] } : {}) },
          { role: "assistant", content: "Now running the second fix:", timestamp: echoed + 1 },
        ],
      });
    });
    expect((await w.row()).last_person_turn_at).toBe(w.at);
    expect((await w.row()).last_turn_origin).toBe("machine");
    await w.t.run(async ctx => ctx.db.patch((await ctx.db.query("managed_sessions").first())!._id, { agent_status: "idle", agent_status_updated_at: echoed + 1 }));
    await w.delivered();
    await w.settle("stalled", { status_ts: echoed + 1 });
    expect(await w.queued()).toHaveLength(1);
    expect((await w.row()).settle_verdict).toBe("needs_input");
  });
}

test("an interrupt pressed at the terminal is not overridden by a continue", async () => {
  for (const text of ["[Request interrupted by user]", "[Request interrupted by user for tool use]"]) {
    const w = await quiet("idle");
    await w.t.run(async ctx => writeMessageBatch(ctx, (await ctx.db.get(w.id))!, {
      conversation_id: w.id, echo_ids: true, messages: [{ role: "user", content: text, timestamp: w.at + 10 }],
    }));
    await w.patch({ updated_at: w.at });
    await w.settle("stalled");
    expect(await w.queued(), text).toHaveLength(0);
  }
});

test("moving a queue row does not allow a second continuation", async () => {
  const w = await quiet("idle");
  await w.settle("stalled");
  const [first] = await w.queued();
  await w.t.run(ctx => ctx.db.delete(first._id));
  await w.delivered();
  await w.settle("stalled");
  expect(await w.queued()).toHaveLength(0);
  await w.patch({ last_person_turn_at: w.at + 10 });
  await w.settle("stalled");
  expect(await w.queued()).toHaveLength(1);
});

test("a silent correction never spends the continuation for a live turn", async () => {
  const w = await quiet("idle");
  await w.t.mutation(internal.idleSummary.setIdleSummary, {
    conversation_id: w.id, revision: (await w.tail()).revision, status_ts: w.at,
    ...reading("stalled"), silent: true,
  });
  expect(await w.queued()).toHaveLength(0);
  expect((await w.row()).settle_verdict).toBe("needs_input");
  await w.settle("stalled");
  expect(await w.queued()).toHaveLength(1);
});

test("off prevents new park checks and stops existing ones without touching the session", async () => {
  const w = await quiet("hibernated");
  const schedule = () => w.t.run(ctx => scheduleParkCheck(ctx, w.id, "hibernated", w.at));
  const before = await w.row();
  await schedule();
  expect(await w.jobs("classifySettle")).toHaveLength(1);
  await w.t.run(async ctx => ctx.db.delete((await ctx.db.query("system_config").unique())!._id));
  await schedule();
  expect(await w.check()).toEqual({ scheduled: false, reason: "status_hibernated" });
  expect(await w.t.query(internal.idleSummary.getMessagesForSummary, { conversation_id: w.id, status_ts: w.at })).toBeNull();
  await w.settle("done");
  expect(await w.row()).toEqual(before);
  expect(await w.jobs("")).toHaveLength(1);
}, 30_000);

test("only a valid user list or explicit all enables the rollout", async () => {
  const w = await quiet("hibernated");
  const user = (await w.row()).user_id;
  const other = await w.t.run(ctx => ctx.db.insert("users", { name: "Other" } as any));
  for (const userIds of [undefined, [], [other], [user, "invalid"], [user, 42], "*", "all"]) {
    await w.t.run(async ctx => ctx.db.patch((await ctx.db.query("system_config").unique())!._id, {
      value: JSON.stringify({ enabled: true, userIds, excludedDeviceIds: [] }),
    }));
    expect((await w.check()).scheduled).toBe(userIds === "all");
    await w.settle("stalled");
    expect(await w.queued()).toHaveLength(userIds === "all" ? 1 : 0);
  }
});
