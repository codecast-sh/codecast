// The model-outage backfill: sessions created during an outage with no title
// pass behind them get a title scheduled, and ones whose settle verdict is
// older than their last activity get the settle check again. Dry by default;
// a titled, judged session is left alone.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Riley" } as any);
    const conv = (sid: string, extra: Record<string, unknown> = {}) =>
      ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: sid, started_at: 1, updated_at: 100, message_count: 6, status: "active", ...extra } as any);
    return {
      untitled: await conv("untitled"),
      titled: await conv("titled", { title: "Fix login", subtitle: "Fixing it", settle_verdict: "done", settle_verdict_at: 200 }),
      custom: await conv("custom", { title: "Mine", title_is_custom: true, settle_verdict_at: 200 }),
    };
  });
  const jobs = async () => (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((j: any) => /generateTitle|classifySettle/.test(j.name)).map((j: any) => `${j.name}:${j.args[0].conversation_id}`);
  return { t, ids, jobs };
}

describe("modelOutageBackfill", () => {
  test("a dry run counts and schedules nothing", async () => {
    const w = await world();
    expect(await w.t.mutation(internal.modelOutageBackfill.run, { since: 0 })).toEqual({ scanned: 3, titles: 1, settles: 1, done: true });
    expect(await w.jobs()).toEqual([]);
  });

  test("a real run asks again only for what the outage missed", async () => {
    const w = await world();
    await w.t.mutation(internal.modelOutageBackfill.run, { since: 0, dry_run: false });
    expect((await w.jobs()).sort()).toEqual([`idleSummary:classifySettle:${w.ids.untitled}`, `titleGeneration:generateTitle:${w.ids.untitled}`].sort());
  });
});
