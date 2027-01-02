import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { SETTLE_WORDING, shapeSettleTail, unansweredAsk } from "./idleSummary";
import { CATCH_UP_AGES } from "./settleCatchUp";

const HOUR = 3_600_000;

test("a session waiting with no verdict is judged however its process ended, and a judged or working one is not", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
    const add = async (name: string, status: string | null, quiet: number, extra: Record<string, unknown> = {}) => {
      const at = now - quiet;
      const id = await ctx.db.insert("conversations", { user_id, agent_type: "codex", session_id: name, started_at: at, updated_at: at, message_count: 3, is_private: true, status: "active", ...extra } as any);
      if (status) await ctx.db.insert("managed_sessions", { session_id: name, user_id, pid: 1, started_at: at, last_heartbeat: at, conversation_id: id, agent_status: status, agent_status_updated_at: at } as any);
      return id;
    };
    const first = CATCH_UP_AGES[0] + 60_000;
    return {
      asleep: await add("asleep", "hibernated", first),
      stopped: await add("stopped", "stopped", first),
      silent: await add("silent", null, 24 * HOUR + 60_000),
      judged: await add("judged", "hibernated", first, { settle_verdict: "needs_input", settle_verdict_at: now, settle_verdict_wording: SETTLE_WORDING }),
      older: await add("older", "hibernated", 24 * HOUR + 60_000, { settle_verdict: "needs_input", settle_verdict_at: now, settle_verdict_wording: 1 }),
      fresh: await add("fresh", "hibernated", 60_000),
      between: await add("between", "hibernated", 3 * HOUR),
      killed: await add("killed", "stopped", first, { inbox_killed_at: now }),
    };
  });
  expect(await t.mutation(internal.settleCatchUp.run, { now })).toEqual({ scheduled: 4 });
  const jobs = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((j) => /generateIdleSummary/.test(j.name)).map((j) => j.args[0] as any);
  expect(new Set(jobs.map((a) => a.conversation_id))).toEqual(new Set([ids.asleep, ids.stopped, ids.silent, ids.older]));
  // Only the one that just went quiet may ring.
  expect(jobs.find((a) => a.conversation_id === ids.silent).silent).toBe(true);
  expect(jobs.find((a) => a.conversation_id === ids.asleep).silent).toBeUndefined();
});

test("a session at rest on an earlier wording's verdict is judged again, and one a person filed is not", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const at = now - 6 * HOUR - 60_000;
  const [done, parked] = await t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
    const add = (name: string, extra: Record<string, unknown>) => ctx.db.insert("conversations", { user_id, agent_type: "codex", session_id: name, started_at: at, updated_at: at, message_count: 3, is_private: true, status: "active", settle_verdict: "done", settle_verdict_at: at + 1, settle_verdict_wording: 1, thread_state: "Report handed in", thread_state_status: "done", thread_state_at: at, ...extra } as any);
    await add("judged by this wording", { settle_verdict_wording: SETTLE_WORDING });
    await add("filed by a person", { inbox_rest: "done", inbox_rest_at: at + 2 });
    await add("stashed", { inbox_stashed_at: at + 2 });
    await add("dismissed", { inbox_dismissed_at: at + 2 });
    return [await add("done", {}), await add("parked", { settle_verdict: "machine_wait", thread_state_status: "dormant", armed_trigger_kind: "standing" })];
  });
  await t.mutation(internal.settleCatchUp.run, { now });
  const jobs = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((j) => /generateIdleSummary/.test(j.name)).map((j) => j.args[0] as any);
  expect(new Set(jobs.map((a) => a.conversation_id))).toEqual(new Set([done, parked]));
  expect(jobs.every((a) => a.silent)).toBe(true);
});

