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
import { CHECK_WORST_USD, CHECKS_CAP_USD, PREVIEW_MAX, TITLE_WORST_USD } from "./modelOutageBackfill";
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

/** The sessions the checks sweep finds, reading each step as the sweep does. */
async function walk(w: Awaited<ReturnType<typeof world>>, since: number, afterPass?: (next: any) => Promise<void>) {
  const found: any[] = [];
  let step: any = {};
  for (let passes = 0; step; passes++) {
    expect(passes).toBeLessThan(20);
    const page: any = await w.t.query(internal.modelOutageBackfill.settlesDue, { since, ...step });
    found.push(...page.ids);
    step = page.next;
    if (step) await afterPass?.(step);
  }
  return found;
}

describe("modelOutageBackfill", () => {
  test("only what the outage missed is found", async () => {
    const w = await world();
    expect(await walk(w, 0)).toEqual([w.ids.untitled]);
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
    expect((await walk(w, since)).sort()).toEqual([w.ids.titled, older.stale].sort());
  });

  test("a session created in the window is asked about once, not again by the older sessions' walk", async () => {
    const w = await world();
    const since = Date.now() - 60_000;
    await w.t.run((ctx) => ctx.db.patch(w.ids.untitled, { updated_at: Date.now() }));
    expect((await walk(w, since)).filter((id) => id === w.ids.untitled)).toHaveLength(1);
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
    const found = await walk(w, since, async (args) => {
      if (woke || !args.cursor) return;
      woke = true;
      await w.t.run((ctx) => ctx.db.insert("conversations", row(quiet, "late")));
    });
    expect(woke).toBe(true);
    expect(new Set(found).size).toBe(250);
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
    expect(await w.t.query(internal.idleSummary.silentCheck, { conversation_id: w.hands[0] })).toMatchObject({ refusal: "live_check_due" });
    expect(await w.t.mutation(internal.idleSummary.classifySettle, { conversation_id: w.hands[0], status_ts: settled })).toEqual({ scheduled: true });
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
        const settle = (conversation_id: any) => w.t.action(internal.idleSummary.settleSilently, { conversation_id, run: 1 });
        expect([status, (await settle(w.refuted)).left]).toEqual([status, "would_chime"]);
        const corrected = await settle(w.hands[1]);
        // Nothing to read in it, so nothing was asked.
        expect(corrected).toMatchObject({ answered: null, cost_usd: 0 });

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
    expect(await w.t.mutation(internal.idleSummary.classifySettle, { conversation_id: w.hands[0] })).toEqual({ scheduled: false, reason: "status_hibernated" });
    const { refusal, updated_at } = await w.t.query(internal.idleSummary.silentCheck, { conversation_id: w.hands[0] });
    expect(refusal).toBeNull();
    expect(await w.t.mutation(internal.idleSummary.correctSettle, { conversation_id: w.hands[0], run: 1, updated_at, settle_verdict: "needs_input" })).toBeNull();
    expect(await w.sent()).toEqual([]);
  });

  test("a role's done session is corrected in silence, until its wait was passed up to its people", async () => {
    const w = await waits(1, true);
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.hands[0], { settle_verdict: undefined, settle_verdict_at: undefined });
      const session = (await ctx.db.query("managed_sessions").collect()).find((s) => s.conversation_id === w.hands[0])!;
      await ctx.db.patch(session._id, { agent_status: "done" });
    });
    const refusal = async () => (await w.t.query(internal.idleSummary.silentCheck, { conversation_id: w.hands[0] })).refusal;
    await w.t.run((ctx) => ctx.db.patch(w.hands[0], { wait_up_at: T0 + 1, wait_up_count: 6 } as any));
    expect(await refusal()).toBe("would_chime");
    expect(await w.t.action(internal.modelOutageBackfill.tell, { since: 0 })).toMatchObject({ unjudged: 1, agents: {}, people: { [w.user]: 2 } });
    await w.t.run((ctx) => ctx.db.patch(w.hands[0], { wait_up_at: undefined, wait_up_count: undefined }));
    expect(await refusal()).toBeNull();
  });

  describe("for named people", () => {
    /** Riley's own waiting session, ready to be told about, with their alerts on. */
    async function named(prefs: Record<string, unknown> = { session_idle: true }, modules = allModules) {
      const w = await waits(0, false, modules);
      const dana = await w.t.run(async (ctx) => {
        await ctx.db.patch(w.user, { notification_preferences: prefs } as any);
        await ctx.db.patch(w.refuted, { message_count: 8 });
        return ctx.db.insert("users", { name: "Dana", notification_preferences: { session_idle: true } } as any);
      });
      const tell = (dry_run: boolean, people = [w.user]) => w.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run, named: people });
      const more = (n: number, user = w.user) => w.t.run(async (ctx) => {
        const { _id, _creationTime, ...row } = (await ctx.db.get(w.refuted))! as any;
        const session = (await ctx.db.query("managed_sessions").collect()).find((s) => s.conversation_id === w.refuted)! as any;
        const { _id: _s, _creationTime: _c, ...managed } = session;
        for (let i = 0; i < n; i++) {
          const id = await ctx.db.insert("conversations", { ...row, user_id: user, session_id: `more-${user}-${i}`, short_id: `more${i}` });
          await ctx.db.insert("managed_sessions", { ...managed, user_id: user, session_id: `more-${user}-${i}`, conversation_id: id });
        }
      });
      return { ...w, dana, tell, more };
    }

    test("tells the person once, and reads back what reached their bell", async () => {
      const w = await named();
      expect(await w.tell(true)).toMatchObject({ people: { [w.user]: 1 }, agents: {}, left_out: {}, rung: 0 });
      const out = await w.tell(false);
      expect(out).toMatchObject({ rung: 1, told: 0, rung_ids: [w.refuted] });
      await new Promise((done) => setTimeout(done, 5));
      await w.t.finishInProgressScheduledFunctions();
      expect(await w.t.query(internal.modelOutageBackfill.heard, { ids: out.rung_ids!, people: [w.user, w.dana], at: out.at! })).toEqual({ sessions: 1, people: 1, alerted: 1, quiet: 0, most: 1 });
      expect(await w.tell(false)).toMatchObject({ rung: 0 });
    });

    test("leaves out what they opened or wrote in since it stopped, a test chat, a watched session, someone else's, and alerts that are off", async () => {
      const cases: Array<[string, (w: Awaited<ReturnType<typeof named>>) => Promise<unknown>]> = [
        ["seen", (w) => w.t.run(async (ctx) => { const at = ((await ctx.db.get(w.refuted)) as any).updated_at; await ctx.db.insert("session_views", { user_id: w.user, surface: "web", client_id: "c", conversation_id: w.refuted, since: at - 50, seen_at: at + 1 }); })],
        ["seen", (w) => w.t.run(async (ctx) => {
          const at = ((await ctx.db.get(w.refuted)) as any).updated_at;
          // As messages.ts writes them: the person's reply is the newest message, and the turn's time is that message's own.
          await ctx.db.insert("messages", { conversation_id: w.refuted, role: "assistant", content: "Which band?", timestamp: at - 60_000 } as any);
          await ctx.db.insert("messages", { conversation_id: w.refuted, role: "user", content: "The first", timestamp: at } as any);
          await ctx.db.patch(w.refuted, { last_person_turn_at: at });
        })],
        ["test_chat", (w) => w.t.run((ctx) => ctx.db.patch(w.refuted, { message_count: 4 }))],
        ["watched", (w) => w.t.run((ctx) => ctx.db.insert("entity_subscriptions", { user_id: w.dana, entity_type: "conversation", entity_id: String(w.refuted), notify: "needs_input", reason: "manual", muted: false, created_at: 1 } as any))],
        ["other_person", (w) => w.t.run((ctx) => ctx.db.patch(w.refuted, { user_id: w.dana }))],
        ["alerts_off", (w) => w.t.run((ctx) => ctx.db.patch(w.user, { notification_preferences: {} } as any))],
      ];
      for (const [why, set] of cases) {
        const w = await named();
        await set(w);
        expect([why, await w.tell(false)]).toMatchObject([why, { left_out: { [why]: 1 }, people: {}, rung: 0 }]);
        expect(await w.checks()).toEqual([]);
      }
      const before = await named();
      await before.t.run(async (ctx) => { const at = ((await ctx.db.get(before.refuted)) as any).updated_at; await ctx.db.insert("session_views", { user_id: before.user, surface: "web", client_id: "c", conversation_id: before.refuted, since: at - 50, seen_at: at - 10, until: at - 10 }); });
      expect(await before.tell(false)).toMatchObject({ rung: 1 });
    });

    test("messages no agent, gives someone without the hourly fold one session, and sends nothing past the limits", async () => {
      const team = await waits(2, false);
      expect(await team.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run: false, named: [team.user] })).toMatchObject({ agents: {}, told: 0, left_out: { agent: 2 } });
      expect(await team.sent()).toEqual([]);
      // A declared block is the live check's to route, so the settle's own route names no agent for it.
      for (const model of [false, true]) {
        const blocked = await waits(1, model);
        await blocked.t.run(async (ctx) => {
          await ctx.db.patch(blocked.user, { notification_preferences: { session_idle: true } } as any);
          await ctx.db.patch(blocked.hands[0], { message_count: 8, thread_state: "Needs a key", thread_state_status: "blocked", thread_state_at: T0 } as any);
          const session = (await ctx.db.query("managed_sessions").collect()).find((s) => s.conversation_id === blocked.hands[0])!;
          await ctx.db.patch(session._id, { agent_status: "done" });
        });
        expect([model, await blocked.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run: false, named: [blocked.user] })]).toMatchObject([model, { agents: {}, left_out: { agent: 1 } }]);
        expect(await blocked.checks()).not.toContain(blocked.hands[0]);
        expect(await blocked.sent()).toEqual([]);
      }
      const unfolded = await named({ session_idle: true, session_idle_digest: false });
      await unfolded.more(2);
      expect(await unfolded.tell(false)).toMatchObject({ rung: 1, left_out: { one_an_hour: 2 } });
      const busy = await named();
      await busy.more(5);
      expect(await busy.tell(false)).toMatchObject({ people: { [busy.user]: 6 }, over_limit: true, rung: 0 });
      expect(await busy.checks()).toEqual([]);
      const many = await named();
      const people = await many.t.run((ctx) => Promise.all(Array.from({ length: 25 }, (_, i) => ctx.db.insert("users", { name: `P${i}`, notification_preferences: { session_idle: true } } as any))));
      for (const person of people) await many.more(1, person);
      expect(await many.tell(false, [many.user, ...people])).toMatchObject({ over_limit: true, rung: 0 });
      expect(await many.tell(false, people)).toMatchObject({ rung: 25 });
    });

    test("leaves out a session the live check would stay quiet about, so it takes no place and no limit", async () => {
      const quiet: Array<[string, (ctx: any, w: Awaited<ReturnType<typeof named>>) => Promise<unknown>]> = [
        ["live_check_pinned", (ctx, w) => ctx.db.patch(w.refuted, { inbox_pinned_at: 1 })],
        ["live_check_hidden", (ctx, w) => ctx.db.patch(w.refuted, { inbox_stashed_at: 1 })],
        ["live_check_hidden", (ctx, w) => ctx.db.patch(w.refuted, { inbox_dismissed_at: 1 })],
        ["live_check_agent_spawned", (ctx, w) => ctx.db.patch(w.refuted, { spawned_by_conversation_id: w.lead })],
        ["live_check_hosted", (ctx, w) => ctx.db.patch(w.refuted, { agent_type: "codecast" })],
        ["live_check_machine_turn", (ctx, w) => ctx.db.insert("messages", { conversation_id: w.refuted, role: "user", content: '<session-message from="x">go</session-message>', timestamp: 1 })],
        ["live_check_held_for_the_person", (ctx, w) => ctx.db.insert("entity_subscriptions", { user_id: w.user, entity_type: "conversation", entity_id: String(w.refuted), notify: "muted", reason: "manual", muted: true, created_at: 1 })],
      ];
      for (const [why, set] of quiet) {
        const w = await named({ session_idle: true, session_idle_digest: false });
        await w.more(1);
        await w.t.run((ctx) => set(ctx, w));
        const before = await w.t.run((ctx) => ctx.db.get(w.refuted));
        expect([why, await w.tell(true)]).toMatchObject([why, { people: { [w.user]: 1 }, left_out: { [why]: 1 } }]);
        const out = await w.tell(false);
        expect([why, out]).toMatchObject([why, { rung: 1, left_out: { [why]: 1 } }]);
        await new Promise((done) => setTimeout(done, 5));
        await w.t.finishInProgressScheduledFunctions();
        expect([why, await w.t.query(internal.modelOutageBackfill.heard, { ids: out.rung_ids!, people: [w.user], at: out.at! })]).toMatchObject([why, { sessions: 1, alerted: 1 }]);
        // Asking the live check wrote nothing.
        expect(await w.t.run((ctx) => ctx.db.get(w.refuted))).toEqual(before);
      }
      const busy = await named();
      await busy.more(6);
      await busy.t.run(async (ctx) => { for (const c of (await ctx.db.query("conversations").collect()).filter((c) => c.session_id.startsWith("more-"))) await ctx.db.patch(c._id, { spawned_by_conversation_id: busy.lead }); });
      expect(await busy.tell(false)).toMatchObject({ rung: 1, left_out: { live_check_agent_spawned: 6 } });
    });

    test("a wait already passed to someone who was not named is left out", async () => {
      const w = await waits(1, true);
      await w.t.run(async (ctx) => {
        await ctx.db.patch(w.user, { notification_preferences: { session_idle: true } } as any);
        const team = (await ctx.db.query("teams").first())!._id;
        const dana = await ctx.db.insert("users", { name: "Dana", notification_preferences: { session_idle: true } } as any);
        await ctx.db.insert("team_memberships", { team_id: team, user_id: dana, role: "admin", joined_at: 1 } as any);
        const bot = await ctx.db.insert("users", { name: "Agent", is_bot: true } as any);
        // Dana's when it was passed up; the role reports to Riley now.
        await ctx.db.patch(w.hands[0], { user_id: bot, team_visibility: "full", is_private: false, message_count: 8, wait_up_at: T0 + 1, wait_up_count: 8, wait_up_person: dana } as any);
        const session = (await ctx.db.query("managed_sessions").collect()).find((s) => s.conversation_id === w.hands[0])!;
        await ctx.db.patch(session._id, { agent_status: "done" });
      });
      for (const dry_run of [true, false]) {
        const out = await w.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run, named: [w.user] });
        expect([dry_run, Object.keys(out.people).filter((id) => id !== w.user), out.left_out]).toMatchObject([dry_run, [], { other_person: 1 }]);
      }
      expect(await w.checks()).not.toContain(w.hands[0]);
    });

    test("a declared block whose role cannot hear it reaches its person, and no agent", async () => {
      for (const model of [false, true]) {
        const w = await waits(1, model);
        await w.t.run(async (ctx) => {
          await ctx.db.patch(w.user, { notification_preferences: { session_idle: true } } as any);
          const lead = (await ctx.db.get(w.lead))! as any;
          const { id } = await ensureRoleEventTrigger(ctx as any, { _id: lead.standing_role_id }, lead, ROLE_NEEDS_INPUT_SPEC);
          await ctx.db.patch(id, { status: "paused" } as any);
          await ctx.db.patch(w.hands[0], { message_count: 8, thread_state: "Needs a key", thread_state_status: "blocked", thread_state_at: T0 } as any);
          const session = (await ctx.db.query("managed_sessions").collect()).find((s) => s.conversation_id === w.hands[0])!;
          await ctx.db.patch(session._id, { agent_status: "done" });
        });
        const out = await w.t.action(internal.modelOutageBackfill.tell, { since: 0, dry_run: false, named: [w.user] });
        expect([model, out.rung_ids?.includes(w.hands[0]), out.left_out?.agent]).toEqual([model, true, undefined]);
        await new Promise((done) => setTimeout(done, 5));
        await w.t.finishInProgressScheduledFunctions();
        expect(await w.t.query(internal.modelOutageBackfill.heard, { ids: [w.hands[0]], people: [w.user], at: out.at! })).toMatchObject({ sessions: 1 });
        expect(await w.sent()).toEqual([]);
      }
    });

    test("sessions held by \"only my top priorities\" count toward no limit, with the hourly fold on or off", async () => {
      for (const session_idle_digest of [true, false]) {
        const w = await named({ session_idle: true, session_idle_digest });
        await w.more(6);
        await w.t.run(async (ctx) => {
          const team = (await ctx.db.query("teams").first())!._id;
          await ctx.db.patch(w.user, { priority_focus: [{ workspace: `team:${team}`, top: 1 }, { workspace: `user:${w.user}`, top: 1 }] } as any);
          // One they set to ring whatever its priority.
          await ctx.db.insert("entity_subscriptions", { user_id: w.user, entity_type: "conversation", entity_id: String(w.refuted), notify: "default", reason: "manual", muted: false, created_at: 1 } as any);
        });
        const out = await w.tell(false);
        expect([session_idle_digest, out.over_limit, out.people]).toEqual([session_idle_digest, undefined, { [w.user]: 1 }]);
        expect(out.left_out).toEqual({ live_check_held_for_the_person: 6 });
      }
    });

    test("a co-owner whose alerts are off takes nobody's place", async () => {
      const w = await named();
      await w.t.run(async (ctx) => {
        await ctx.db.patch(w.dana, { notification_preferences: { session_idle: false, session_idle_digest: false } } as any);
        for (const user_id of [w.user, w.dana]) await ctx.db.insert("session_owners", { conversation_id: w.refuted, user_id, added_by: w.user, added_at: 1 } as any);
      });
      await w.more(1);
      expect(await w.tell(false, [w.user, w.dana])).toMatchObject({ people: { [w.user]: 2 }, rung: 2, left_out: {} });
    });

    describe("judging first", () => {
      /** Riley's sessions with no verdict yet, and a model that answers what `verdict` says for each. */
      async function unjudged(n: number, verdict: (id: string, order: number) => "needs_input" | "done" | null, prefs?: Record<string, unknown>) {
        const judged: string[] = [];
        const generateIdleSummary = internalAction({
          args: { conversation_id: v.id("conversations"), silent: v.optional(v.boolean()) },
          handler: async (ctx, args): Promise<void> => {
            judged.push(args.conversation_id);
            const settle_verdict = verdict(args.conversation_id, judged.length);
            if (settle_verdict) await ctx.runMutation(internal.idleSummary.setIdleSummary, { ...args, settle_verdict });
          },
        });
        const at = Object.keys(allModules).find((k) => k === "./idleSummary.ts")!;
        const w = await named(prefs, { ...allModules, [at]: async () => ({ ...idleSummary, generateIdleSummary }) } as any);
        await w.t.run((ctx) => ctx.db.patch(w.refuted, { settle_verdict: undefined, settle_verdict_at: undefined, thread_state: "Shipped it", thread_state_status: "done", thread_state_at: T0 } as any));
        await w.more(n - 1);
        return { ...w, judged };
      }

      test("counts what was left out the same in the dry run and the real one", async () => {
        const w = await unjudged(3, () => "needs_input");
        await w.t.run(async (ctx) => { for (const c of (await ctx.db.query("conversations").collect()).filter((c) => c.session_id.startsWith("more-"))) await ctx.db.patch(c._id, { message_count: 3 }); });
        expect(await w.tell(true)).toMatchObject({ unjudged: 1, left_out: { test_chat: 2 } });
        expect(await w.tell(false)).toMatchObject({ unjudged: 1, rung: 1, left_out: { test_chat: 2 } });
        expect(w.judged).toEqual([w.refuted]);
      });

      test("past the limit, judges nothing", async () => {
        const w = await unjudged(6, () => "needs_input");
        expect(await w.tell(false)).toMatchObject({ over_limit: true, rung: 0 });
        expect(w.judged).toEqual([]);
      });

      test("someone without the hourly fold hears the next session when the first asks nothing, and one the model did not answer for is counted", async () => {
        const w = await unjudged(3, (_, order) => (order === 1 ? "done" : "needs_input"), { session_idle: true, session_idle_digest: false });
        expect(await w.tell(false)).toMatchObject({ rung: 1, unjudged: 2, left_out: { one_an_hour: 1 } });
        expect(w.judged.length).toBe(2);
        const silent = await unjudged(1, () => null);
        expect(await silent.tell(false)).toMatchObject({ rung: 0, left_out: { unanswered: 1 } });
      });
    });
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

  describe("the checks sweep", () => {
    const realFetch = globalThis.fetch;
    const realKey = process.env.ANTHROPIC_API_KEY;
    const realFallback = process.env.OPENROUTER_API_KEY;
    let calls = 0;
    let onCall: () => Promise<unknown> | void;
    let tokens = 1;
    let verdict = "needs_input";
    beforeEach(() => {
      calls = 0; tokens = 1; verdict = "needs_input"; onCall = () => {};
      process.env.ANTHROPIC_API_KEY = "test-key";
      delete process.env.OPENROUTER_API_KEY;
      globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
        // Only the settle's own call counts: a job another file left running may ask the model too.
        if (init.body.includes("VERDICT: <needs_input")) { calls++; await onCall(); }
        return Response.json({ content: [{ type: "text", text: `VERDICT: ${verdict}\nSUMMARY: Choose a price band` }], usage: { input_tokens: tokens, output_tokens: 0 } });
      }) as any;
    });
    afterEach(() => {
      globalThis.fetch = realFetch;
      if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = realKey;
      if (realFallback !== undefined) process.env.OPENROUTER_API_KEY = realFallback;
    });

    /** `n` sessions under a role that nobody judged, each with words to read, and Riley's own judged one. */
    async function missed(n: number) {
      const w = await waits(n, false);
      await w.t.run(async (ctx) => {
        for (const id of w.hands) {
          await ctx.db.patch(id, { settle_verdict: undefined, settle_verdict_at: undefined, idle_summary: "Before" });
          await ctx.db.insert("messages", { conversation_id: id, role: "assistant", content: "Which price band?", timestamp: 1 } as any);
        }
      });
      const rows = () => w.t.run((ctx) => Promise.all(w.hands.map((id) => ctx.db.get(id)))) as Promise<any[]>;
      const checks = (args: object = {}) => w.t.action(internal.modelOutageBackfill.checks, { since: 0, dry_run: false, ...args });
      const undo = (run: number, dry_run = false) => w.t.action(internal.modelOutageBackfill.undoChecks, { run, dry_run });
      const saved = () => w.t.run((ctx) => ctx.db.query("settle_corrections").collect());
      return { ...w, rows, run: checks, undo, saved };
    }

    test("a dry run counts what it would ask about and what it would leave, calls no model and writes nothing", async () => {
      const w = await missed(10);
      await w.t.run(async (ctx) => {
        const session = (await ctx.db.query("managed_sessions").collect()).find((s) => s.conversation_id === w.hands[0])!;
        await ctx.db.patch(session._id, { agent_status: "dormant" });
      });
      const before = await w.rows();
      const out = await w.run({ dry_run: true });
      expect(out).toMatchObject({ due: 11, answered: 0, cost_usd: 0, owners: 1, notes: { would_ask: 10, left_declared: 1 }, ended: "done" });
      expect([calls, await w.rows(), await w.saved()]).toEqual([0, before, []]);
    });

    test("a real run corrects each session, tells nobody, and undoes to exactly what was there", async () => {
      const w = await missed(10);
      // One closed by a viewer and one by its runner, both woken since: an ask brings them back.
      await w.t.run(async (ctx) => {
        await ctx.db.insert("session_viewer_triage", { user_id: w.user, conversation_id: w.hands[1], inbox_closed_at: 5, inbox_stashed_at: 5, inbox_stash_hidden: true, updated_at: 5 });
        await ctx.db.patch(w.hands[2], { inbox_closed_at: 5, inbox_stashed_at: 5, inbox_stash_hidden: true } as any);
        await ctx.db.patch(w.hands[1], { team_visibility: "full", is_private: false, team_owner_team_id: (await ctx.db.query("teams").first())!._id } as any);
      });
      const triage = () => w.t.run((ctx) => ctx.db.query("session_viewer_triage").collect());
      const [before, closes] = [await w.rows(), await triage()];
      const out = await w.run();
      expect(out).toMatchObject({ answered: 10, notes: { verdict_needs_input: 10 }, owners: 1, ended: "done" });
      expect((await w.rows()).map((c) => [c.settle_verdict, c.idle_summary])).toEqual(Array(10).fill(["needs_input", "Choose a price band"]));
      expect([(await triage())[0].inbox_stashed_at, (await w.rows())[2].inbox_stashed_at]).toEqual([undefined, undefined]);
      expect([await w.sent(), await w.checks()]).toEqual([[], []]);

      expect(await w.undo(out.run!, true)).toEqual({ undone: 10, moved_on: 0, back_to_waiting: 0 });
      expect(await w.saved()).toHaveLength(10);
      expect(await w.undo(out.run! + 1)).toEqual({ undone: 0, moved_on: 0, back_to_waiting: 0 });
      expect(await w.undo(out.run!)).toEqual({ undone: 10, moved_on: 0, back_to_waiting: 0 });
      expect([await w.rows(), await triage(), await w.saved()]).toEqual([before, closes, []]);
    });

    test("an undo leaves a session that moved on or was judged since, and counts the ones that wait again", async () => {
      const w = await missed(3);
      verdict = "done";
      const { run } = await w.run();
      await w.t.run(async (ctx) => {
        await ctx.db.patch(w.hands[0], { updated_at: Date.now() });
        await ctx.db.patch(w.hands[1], { settle_verdict: "needs_input", settle_verdict_at: Date.now() + 1 });
      });
      expect(await w.undo(run!, true)).toEqual({ undone: 1, moved_on: 2, back_to_waiting: 1 });
      expect(await w.undo(run!)).toEqual({ undone: 1, moved_on: 2, back_to_waiting: 1 });
      expect((await w.rows()).map((c) => c.settle_verdict)).toEqual(["done", "needs_input", undefined]);
    });

    test("it stops before a group that could pass $2, and says what it spent", async () => {
      const w = await missed(40);
      tokens = 13_000; // just under the most one call is reckoned to cost
      expect(await w.run({ so_far: { scanned: 0, due: 0, answered: 0, unanswered: 0, cost_usd: CHECKS_CAP_USD } })).toMatchObject({ ended: "cap" });
      expect(calls).toBe(0);
      const cap_usd = 20 * CHECK_WORST_USD;
      const out = await w.run({ cap_usd });
      expect(out.ended).toBe("cap");
      expect(out.cost_usd).toBeLessThanOrEqual(cap_usd);
      expect(calls).toBeGreaterThan(0);
      expect(calls).toBe(out.answered);
      expect(calls).toBeLessThan(40);
      expect(await w.saved()).toHaveLength(calls);
    });

    test("a session that goes on while the model reads it keeps its own state", async () => {
      const w = await missed(1);
      onCall = () => w.t.run((ctx) => ctx.db.patch(w.hands[0], { updated_at: T0 + 5 }));
      expect(await w.run()).toMatchObject({ answered: 1, notes: { left_moved_on: 1 } });
      expect((await w.rows())[0].settle_verdict).toBeUndefined();
      expect(await w.saved()).toEqual([]);
    });

    test("a finished verdict closes nothing for a pull request that ended, as a live one would", async () => {
      const w = await missed(2);
      verdict = "done";
      await w.t.run(async (ctx) => {
        await ctx.db.patch(w.user, { clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 } as any);
        for (const [i, id] of w.hands.entries()) {
          const pr = await ctx.db.insert("pull_requests", { user_id: w.user, provider: "github", repository: "acme/app", number: i, title: "Fix", state: "merged", merged_at: Date.now() - 60_000, created_at: 1, updated_at: 1 } as any);
          await ctx.db.insert("pull_request_sessions", { pull_request_id: pr, conversation_id: id, tier: "committed", created_at: 1, updated_at: 1 } as any);
        }
      });
      const clears = () => w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => /clearForSettledSession/.test(j.name)).length);
      expect(await w.run()).toMatchObject({ notes: { verdict_done: 2 } });
      expect(await clears()).toBe(0);
      await w.t.mutation(internal.idleSummary.setIdleSummary, { conversation_id: w.hands[0], settle_verdict: "done" });
      expect(await clears()).toBe(1);
    });

    test("a preview returns the verdicts and saves nothing", async () => {
      const w = await missed(2);
      const before = await w.rows();
      const out = await w.t.action(internal.modelOutageBackfill.previewChecks, { ids: [...w.hands, w.refuted] });
      expect(out.sessions).toMatchObject([
        { conversation_id: w.hands[0], verdict: "needs_input", summary: "Choose a price band", waiting: true },
        { conversation_id: w.hands[1], verdict: "needs_input" },
        { conversation_id: w.refuted, left: "current" },
      ]);
      expect(out.cost_usd).toBeGreaterThan(0);
      expect([calls, await w.rows(), await w.saved()]).toEqual([2, before, []]);
      await expect(w.t.action(internal.modelOutageBackfill.previewChecks, { ids: Array(PREVIEW_MAX + 1).fill(w.hands[0]) })).rejects.toThrow("at most");
    });
  });
});
