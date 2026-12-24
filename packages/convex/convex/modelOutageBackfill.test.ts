// The model-outage backfill: sessions created during an outage with no title
// pass behind them get a title, inside a spend cap, and ones whose settle verdict is
// older than their last activity get the settle check again, sessions from
// before the outage that were active in it included. Dry by default;
// a titled, judged session is left alone.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import schema from "./schema";
import { internalAction, internalQuery } from "./functions";
import { allModules } from "./testModules.testkit";
import * as backfill from "./modelOutageBackfill";
import { TITLE_WORST_USD } from "./modelOutageBackfill";
import * as titleGeneration from "./titleGeneration";

setDefaultTimeout(60_000);

async function world(modules = allModules) {
  const t = convexTest(schema, modules);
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
    await w.t.mutation(internal.modelOutageBackfill.checks, args);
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
    expect(await w.t.mutation(internal.modelOutageBackfill.checks, { since: 0 })).toEqual({ scanned: 3, settles: 1, next: { active: true } });
    expect(await w.jobs()).toEqual([]);
  });

  test("a real run asks again only for what the outage missed", async () => {
    const w = await world();
    await w.t.mutation(internal.modelOutageBackfill.checks, { since: 0, dry_run: false });
    expect((await w.jobs()).sort()).toEqual([`idleSummary:classifySettle:${w.ids.untitled}`]);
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
      const out: any = await w.t.mutation(internal.modelOutageBackfill.checks, { since, ...next });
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
    expect((await w.jobs()).filter((j) => j.endsWith(w.ids.untitled)).sort()).toEqual([`idleSummary:classifySettle:${w.ids.untitled}`]);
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

describe("modelOutageBackfill titles", () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.ANTHROPIC_API_KEY;
  const realFallback = process.env.OPENROUTER_API_KEY;
  let calls = 0;
  let reply: () => Response;
  const answers = () => Response.json({ content: [{ type: "text", text: '{"title":"Fix the login","subtitle":"Fixing it","short_title":"Login"}' }], usage: { input_tokens: 1_000_000, output_tokens: 0 } });
  beforeEach(() => {
    calls = 0;
    reply = answers;
    process.env.ANTHROPIC_API_KEY = "test-key";
    delete process.env.OPENROUTER_API_KEY;
    globalThis.fetch = (async () => { calls++; return reply(); }) as any;
  });
  afterEach(() => {
    setSystemTime();
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = realKey;
    if (realFallback !== undefined) process.env.OPENROUTER_API_KEY = realFallback;
  });

  /** `n` untitled sessions a person typed into, beside world()'s one with no messages. */
  async function untitled(n: number, modules = allModules, conv: Record<string, unknown> = {}) {
    const w = await world(modules);
    const ids = await w.t.run(async (ctx) => {
      const user = await ctx.db.insert("users", { name: "Sam" } as any);
      const out: any[] = [];
      for (let i = 0; i < n; i++) {
        const id = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: `u${i}`, started_at: 1, updated_at: 100, message_count: 6, status: "active", ...conv } as any);
        await ctx.db.insert("messages", { conversation_id: id, role: "user", content: "Please fix the login page", timestamp: 1 } as any);
        out.push(id);
      }
      return out;
    });
    const titled = () => w.t.run(async (ctx) => (await Promise.all(ids.map((id) => ctx.db.get(id)))).filter((c: any) => c.subtitle).length);
    return { ...w, sessions: ids, titled };
  }

  test("a dry run counts the whole window and asks for nothing", async () => {
    const w = await untitled(250);
    expect(await w.t.action(internal.modelOutageBackfill.titles, { since: 0 })).toMatchObject({ due: 251, answered: 0, cost_usd: 0, ended: "done" });
    expect(calls).toBe(0);
  });

  test("a real run titles each session once, adds up the cost, and starts no settle check", async () => {
    const w = await untitled(10);
    const out = await w.t.action(internal.modelOutageBackfill.titles, { since: 0, dry_run: false });
    expect(out).toMatchObject({ due: 11, answered: 10, unanswered: 0, ended: "done" });
    expect(out.cost_usd).toBeCloseTo(1, 5); // ten calls of a million input tokens at $0.10
    expect([await w.titled(), calls]).toEqual([10, 10]);
    expect((await w.jobs()).filter((j) => /classifySettle/.test(j))).toEqual([]);
    expect(await w.t.action(internal.modelOutageBackfill.titles, { since: 0, dry_run: false })).toMatchObject({ answered: 0, cost_usd: 0 });
    expect(calls).toBe(10);
  });

  test("it stops before a group that could pass the cap", async () => {
    const w = await untitled(40);
    const out = await w.t.action(internal.modelOutageBackfill.titles, { since: 0, dry_run: false, cap_usd: 1 });
    expect(out.ended).toBe("cap");
    expect(calls).toBeLessThan(24);
    expect(await w.titled()).toBe(out.answered);
  });

  test("what earlier actions spent counts against the cap", async () => {
    const w = await untitled(3);
    const so_far = { scanned: 0, due: 0, answered: 0, unanswered: 0, cost_usd: 5 };
    expect((await w.t.action(internal.modelOutageBackfill.titles, { since: 0, dry_run: false, so_far })).ended).toBe("cap");
    expect(calls).toBe(0);
  });

  test("it gives up when the provider refuses again", async () => {
    const w = await untitled(60);
    reply = () => Response.json({ type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low." } }, { status: 400 });
    expect(await w.t.action(internal.modelOutageBackfill.titles, { since: 0, dry_run: false })).toMatchObject({ ended: "refused", answered: 0, cost_usd: 0 });
    expect(calls).toBeLessThan(30);
  });

  test("a title pass that throws costs its own title at the worst case, and the rest go on", async () => {
    let bad: any;
    const generateTitle = internalAction({
      args: { conversation_id: v.id("conversations"), skip_classifier: v.optional(v.boolean()) },
      handler: async (ctx, args): Promise<titleGeneration.TitlePass> => {
        if (args.conversation_id === bad) throw new Error("too many documents read");
        return (titleGeneration.generateTitle as any)._handler(ctx, args);
      },
    });
    const path = Object.keys(allModules).find((k) => /\/titleGeneration\.[jt]s$/.test(k))!;
    const w = await untitled(30, { ...allModules, [path]: async () => ({ ...titleGeneration, generateTitle }) } as any);
    reply = () => Response.json({ content: [{ type: "text", text: '{"title":"Fix the login","subtitle":"Fixing it"}' }], usage: { input_tokens: 0, output_tokens: 0 } });
    bad = w.sessions[10];
    const out = await w.t.action(internal.modelOutageBackfill.titles, { since: 0, dry_run: false });
    expect(out).toMatchObject({ answered: 29, unanswered: 1, ended: "done" });
    expect(out.cost_usd).toBeCloseTo(TITLE_WORST_USD, 8);
    expect(await w.titled()).toBe(29);
  });

  test("sessions whose team may not send to the vendor are passed over, not read as the provider refusing", async () => {
    const w = await untitled(0);
    const ordinary = await w.t.run(async (ctx) => {
      const user = await ctx.db.insert("users", { name: "Ana" } as any);
      const clinic = await ctx.db.insert("teams", { name: "Clinic", invite_code: "CLINIC12", created_at: 1, policy: { regulated_data: true } } as any);
      await ctx.db.insert("team_memberships", { team_id: clinic, user_id: user, role: "admin", joined_at: 1 } as any);
      const ids: any[] = [];
      for (let i = 0; i < 50; i++) {
        const id = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: `m${i}`, started_at: 1, updated_at: 100, message_count: 6, status: "active", ...(i < 40 ? { team_id: clinic, is_private: false } : {}) } as any);
        await ctx.db.insert("messages", { conversation_id: id, role: "user", content: "Please fix the login page", timestamp: 1 } as any);
        if (i >= 40) ids.push(id);
      }
      return ids;
    });
    expect(await w.t.action(internal.modelOutageBackfill.titles, { since: 0, dry_run: false })).toMatchObject({ answered: 10, unanswered: 0, ended: "done" });
    expect(calls).toBe(10);
    expect(await w.t.run(async (ctx) => (await Promise.all(ordinary.map((id) => ctx.db.get(id)))).every((c: any) => c.subtitle))).toBe(true);
  });

  test("past its time it hands the page's remaining sessions to the next action, with the total", async () => {
    const w = await untitled(20);
    const start = Date.now();
    reply = () => { setSystemTime(new Date(start + 5 * 60_000)); return answers(); };
    const first = await w.t.action(internal.modelOutageBackfill.titles, { since: 0, dry_run: false });
    expect(first.ended).toBe("continues");
    expect(calls).toBeLessThan(20);
    reply = answers;
    const next: any = await w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).find((j: any) => /modelOutageBackfill.titles/.test(j.name))!.args[0]);
    expect(next.so_far.cost_usd).toBeCloseTo(first.cost_usd, 8);
    expect(next.pending).toHaveLength(21 - 8);
    // The scheduled action itself finishes here, while the provider is still the test's.
    for (let i = 0; i < 50 && (await w.titled()) < 20; i++) {
      await new Promise((r) => setTimeout(r, 5));
      await w.t.finishInProgressScheduledFunctions();
    }
    expect([await w.titled(), calls]).toEqual([20, 20]);
  });

  test("a page that cannot be read ends the sweep with what it spent", async () => {
    let pages = 0;
    const titlesDue = internalQuery({
      args: { since: v.number(), cursor: v.optional(v.any()), active: v.optional(v.any()), after_user: v.optional(v.any()), user_id: v.optional(v.any()) },
      handler: async (ctx, args): Promise<any> => {
        if (++pages > 1) throw new Error("the read failed");
        return (backfill.titlesDue as any)._handler(ctx, args);
      },
    });
    const path = Object.keys(allModules).find((k) => /\/modelOutageBackfill\.[jt]s$/.test(k))!;
    const w = await untitled(10, { ...allModules, [path]: async () => ({ ...backfill, titlesDue }) } as any);
    const out = await w.t.action(internal.modelOutageBackfill.titles, { since: 0, dry_run: false });
    expect(out).toMatchObject({ answered: 10, ended: "failed" });
    expect(out.cost_usd).toBeCloseTo(1, 5);
  });
});
