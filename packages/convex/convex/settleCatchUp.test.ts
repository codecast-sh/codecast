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
      between: await add("between", "hibernated", 2 * HOUR),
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

test("an ask is carried over until the person writes or the agent pins done, and never from the old wording", () => {
  const row = { settle_verdict: "needs_input", settle_verdict_at: 9, settle_verdict_wording: SETTLE_WORDING, settle_ask: { need: "decision" as const, text: "Approve the wording" }, last_turn_origin: "machine" as const };
  const ask = (patch: Record<string, unknown> = {}) => unansweredAsk({ ...row, ...patch } as any);
  expect(ask()).toBe("Approve the wording");
  expect(ask({ settle_verdict_wording: 1 })).toBe("Approve the wording");
  expect(ask({ settle_verdict_wording: undefined })).toBeNull();
  expect(ask({ last_person_turn_at: 10 })).toBeNull();
  expect(ask({ thread_state_status: "done", thread_state_at: 11 })).toBeNull();
  expect(ask({ thread_state_status: "done", thread_state_at: 4 })).toBe("Approve the wording");
  expect(ask({ thread_state_status: "dormant", thread_state_at: 11 })).toBe("Approve the wording");
});
