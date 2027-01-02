// What is left out while scheduled jobs start late (ct-120859): session insights and fresh titles, never a first title,
// and nothing at all while the lateness is under two minutes or unknown.
import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { captureFetch } from "./__golden__/golden.testkit";
import { hashToken } from "./apiTokens";
import { maybeScheduleTitleGeneration } from "./lib/titleSchedule";
import { jobLagMs, skipsOptionalWork } from "./lib/optionalWork";

setDefaultTimeout(120_000);

const T0 = Date.parse("2026-12-28T18:10:00Z");
const at = (minutes: number) => setSystemTime(new Date(T0 + minutes * 60_000));
const realTimeout = globalThis.setTimeout;
const model = captureFetch("SUMMARY: Fixed the login test.");

// No scheduled job starts by itself, so what was asked for can be read.
beforeEach(() => { globalThis.setTimeout = (() => 0) as any; at(0); model.bodies.length = 0; model.install(); });
afterEach(() => { model.restore(); globalThis.setTimeout = realTimeout; setSystemTime(); });

type Probe = { asked: number; started?: number; last_ms?: number };

const world = async () => {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const me = await ctx.db.insert("users", { name: "Me", email: "me@acme.dev" });
    const staff = await ctx.db.insert("users", { name: "Staff", email: "staff@acme.dev", staff: true });
    for (const [user_id, token] of [[me, "me_clisecret"], [staff, "staff_clisecret"]]) await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(token), name: "cli", created_at: T0, last_used_at: T0 });
    const conv = await ctx.db.insert("conversations", { user_id: me, agent_type: "claude_code", session_id: "s-1", started_at: T0, updated_at: T0, message_count: 2, is_private: true, status: "active" });
    await ctx.db.insert("messages", { conversation_id: conv, timestamp: T0, role: "user", content: "Fix the login test", nav_prompt: true });
    await ctx.db.insert("messages", { conversation_id: conv, timestamp: T0 + 1000, role: "assistant", content: "The login test is fixed." });
    return { me, conv };
  });
  const as = t.withIdentity({ subject: `${ids.me}|session` });
  let n = 0;
  return {
    t, ...ids,
    /** The probe row as jobLag.take leaves it, in minutes from now. */
    probe: (p: Probe) => t.run(async (ctx: any) => {
      for (const row of await ctx.db.query("job_probes").collect()) await ctx.db.delete(row._id);
      const min = (m: number) => Date.now() + m * 60_000;
      const job_id = await ctx.scheduler.runAfter(0, internal.jobLag.probe, { asked_at: min(p.asked) });
      await ctx.db.insert("job_probes", { job_id, asked_at: min(p.asked), started_at: p.started === undefined ? undefined : min(p.started), last_ms: p.last_ms });
      return job_id;
    }),
    skips: () => t.run((ctx: any) => skipsOptionalWork(ctx)),
    lag: () => t.run((ctx: any) => jobLagMs(ctx)),
    asked: (name: string) => t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name.includes(name)).length),
    commit: () => as.mutation(api.commits.addCommit, { conversation_id: ids.conv, sha: (n++).toString(16).padStart(40, "0"), message: "m", author_name: "n", author_email: "e", timestamp: T0, files_changed: 1, insertions: 1, deletions: 0 }),
    handOff: async () => {
      const parent = await t.run((ctx: any) => ctx.db.insert("conversations", { user_id: ids.me, agent_type: "claude_code", session_id: `plan-${n}`, started_at: T0, updated_at: T0, message_count: 2, is_private: true, status: "active" }));
      await t.mutation(api.conversations.createConversation, { user_id: ids.me, agent_type: "claude_code", session_id: `impl-${n++}`, parent_conversation_id: parent, parent_message_uuid: "plan-handoff", api_token: "me_clisecret" });
      expect((await t.run((ctx: any) => ctx.db.get(parent)) as any).status).toBe("completed");
    },
    title: (over: Record<string, unknown>) => t.run(async (ctx: any) => {
      const id = await ctx.db.insert("conversations", { user_id: ids.me, agent_type: "claude_code", session_id: `t-${n++}`, started_at: T0, updated_at: T0, message_count: 5, is_private: true, status: "active", ...over });
      await maybeScheduleTitleGeneration(ctx, await ctx.db.get(id), 4, 5);
      return (await ctx.db.get(id)).title_gen_scheduled_at ?? 0;
    }),
    settle: async () => {
      model.bodies.length = 0;
      await t.action(internal.idleSummary.generateIdleSummary, { conversation_id: ids.conv });
      expect((await t.run((ctx: any) => ctx.db.get(ids.conv)) as any).idle_summary).toBe("Fixed the login test.");
      return model.bodies.length;
    },
  };
};