test("a window longer than a page is read to its end, and a session that moved on since is left alone", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const at = now - CATCH_UP_AGES[0] - 60_000;
  const last = await t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
    const add = (n: number, extra: Record<string, unknown>) => ctx.db.insert("conversations", { user_id, agent_type: "codex", session_id: `s${n}`, started_at: at, updated_at: at + n, message_count: 3, is_private: true, status: "active", ...extra } as any);
    for (let n = 0; n < 60; n++) await add(n, { settle_verdict: "needs_input", settle_verdict_at: now, settle_verdict_wording: SETTLE_WORDING });
    const id = await add(60, {});
    await ctx.db.insert("messages", { conversation_id: id, role: "assistant", content: "Which date should I book?", timestamp: at } as any);
    return id;
  });
  const jobs = async (name: RegExp) => (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((j) => name.test(j.name)).map((j) => j.args[0] as any);
  expect(await t.mutation(internal.settleCatchUp.run, { now })).toEqual({ scheduled: 0 });
  for (let n = 0; n < 3; n++) await t.mutation(internal.settleCatchUp.page, (await jobs(/settleCatchUp/)).at(-1));
  const [job, ...rest] = await jobs(/generateIdleSummary/);
  expect(rest).toEqual([]);
  expect(job.conversation_id).toBe(last);
  const read = () => t.query(internal.idleSummary.getMessagesForSummary, { conversation_id: last, revision: job.revision });
  expect((await read())?.tail).toHaveLength(1);
  await t.run((ctx) => ctx.db.patch(last, { updated_at: now, message_count: 4 }));
  expect(await read()).toBeNull();
});

test("an ask a role still holds after two quiet hours is offered to its people, once per look", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const held = await t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
    const add = (name: string, quiet: number, extra: Record<string, unknown>) => ctx.db.insert("conversations", { user_id, agent_type: "codex", session_id: name, started_at: now - quiet, updated_at: now - quiet, message_count: 3, is_private: true, status: "active", settle_verdict: "needs_input", settle_verdict_at: now, settle_verdict_wording: SETTLE_WORDING, ...extra } as any);
    await add("nothing asked", 2 * HOUR + 60_000, { settle_verdict: "done" });
    await add("raised", 2 * HOUR + 60_000, { hand_wake_notified_key: "3:Which date?", wait_up_at: now, wait_up_count: 3 });
    await add("recent", CATCH_UP_AGES[0] + 60_000, { hand_wake_notified_key: "3:Which date?" });
    const pinned = { settle_verdict: undefined, thread_state: "Venue\nYou: which date", thread_state_status: "blocked", thread_state_at: now - 2 * HOUR };
    return [await add("held", 2 * HOUR + 60_000, { hand_wake_notified_key: "3:Which date?" }), await add("untold", 2 * HOUR + 50_000, pinned)];
  });
  await t.mutation(internal.settleCatchUp.run, { now });
  const jobs = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((j) => /raiseHeldAsk/.test(j.name)).map((j) => j.args[0]);
  expect(jobs).toEqual([{ conversation_id: held[0], episode: "3:Which date?", once: true }, { conversation_id: held[1], once: true }]);
});

test("the provider's stop notice is not read as the agent's last word", () => {
  const tail = shapeSettleTail([
    { role: "assistant", content: "OAuth token revoked · Please run /login" },
    { role: "assistant", content: "Which of the two dates should I book?" },
    { role: "user", content: "Book the venue" },
  ]);
  expect(tail.find((m) => m.isFinal)?.content).toBe("Which of the two dates should I book?");
  expect(tail.at(-1)?.role).toBe("note");
  expect(tail.some((m) => /run \/login/.test(m.content))).toBe(false);
});

test("an ask from before verdicts named their wording is judged again from what the agent wrote then", async () => {
  const t = convexTest(schema, allModules);
  const at = Date.now() - HOUR;
  const question = `${"The report covers every room. ".repeat(20)}Which of the two dates should I book?`;
  const row = { settle_verdict: "needs_input", settle_verdict_at: at + 1, settle_ask: { need: "decision", text: "Choose a date to book" }, last_turn_origin: "machine", last_turn_at: at + 10 };
  const read = async (extra: Record<string, unknown> = {}) => {
    const id = await t.run(async (ctx) => {
      const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
      const conversation_id = await ctx.db.insert("conversations", { user_id, agent_type: "codex", session_id: "s", started_at: at, updated_at: at + 100, message_count: 41, is_private: true, status: "active", ...row, ...extra } as any);
      const say = (role: string, content: string, timestamp: number) => ctx.db.insert("messages", { conversation_id, role, content, timestamp } as any);
      await say("assistant", question, at);
      for (let n = 0; n < 20; n++) {
        await say("user", `<session-message from="jx7aaaa">\nBox ${n} arrived.\n</session-message>`, at + 10 + 2 * n);
        await say("assistant", `Logged box ${n}.`, at + 11 + 2 * n);
      }
      return conversation_id;
    });
    return (await t.query(internal.idleSummary.getMessagesForSummary, { conversation_id: id }))!;
  };
  const old = await read();
  expect(old.context.openAsk).toBeNull();
  expect(old.tail[0]).toEqual({ role: "assistant", content: question, isFinal: false });
  expect(old.tail.filter((m) => m.isFinal).map((m) => m.content)).toEqual(["Logged box 19."]);
  const shows = (s: typeof old) => s.tail.some((m) => m.content === question);
  // So is an ask an older wording found.
  const outworded = await read({ settle_verdict_wording: 1 });
  expect([outworded.context.openAsk, shows(outworded)]).toEqual([null, true]);
  // A verdict of this wording hands on the ask itself; one the person has answered hands on nothing.
  const stamped = await read({ settle_verdict_wording: SETTLE_WORDING });
  expect([stamped.context.openAsk, shows(stamped)]).toEqual(["Choose a date to book", false]);
  const answered = await read({ last_person_turn_at: at + 5 });
  expect([answered.context.openAsk, shows(answered)]).toEqual([null, false]);
});

