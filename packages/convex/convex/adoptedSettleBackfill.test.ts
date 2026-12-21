// The adopted-worker settle backfill (ct-113549): an adopted worker that
// settled with no pin and no verdict, and holds nothing, gets the settle check
// scheduled; one that pinned, holds a trigger, already has a current verdict or
// was never adopted is left alone. Dry by default, and a second run after the
// verdict lands schedules nothing.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const fn = internal as any;
const NOW = Date.now();

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Riley" } as any);
    const lead = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: "s-lead", started_at: 1, updated_at: 1, message_count: 4, status: "active", inbox_dismissed_at: 5, inbox_closed_at: 5 } as any);
    const worker = (sid: string, extra: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", session_id: sid, started_at: 1, updated_at: NOW - 3_600_000, message_count: 6, status: "active",
      is_subagent: true, parent_conversation_id: lead, last_message_role: "assistant", inbox_adopted_at: 5, ...extra,
    } as any);
    return {
      stranded: await worker("ca19ce3d-stranded"),
      blocked: await worker("ca19ce3d-blocked", { thread_state_status: "blocked", thread_state_at: NOW - 3_600_000, last_turn_at: NOW - 7_200_000 }),
      trigger: await worker("ca19ce3d-trigger", { armed_trigger_kind: "once" }),
      judged: await worker("ca19ce3d-judged", { settle_verdict: "done", settle_verdict_at: NOW }),
      nested: await worker("ca19ce3d-nested", { inbox_adopted_at: undefined }),
    };
  });
  const run = (args: Record<string, unknown> = {}) => t.mutation(fn.adoptedSettleBackfill.run, args);
  return { t, ids, run };
}

describe("adoptedSettleBackfill", () => {
  test("only the stranded worker is picked; a dry run schedules nothing", async () => {
    const w = await world();
    const dry = await w.run();
    expect(dry).toMatchObject({ dryRun: true, adopted: 4, scheduled: 1, ids: [String(w.ids.stranded)], done: true });
    const jobs = await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(jobs.filter((j: any) => j.name.includes("generateIdleSummary"))).toEqual([]);
  });

  test("a real run schedules the settle check; once its verdict is current a second run schedules nothing", async () => {
    const w = await world();
    expect(await w.run({ dryRun: false })).toMatchObject({ scheduled: 1, ids: [String(w.ids.stranded)] });
    const jobs = await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const settle = jobs.filter((j: any) => j.name.includes("generateIdleSummary"));
    expect(settle.map((j: any) => String(j.args[0].conversation_id))).toEqual([String(w.ids.stranded)]);
    await w.t.run((ctx) => ctx.db.patch(w.ids.stranded, { settle_verdict: "done", settle_verdict_at: Date.now() } as any));
    expect(await w.run({ dryRun: false })).toMatchObject({ scheduled: 0 });
  });
});