const LATE: Probe = { asked: -10 };
const ON_TIME: Probe = { asked: -1, started: -1 };

test("late: no insight from a settle, a commit or a plan handoff; the settle itself still runs", async () => {
  const w = await world();
  await w.probe(LATE);
  expect(await w.settle()).toBe(1);
  await w.commit();
  await w.handOff();
  expect(await w.asked("generateSessionInsight")).toBe(0);
});

test("on time, or never measured: all three insights are asked for", async () => {
  for (const probe of [ON_TIME, null]) {
    const w = await world();
    if (probe) await w.probe(probe);
    expect(await w.settle()).toBe(2);
    await w.commit();
    await w.handOff();
    expect(await w.asked("generateSessionInsight")).toBe(2);
  }
});

test("late: a session without a title still gets one, a titled one waits without losing its next turn", async () => {
  const w = await world();
  await w.probe(LATE);
  expect(await w.title({ title: "the first words of its prompt" })).toBeGreaterThan(0);
  expect(await w.asked("generateTitle")).toBe(1);
  expect(await w.title({ title: "Login test", subtitle: "- fixed" })).toBe(0);
  expect(await w.title({ title: "My name", title_is_custom: true })).toBe(0);
  expect(await w.asked("generateTitle")).toBe(1);
  await w.probe(ON_TIME);
  expect(await w.title({ title: "Login test", subtitle: "- fixed" })).toBeGreaterThan(0);
  expect(await w.asked("generateTitle")).toBe(2);
});

test("what counts as late", async () => {
  const w = await world();
  const cases: Array<[Probe, number | null, boolean]> = [
    [{ asked: -1 }, 60_000, false],
    [{ asked: -2 }, 120_000, false],
    [{ asked: -3 }, 180_000, true],
    [{ asked: -4, started: -1 }, 180_000, true],
    [{ asked: -1, started: 0 }, 60_000, false],
    // A steady three minutes stays late while the next probe is still young.
    [{ asked: -0.5, last_ms: 180_000 }, 180_000, true],
    // Nothing has measured since: unknown.
    [{ asked: -40, started: -10 }, null, false],
  ];
  for (const [probe, lag, skips] of cases) {
    await w.probe(probe);
    expect([probe, await w.lag(), await w.skips()]).toEqual([probe, lag, skips]);
  }
  // A probe whose job was lost measured nothing.
  const job = await w.probe(LATE);
  await w.t.run((ctx: any) => ctx.scheduler.cancel(job));
  expect(await w.skips()).toBe(false);
});

test("staff decide it by hand, and nobody else can", async () => {
  const w = await world();
  const turn = (skip: "automatic" | "always" | "never", api_token = "staff_clisecret") => w.t.mutation(api.systemConfig.setOptionalWorkSkip, { skip, api_token });
  await expect(turn("always", "me_clisecret")).rejects.toThrow("Admin access required");
  expect(await w.skips()).toBe(false);
  expect(await turn("always")).toEqual({ skip: "always" });
  expect(await w.skips()).toBe(true);
  await w.probe(LATE);
  await turn("never");
  expect(await w.skips()).toBe(false);
  await turn("automatic");
  expect(await w.skips()).toBe(true);
  // With the lateness probe switched off nothing measures it.
  await w.t.mutation(api.systemConfig.setJobQueueChecks, { on: false, api_token: "staff_clisecret" });
  expect(await w.skips()).toBe(false);
});