test("an ask is carried over until the person writes or the agent pins done, and never from an older wording", () => {
  const row = { settle_verdict: "needs_input", settle_verdict_at: 9, settle_verdict_wording: SETTLE_WORDING, settle_ask: { need: "decision" as const, text: "Approve the wording" }, last_turn_origin: "machine" as const };
  const ask = (patch: Record<string, unknown> = {}) => unansweredAsk({ ...row, ...patch } as any);
  expect(ask()).toBe("Approve the wording");
  expect(ask({ settle_verdict_wording: 1 })).toBeNull();
  expect(ask({ settle_verdict_wording: undefined })).toBeNull();
  expect(ask({ last_person_turn_at: 10 })).toBeNull();
  expect(ask({ thread_state_status: "done", thread_state_at: 11 })).toBeNull();
  expect(ask({ thread_state_status: "done", thread_state_at: 4 })).toBe("Approve the wording");
  expect(ask({ thread_state_status: "dormant", thread_state_at: 11 })).toBe("Approve the wording");
});

test("a wake stamped under an older rule is stamped again, so the ask it hid surfaces", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const at = now - 24 * HOUR - 60_000;
  const ids = await t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
    const add = async (name: string, status: string) => {
      const session = await ctx.db.insert("conversations", { user_id, agent_type: "claude_code", session_id: name, started_at: at, updated_at: at, message_count: 3, is_private: true, status: "active", persistent: true, parked_wake_kind: "priority", settle_verdict: "needs_input", settle_verdict_at: at + 1, settle_verdict_wording: SETTLE_WORDING } as any);
      const priority_id = await ctx.db.insert("priorities", { user_id, title: name, status, rank: 1, session_id: session, created_at: at, updated_at: at } as any);
      await ctx.db.patch(session, { priority_id } as any);
      await ctx.db.patch(session, { parked_wake_kind: "priority" } as any);
      return session;
    };
    return { quiet: await add("quiet", "quiet"), setAside: await add("set aside", "set_aside") };
  });
  await t.mutation(internal.settleCatchUp.run, { now });
  const kind = (id: any) => t.run(async (ctx) => ((await ctx.db.get(id)) as any).parked_wake_kind);
  expect(await kind(ids.quiet)).toBe("priority_rest");
  // The person put this one away themselves.
  expect(await kind(ids.setAside)).toBe("priority");
});

test("a card asked before cards counted as a wake is found at the next look, so its asker rests", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const at = now - 24 * HOUR - 60_000;
  const ids = await t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
    const add = (name: string) => ctx.db.insert("conversations", { user_id, agent_type: "claude_code", session_id: name, started_at: at, updated_at: at, message_count: 3, is_private: true, status: "active", thread_state_status: "dormant", thread_state: "Waiting on the card", thread_state_at: at, parked_wake_kind: "none" } as any);
    const asked = await add("asked");
    await ctx.db.insert("session_decisions", { conversation_id: asked, user_id, question: "Ship it?", options: [], status: "pending", blocking: true, created_at: at } as any);
    await ctx.db.patch(asked, { parked_wake_kind: "none" } as any);
    return { asked, bare: await add("bare") };
  });
  await t.mutation(internal.settleCatchUp.run, { now });
  const kind = (id: any) => t.run(async (ctx) => ((await ctx.db.get(id)) as any).parked_wake_kind);
  expect(await kind(ids.asked)).toBe("wait");
  expect(await kind(ids.bare)).toBe("none");
});
