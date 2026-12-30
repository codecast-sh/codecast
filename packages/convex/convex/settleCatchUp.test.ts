import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { shapeSettleTail } from "./idleSummary";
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
      judged: await add("judged", "hibernated", first, { settle_verdict: "needs_input", settle_verdict_at: now }),
      fresh: await add("fresh", "hibernated", 60_000),
      between: await add("between", "hibernated", 2 * HOUR),
      killed: await add("killed", "stopped", first, { inbox_killed_at: now }),
    };
  });
  expect(await t.mutation(internal.settleCatchUp.run, { now })).toEqual({ scheduled: 3 });
  const jobs = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((j) => /generateIdleSummary/.test(j.name)).map((j) => j.args[0] as any);
  expect(new Set(jobs.map((a) => a.conversation_id))).toEqual(new Set([ids.asleep, ids.stopped, ids.silent]));
  // Only the one that just went quiet may ring.
  expect(jobs.find((a) => a.conversation_id === ids.silent).silent).toBe(true);
  expect(jobs.find((a) => a.conversation_id === ids.asleep).silent).toBeUndefined();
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
