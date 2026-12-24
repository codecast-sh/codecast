// The model-outage backfill: sessions created during an outage with no title
// pass behind them get a title, inside a spend cap, and ones whose settle verdict is
// older than their last activity get the settle check again, sessions from
// before the outage that were active in it included. Dry by default;
// a titled, judged session is left alone.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { v } from "convex/values";
import { parseScheduledTask } from "@codecast/shared/contracts";
import { internal } from "./_generated/api";
import schema from "./schema";
import { internalAction, internalMutation, internalQuery } from "./functions";
import * as idleSummary from "./idleSummary";
import { allModules } from "./testModules.testkit";
import * as backfill from "./modelOutageBackfill";
import { ownedWaitAdvice } from "./lib/agentOwnerWaits";
import { ROLE_NEEDS_INPUT_PROMPT, ROLE_NEEDS_INPUT_SPEC } from "./lib/orgRoutine";
import { ensureRoleEventTrigger } from "./lib/triggerInsert";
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

describe("modelOutageBackfill checks and tell", () => {
  const T0 = Date.now() - 3_600_000;
  afterEach(() => setSystemTime());

  /** A role that looks after `n` sessions waiting on it, and Riley's own sessions, all judged as the silent checks leave them. */
  async function waits(n: number, ownersModel: boolean, modules = allModules) {
    const t = convexTest(schema, modules);
    const ids = await t.run(async (ctx) => {
      const user = await ctx.db.insert("users", { name: "Riley" } as any);
      const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1, features: { org: true, ...(ownersModel ? { session_owners: true } : {}) } } as any);
      await ctx.db.insert("team_memberships", { team_id: team, user_id: user, role: "admin", joined_at: 1 } as any);
      const conv = (sid: string, extra: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
        user_id: user, team_id: team, agent_type: "claude_code", session_id: sid, short_id: sid, title: `Title ${sid}`, subtitle: "s", idle_summary: `Answer ${sid}`,
        started_at: 1, updated_at: T0, message_count: 6, status: "active", last_message_role: "assistant", settle_verdict: "needs_input", settle_verdict_at: T0 + 1, ...extra,
      } as any);
      const idle = (id: any, agent_status: string) => ctx.db.insert("managed_sessions", { user_id: user, conversation_id: id, session_id: String(id), pid: 1, started_at: 1, last_heartbeat: Date.now(), agent_status, agent_status_updated_at: T0 } as any);
      const role = await ctx.db.insert("org_roles", { handle: "calling", name: "Calling lead", status: "active", team_id: team, workspace: `team:${team}`, reports_to: { kind: "user", user_id: user }, created_at: 1, updated_at: 1 } as any);
      const lead = await conv("lead", { standing_role_id: role, settle_verdict: "done" });
      const anchor = await ctx.db.insert("anchors", { conversation_id: lead, status: "active", user_id: user, created_at: 1 } as any);
      await ctx.db.patch(role, { anchor_id: anchor } as any);
      const hands: any[] = [];
      for (let i = 0; i < n; i++) { const id = await conv(`hand${i}`, { org_role_id: role }); await idle(id, "idle"); hands.push(id); }
      const refuted = await conv("refuted"); await idle(refuted, "done");
      const moved = await conv("moved", { org_role_id: role, updated_at: T0 + 60_000 }); await idle(moved, "idle");
      const finished = await conv("finished", { org_role_id: role, settle_verdict: "done" }); await idle(finished, "idle");
      return { user, lead, hands, refuted };
    });
    const sent = () => t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()) as any[]);
    const checks = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => /checkNeedsInput/.test(j.name)).map((j: any) => j.args[0].conversation_id));
    return { t, ...ids, sent, checks };
  }

  for (const model of [false, true]) {
    test(`tell sends one agent one message naming every session, once (owners model ${model ? "on" : "off"})`, async () => {
      const w = await waits(25, model);
      const dry = await w.t.action(internal.modelOutageBackfill.tell, { since: 0 });
      expect(dry).toMatchObject({ waiting: 26, agents: { [w.lead]: 25 }, people: { [w.user]: 1 }, told: 0, rung: 0 });
      expect([(await w.sent()).length, (await w.checks()).length]).toEqual([0, 0]);
      expect(await w.t.run(async (ctx) => (await ctx.db.query("agent_tasks").collect()).length)).toBe(0);

      expect(await w.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run: false })).toMatchObject({ told: 25, rung: 1 });
      const sent = await w.sent();
      expect(sent.map((m) => m.conversation_id)).toEqual([w.lead]);
      const frame = parseScheduledTask(sent[0].content)!;
      expect(frame.title).toBe("25 sessions wait on you");
      for (let i = 0; i < 25; i++) expect(frame.body).toContain(`- hand${i} Title hand${i}: Answer hand${i}\n`);
      expect(frame.body).not.toMatch(/- (moved|finished|refuted) /);
      // A role is told to raise it the way a live wait tells it, never by a command its team may not have.
      expect(frame.body).toContain(ROLE_NEEDS_INPUT_PROMPT);
      expect(frame.body).not.toContain("--pass-up");
      expect(await w.checks()).toEqual([w.refuted]);

      expect((await w.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run: false })).told).toBe(0);
      expect((await w.sent()).length).toBe(1);
    });
  }

  for (const model of [false, true]) {
    test(`a wait whose role cannot hear it goes to its people, and the dry run counts it (owners model ${model ? "on" : "off"})`, async () => {
      for (const why of ["paused", "away"]) {
        const w = await waits(2, model);
        await w.t.run(async (ctx) => {
          const lead = (await ctx.db.get(w.lead))! as any;
          if (why === "away") {
            await ctx.db.insert("devices", { user_id: w.user, device_id: "mac", last_seen: Date.now() - 3 * 3_600_000 } as any);
            await ctx.db.patch(w.lead, { owner_device_id: "mac" } as any);
          } else {
            const { id } = await ensureRoleEventTrigger(ctx as any, { _id: lead.standing_role_id }, lead, ROLE_NEEDS_INPUT_SPEC);
            await ctx.db.patch(id, { status: "paused" } as any);
          }
        });
        expect([why, await w.t.action(internal.modelOutageBackfill.tell, { since: 0 })]).toMatchObject([why, { waiting: 3, agents: {}, people: { [w.user]: 3 } }]);
        expect([why, await w.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run: false })]).toMatchObject([why, { told: 0, rung: 3 }]);
        expect(new Set(await w.checks())).toEqual(new Set([...w.hands, w.refuted]));
        expect(await w.sent()).toEqual([]);
        expect(((await w.t.run((ctx) => ctx.db.get(w.hands[0]))) as any).wait_up_at !== undefined).toBe(model);
      }
    });
  }

  test("a session that moves on between the count and the message is left out of it", async () => {
    const w = await waits(3, false);
    await w.t.run((ctx) => ctx.db.patch(w.hands[1], { updated_at: Date.now() }));
    expect(await w.t.mutation(internal.modelOutageBackfill.tellAgent, { agent: w.lead, sessions: w.hands.map((id) => ({ id, episode: "6:", as: "role" as const, again: false })) })).toEqual([w.hands[0], w.hands[2]]);
    expect(parseScheduledTask((await w.sent())[0].content)!.body).not.toContain("hand1");
  });

  test("a session two agents hear is told to both in one run, and to neither again though one could not be reached", async () => {
    const w = await waits(1, false);
    const other = await w.t.run((ctx) => ctx.db.insert("conversations", { user_id: w.user, agent_type: "claude_code", session_id: "other", started_at: 1, updated_at: 1, message_count: 1, status: "active" } as any));
    const one = { id: w.hands[0], episode: "6:", as: "owner" as const };
    expect(await w.t.mutation(internal.modelOutageBackfill.tellAgent, { agent: other, sessions: [{ ...one, again: false }] })).toEqual([w.hands[0]]);
    expect(await w.t.mutation(internal.modelOutageBackfill.tellAgent, { agent: w.lead, sessions: [{ ...one, again: true }] })).toEqual([w.hands[0]]);
    expect(parseScheduledTask((await w.sent())[0].content)!.body).toContain(ownedWaitAdvice("<its id>"));
    expect((await w.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run: false })).told).toBe(0);
    expect((await w.sent()).length).toBe(2);
  });

  test("a turn that just ended is left to its live check, which tells", async () => {
    const w = await waits(1, false);
    const settled = Date.now() - 10_000;
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.hands[0], { updated_at: settled });
      const session = (await ctx.db.query("managed_sessions").collect()).find((s) => s.conversation_id === w.hands[0])!;
      await ctx.db.patch(session._id, { agent_status_updated_at: settled });
    });
    const classify = (args: object) => w.t.mutation(internal.idleSummary.classifySettle, { conversation_id: w.hands[0], ...args });
    expect(await classify({ silent: true })).toEqual({ scheduled: false, reason: "live_check_due" });
    expect(await classify({ status_ts: settled })).toEqual({ scheduled: true });
  });

  test("the silent checks leave a done session no agent answers for, which tell then judges and rings once", async () => {
    const realFetch = globalThis.fetch;
    const realKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "test-key";
    globalThis.fetch = (async () => Response.json({ content: [{ type: "text", text: "VERDICT: needs_input\nSUMMARY: Choose a price band" }], usage: { input_tokens: 1, output_tokens: 1 } })) as any;
    try {
      for (const status of ["done", "idle", "hibernated"]) {
        const w = await waits(2, false);
        await w.t.run(async (ctx) => {
          // Filed done by its pin, whatever the raw status says.
          await ctx.db.patch(w.refuted, { settle_verdict: undefined, settle_verdict_at: undefined, thread_state: "Shipped it", thread_state_status: "done", thread_state_at: T0 - 60_000, last_turn_at: T0, last_turn_origin: "machine" } as any);
          const session = (await ctx.db.query("managed_sessions").collect()).find((s) => s.conversation_id === w.refuted)!;
          await ctx.db.patch(session._id, { agent_status: status } as any);
          await ctx.db.insert("messages", { conversation_id: w.refuted, role: "assistant", content: "Shipped. Which price band next?", timestamp: 1 } as any);
          // A hand nobody judged that already files as waiting is corrected in silence.
          await ctx.db.patch(w.hands[1], { settle_verdict: undefined, settle_verdict_at: undefined });
        });
        const classify = (conversation_id: any) => w.t.mutation(internal.idleSummary.classifySettle, { conversation_id, silent: true });
        expect([status, await classify(w.refuted)]).toEqual([status, { scheduled: false, reason: "would_chime" }]);
        expect(await classify(w.hands[1])).toEqual({ scheduled: true });
        await w.t.finishInProgressScheduledFunctions();

        expect(await w.t.action(internal.modelOutageBackfill.tell, { since: 0 })).toMatchObject({ unjudged: 1, people: { [w.user]: 1 }, rung: 0 });
        expect(((await w.t.run((ctx) => ctx.db.get(w.refuted))) as any).settle_verdict).toBeUndefined();
        const real = await w.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run: false });
        expect([status, real.unjudged, ((await w.t.run((ctx) => ctx.db.get(w.refuted))) as any).settle_verdict]).toEqual([status, 1, "needs_input"]);
        expect([status, real.rung]).toEqual([status, 1]);
        expect(await w.checks()).toEqual([w.refuted]);
      }
    } finally {
      globalThis.fetch = realFetch;
      if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = realKey;
    }
  });

  test("a run that stopped after judging leaves the ask for the next one to tell", async () => {
    for (const status of ["done", "idle", "hibernated"]) {
      const w = await waits(0, false);
      await w.t.run(async (ctx) => {
        await ctx.db.patch(w.refuted, { settle_verdict: undefined, settle_verdict_at: undefined, thread_state: "Shipped it", thread_state_status: "done", thread_state_at: T0 - 60_000, last_turn_at: T0, last_turn_origin: "machine" } as any);
        const session = (await ctx.db.query("managed_sessions").collect()).find((s) => s.conversation_id === w.refuted)!;
        await ctx.db.patch(session._id, { agent_status: status } as any);
      });
      // What `tell` writes when it judges a session, and then nothing more.
      await w.t.mutation(internal.idleSummary.setIdleSummary, { conversation_id: w.refuted, settle_verdict: "needs_input", silent: true });
      expect([status, await w.t.action(internal.modelOutageBackfill.tell, { since: 0 })]).toMatchObject([status, { unjudged: 0, people: { [w.user]: 1 } }]);
      expect([status, await w.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run: false })]).toMatchObject([status, { rung: 1 }]);
    }
  });

  test("a judging call or an agent's message that fails costs only itself, and a later run takes it up", async () => {
    let broken = true;
    const generateIdleSummary = internalAction({
      args: { conversation_id: v.id("conversations"), silent: v.optional(v.boolean()) },
      handler: async (ctx, args): Promise<void> => {
        if (broken) throw new Error("the read failed");
        await ctx.runMutation(internal.idleSummary.setIdleSummary, { ...args, settle_verdict: "needs_input" });
      },
    });
    const tellAgent = internalMutation({
      args: { agent: v.id("conversations"), sessions: v.any() },
      handler: async (ctx, args): Promise<any> => {
        if (broken) throw new Error("too many documents read");
        return (backfill.tellAgent as any)._handler(ctx, args);
      },
    });
    const at = (name: string) => Object.keys(allModules).find((k) => k === `./${name}.ts`)!;
    const w = await waits(2, false, { ...allModules, [at("idleSummary")]: async () => ({ ...idleSummary, generateIdleSummary }), [at("modelOutageBackfill")]: async () => ({ ...backfill, tellAgent }) } as any);
    const unjudged = await w.t.run(async (ctx) => {
      const { _id, _creationTime, ...row } = (await ctx.db.get(w.refuted))! as any;
      return ctx.db.insert("conversations", { ...row, session_id: "unjudged", short_id: "unjudged", settle_verdict: undefined, settle_verdict_at: undefined, thread_state: "Shipped it", thread_state_status: "done", thread_state_at: T0 });
    });
    expect(await w.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run: false })).toMatchObject({ unjudged: 1, told: 0, rung: 1, failed: 2 });
    expect(await w.checks()).toEqual([w.refuted]);
    broken = false;
    expect(await w.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run: false })).toMatchObject({ unjudged: 1, told: 2, failed: 0 });
    expect(await w.checks()).toContain(unjudged);
    expect((await w.sent()).length).toBe(1);
  });

  test("a session parked since its settle is corrected in silence when an agent answers for it; a live check still refuses it", async () => {
    const w = await waits(1, true);
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.hands[0], { settle_verdict: undefined, settle_verdict_at: undefined, thread_state: "Shipped it", thread_state_status: "done", thread_state_at: T0 } as any);
      const session = (await ctx.db.query("managed_sessions").collect()).find((s) => s.conversation_id === w.hands[0])!;
      await ctx.db.patch(session._id, { agent_status: "hibernated" });
    });
    const classify = (args: object) => w.t.mutation(internal.idleSummary.classifySettle, { conversation_id: w.hands[0], ...args });
    expect(await classify({})).toEqual({ scheduled: false, reason: "status_hibernated" });
    expect(await classify({ silent: true })).toEqual({ scheduled: true });
    await w.t.finishInProgressScheduledFunctions();
    expect(await w.sent()).toEqual([]);
  });

  test("a role's done session is corrected in silence, until its wait was passed up to its people", async () => {
    const w = await waits(1, true);
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.hands[0], { settle_verdict: undefined, settle_verdict_at: undefined });
      const session = (await ctx.db.query("managed_sessions").collect()).find((s) => s.conversation_id === w.hands[0])!;
      await ctx.db.patch(session._id, { agent_status: "done" });
    });
    const classify = () => w.t.mutation(internal.idleSummary.classifySettle, { conversation_id: w.hands[0], silent: true });
    await w.t.run((ctx) => ctx.db.patch(w.hands[0], { wait_up_at: T0 + 1, wait_up_count: 6 } as any));
    expect(await classify()).toEqual({ scheduled: false, reason: "would_chime" });
    expect(await w.t.action(internal.modelOutageBackfill.tell, { since: 0 })).toMatchObject({ unjudged: 1, agents: {}, people: { [w.user]: 2 } });
    await w.t.run((ctx) => ctx.db.patch(w.hands[0], { wait_up_at: undefined, wait_up_count: undefined }));
    expect(await classify()).toEqual({ scheduled: true });
    await w.t.finishInProgressScheduledFunctions();
  });

  test("a session from before the window is never told about", async () => {
    const w = await waits(3, false);
    expect(await w.t.action(internal.modelOutageBackfill.tell, { since: Date.now() + 60_000, dry_run: false })).toMatchObject({ waiting: 0, told: 0, rung: 0 });
    expect(await w.sent()).toEqual([]);
  });

  test("a silent verdict corrects the row and tells no agent and no person; an ordinary one tells", async () => {
    for (const [silent, messages] of [[true, 0], [false, 1]] as const) {
      const w = await waits(1, false);
      await w.t.run(async (ctx) => { for (const id of [w.hands[0], w.refuted]) await ctx.db.patch(id, { settle_verdict: undefined, settle_verdict_at: undefined }); });
      for (const conversation_id of [w.hands[0], w.refuted]) await w.t.mutation(internal.idleSummary.setIdleSummary, { conversation_id, settle_verdict: "needs_input", ...(silent ? { silent } : {}) });
      expect((await w.t.run((ctx) => ctx.db.get(w.hands[0])) as any).settle_verdict).toBe("needs_input");
      expect([(await w.sent()).length, (await w.checks()).length]).toEqual([messages, messages]);
    }
  });

  test("the checks sweep passes its silence all the way to the verdict", async () => {
    const realFetch = globalThis.fetch;
    const realKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "test-key";
    let calls = 0;
    // Only the settle's own call counts: a job another file left running may ask the model too.
    globalThis.fetch = (async (_url: unknown, init: { body: string }) => { if (init.body.includes("VERDICT: <needs_input")) calls++; return Response.json({ content: [{ type: "text", text: "VERDICT: needs_input\nSUMMARY: Choose a price band" }], usage: { input_tokens: 1, output_tokens: 1 } }); }) as any;
    try {
      const w = await waits(1, false);
      await w.t.run(async (ctx) => {
        await ctx.db.patch(w.hands[0], { settle_verdict: undefined, settle_verdict_at: undefined });
        await ctx.db.insert("messages", { conversation_id: w.hands[0], role: "assistant", content: "Which price band?", timestamp: 1 } as any);
      });
      await w.t.mutation(internal.idleSummary.classifySettle, { conversation_id: w.hands[0], silent: true });
      const verdict = async () => ((await w.t.run((ctx) => ctx.db.get(w.hands[0]))) as any).settle_verdict;
      for (let i = 0; i < 50 && !(await verdict()); i++) { await new Promise((r) => setTimeout(r, 5)); await w.t.finishInProgressScheduledFunctions(); }
      expect([await verdict(), calls, (await w.sent()).length]).toEqual(["needs_input", 1, 0]);
      const scheduled = await waits(1, false);
      await scheduled.t.run((ctx) => ctx.db.patch(scheduled.hands[0], { settle_verdict_at: undefined }));
      await scheduled.t.mutation(internal.modelOutageBackfill.checks, { since: 0, dry_run: false });
      const jobs = await scheduled.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => /classifySettle/.test(j.name)));
      expect(jobs.length).toBeGreaterThan(0);
      expect(jobs.every((j: any) => j.args[0].silent === true)).toBe(true);
      // Its call goes out here, while the provider is still the test's.
      for (let i = 0; i < 50 && calls < 2; i++) { await new Promise((r) => setTimeout(r, 5)); await scheduled.t.finishInProgressScheduledFunctions(); }
      await scheduled.t.finishInProgressScheduledFunctions();
    } finally {
      globalThis.fetch = realFetch;
      if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = realKey;
    }
  });
});
