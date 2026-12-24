// The model-outage backfill: sessions created during an outage with no title
// pass behind them get a title scheduled, and ones whose settle verdict is
// older than their last activity get the settle check again, sessions from
// before the outage that were active in it included. Dry by default;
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

/** Runs the real sweep to its end by hand, each pass with the arguments the last one scheduled. */
async function walk(w: Awaited<ReturnType<typeof world>>, since: number, afterPass?: (args: any) => Promise<void>) {
  let args: any = { since, dry_run: false };
  for (let passes = 0; args; passes++) {
    expect(passes).toBeLessThan(20);
    await w.t.mutation(internal.modelOutageBackfill.run, args);
    args = await w.t.run(async (ctx) => {
      const next = (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => /modelOutageBackfill/.test(j.name))[passes];
      return (next?.args[0] as any) ?? null;
    });
    if (args) await afterPass?.(args);
  }
}

describe("modelOutageBackfill", () => {
  test("a dry run counts and schedules nothing", async () => {
    const w = await world();
    expect(await w.t.mutation(internal.modelOutageBackfill.run, { since: 0 })).toEqual({ scanned: 3, titles: 1, settles: 1, next: { active: true } });
    expect(await w.jobs()).toEqual([]);
  });

  test("a real run asks again only for what the outage missed", async () => {
    const w = await world();
    await w.t.mutation(internal.modelOutageBackfill.run, { since: 0, dry_run: false });
    expect((await w.jobs()).sort()).toEqual([`idleSummary:classifySettle:${w.ids.untitled}`, `titleGeneration:generateTitle:${w.ids.untitled}`].sort());
  });

  test("an older session that settled during the outage is judged again, once", async () => {
    const w = await world();
    const since = Date.now() + 60_000; // every session here was created before the outage
    const older = await w.t.run(async (ctx) => {
      // Users with nothing in the window sit between the two that have some.
      for (let i = 0; i < 120; i++) await ctx.db.insert("users", { name: `Quiet ${i}` } as any);
      const user = await ctx.db.insert("users", { name: "Sam" } as any);
      const conv = (sid: string, extra: Record<string, unknown> = {}) =>
        ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: sid, started_at: 1, updated_at: since + 5, message_count: 6, status: "active", title: sid, subtitle: "s", ...extra } as any);
      await ctx.db.patch(w.ids.titled, { updated_at: since + 5 });
      await conv("quiet", { updated_at: since - 5 });
      await conv("judged", { settle_verdict: "done", settle_verdict_at: since + 6 });
      await conv("nested", { is_subagent: true });
      return { stale: await conv("stale", { settle_verdict: "done", settle_verdict_at: since - 100 }) };
    });
    await walk(w, since);
    expect((await w.jobs()).sort()).toEqual([`idleSummary:classifySettle:${w.ids.titled}`, `idleSummary:classifySettle:${older.stale}`].sort());
  });

  test("a dry run followed by its next step reaches older sessions behind quiet users, and schedules nothing", async () => {
    const w = await world();
    const since = Date.now() + 60_000;
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 120; i++) await ctx.db.insert("users", { name: `Quiet ${i}` } as any);
      const user = await ctx.db.insert("users", { name: "Sam" } as any);
      await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: "stale", started_at: 1, updated_at: since + 5, message_count: 6, status: "active", title: "t", subtitle: "s" } as any);
    });
    let settles = 0;
    let next: any = {};
    for (let steps = 0; next; steps++) {
      expect(steps).toBeLessThan(20);
      const out: any = await w.t.mutation(internal.modelOutageBackfill.run, { since, ...next });
      settles += out.settles;
      next = out.next;
    }
    expect(settles).toBe(1);
    expect(await w.jobs()).toEqual([]);
  });

  test("a session created in the window is asked about once, not again by the older sessions' walk", async () => {
    const w = await world();
    const since = Date.now() - 60_000;
    await w.t.run((ctx) => ctx.db.patch(w.ids.untitled, { updated_at: Date.now() }));
    await walk(w, since);
    expect((await w.jobs()).filter((j) => j.endsWith(w.ids.untitled)).sort()).toEqual([`idleSummary:classifySettle:${w.ids.untitled}`, `titleGeneration:generateTitle:${w.ids.untitled}`].sort());
  });

  test("a user who becomes active while another's pages are read does not take their cursor", async () => {
    const w = await world();
    const since = Date.now() + 60_000;
    const row = (user: any, sid: string) => ({ user_id: user, agent_type: "claude_code", session_id: sid, started_at: 1, updated_at: since + 5, message_count: 6, status: "active", title: sid, subtitle: "s" }) as any;
    const quiet = await w.t.run(async (ctx) => {
      const quiet = await ctx.db.insert("users", { name: "Quiet" } as any);
      const busy = await ctx.db.insert("users", { name: "Busy" } as any);
      for (let i = 0; i < 250; i++) await ctx.db.insert("conversations", row(busy, `busy-${i}`));
      return quiet;
    });
    let woke = false;
    await walk(w, since, async (args) => {
      if (woke || !args.cursor) return;
      woke = true;
      await w.t.run((ctx) => ctx.db.insert("conversations", row(quiet, "late")));
    });
    expect(woke).toBe(true);
    expect(new Set((await w.jobs()).filter((j) => /classifySettle/.test(j))).size).toBe(250);
  });
});
