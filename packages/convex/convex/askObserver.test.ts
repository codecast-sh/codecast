// The opt-in ask observer under convex-test. The model is a stubbed fetch.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { CHEAP_MODEL } from "@codecast/shared/contracts/modelOptions";
import { wireModel } from "./lib/anthropic";
import { budgetMonth } from "@codecast/shared/contracts/modelCall";
import {
  askFingerprint,
  OBSERVER_CLOSE_BATCH,
  OBSERVER_DAILY_PASSES,
  OBSERVER_MAX_SUGGESTIONS,
  OBSERVER_MIN_INTERVAL_MS,
  OBSERVER_TAIL_CHARS,
  parseObserverReply,
  planObserverWrites,
  sameAsk,
  shapeObserverTail,
} from "./lib/askObserver";

setDefaultTimeout(60_000);

const NOW = Date.now();
let observerReply: unknown = { suggestions: [], handled: [] };
let observerCalls = 0;
let observerStatus = 200;
let observerStop = "end_turn";
let lastObserverBody: any = null;
const realFetch = globalThis.fetch;
const realKey = process.env.ANTHROPIC_API_KEY;

beforeEach(() => {
  observerCalls = 0;
  observerStatus = 200;
  observerStop = "end_turn";
  lastObserverBody = null;
  observerReply = { suggestions: [], handled: [] };
  process.env.ANTHROPIC_API_KEY = "test-key";
  globalThis.fetch = (async (url: any, init: any) => {
    if (!/\/v1\/messages$/.test(String(url))) throw new Error(`unexpected fetch ${url}`);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.output_config) {
      observerCalls++;
      lastObserverBody = body;
      // Stay in flight long enough for a second settle to arrive.
      await new Promise((r) => setTimeout(r, 20));
      if (observerStatus !== 200) return new Response("refused", { status: observerStatus });
      return new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(observerReply) }], usage: { input_tokens: 900, output_tokens: 60 }, stop_reason: observerStop }), { status: 200 });
    }
    // No usable summary means no unrelated session-insight model call follows.
    return new Response(JSON.stringify({ content: [{ type: "text", text: "VERDICT: done\nSUMMARY: " }], usage: { input_tokens: 100, output_tokens: 5 }, stop_reason: "end_turn" }), { status: 200 });
  }) as any;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = realKey;
});

async function setup(opts: { enabled?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ada", ...(opts.enabled ? { ask_observer_enabled: true } : {}) } as any);
    const conv = await ctx.db.insert("conversations", {
      short_id: "jx7obsv", user_id: user, owner_user_id: user, is_private: true, agent_type: "claude_code", status: "active", session_id: "s-obs",
      started_at: NOW - 600_000, updated_at: NOW - 60_000, message_count: 4, title: "Migrate auth",
    } as any);
    const msg = async (role: "user" | "assistant", content: string, at: number) =>
      ctx.db.insert("messages", { conversation_id: conv, role, content, timestamp: at, message_uuid: `m-${at}` } as any);
    const ask = await msg("assistant", "Before I drop the old table: should I keep a backup of the sessions table, or is it fine to delete it outright?", NOW - 50_000);
    await msg("user", "carry on with the migration", NOW - 40_000);
    await msg("assistant", "Migrated the auth tables and updated the readers. Tests pass.", NOW - 30_000);
    return { user, conv, ask };
  });
  return { t, ...ids };
}

type T = Awaited<ReturnType<typeof setup>>["t"];
/** Age the last claim past the minimum interval, and any trailing run with it. */
const elapse = (t: T, conv: Id<"conversations">) => t.run(async (ctx) => ctx.db.patch(conv, { ask_observer_claimed_at: Date.now() - OBSERVER_MIN_INTERVAL_MS, ask_observer_trailing_at: undefined }));
const row = (t: T, conv: Id<"conversations">) => t.run(async (ctx) => (await ctx.db.get(conv))!);
const scheduled = (t: T, name: string) => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j) => j.name.includes(name)));
const as = (t: T, user: Id<"users">) => t.withIdentity({ subject: `${String(user)}|test` });
const ASK = { question: "Confirm keeping a backup of the sessions table", evidence: ["m1"] };
/** A session holding one open suggestion, filed by a real pass. */
async function filed() {
  const s = await setup({ enabled: true });
  observerReply = { suggestions: [ASK], handled: [] };
  await settle(s.t, s.conv);
  expect((await suggestions(s.t, s.conv)).map((r) => r.observer?.state)).toEqual(["open"]);
  return s;
}
const states = async (s: { t: T; conv: Id<"conversations"> }) => (await suggestions(s.t, s.conv)).map((r) => r.observer?.state);
/** The web's Close or Kill: the draft's dismiss patch under the action's name. */
const gesture = (s: { t: T; user: Id<"users">; conv: Id<"conversations"> }, action: "closeSession" | "killSession") =>
  as(s.t, s.user).mutation(api.dispatch.dispatch, { action, args: [String(s.conv)], patches: { conversations: { [String(s.conv)]: { inbox_dismissed_at: Date.now() } } } } as any);
const listedSuggestions = async (t: T, user: Id<"users">) =>
  (await t.withIdentity({ subject: `${String(user)}|test` }).query(api.sessionDecisions.listForUser, {})).filter((d: any) => d.status === "suggested");
const settle = (t: T, conv: Id<"conversations">) => t.action(internal.idleSummary.generateIdleSummary, { conversation_id: conv });
const suggestions = (t: T, conv: Id<"conversations">) =>
  t.run(async (ctx) => (await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q) => q.eq("conversation_id", conv).eq("status", "suggested")).collect()));
const addAssistantText = (t: T, conv: Id<"conversations">, content: string, at: number) =>
  t.run(async (ctx) => { await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content, timestamp: at, message_uuid: `m-${at}` } as any); });

describe("ask observer: pure parts", () => {
  test("refs map back to ids and unknown refs drop", () => {
    const input = {
      tail: [{ ref: "m1", id: "msg_a", role: "assistant" as const, content: "x", at: 1 }],
      suggested: [{ ref: "s1", id: "sd_open", question: "q", state: "open" as const }, { ref: "s2", id: "sd_gone", question: "q", state: "dismissed" as const }],
    };
    const many = Array.from({ length: 9 }, (_, i) => ({ question: `Pick option ${i} for the deploy`, evidence: ["m1", "m9"] }));
    const pass = parseObserverReply({ suggestions: [{ question: "no evidence", evidence: ["m7"] }, ...many], handled: ["s1", "s2", "s9"] }, input);
    expect(pass.suggestions).toHaveLength(OBSERVER_MAX_SUGGESTIONS * 2);
    expect(pass.suggestions[0]).toEqual({ question: "Pick option 0 for the deploy", evidence: ["msg_a"] });
    expect(pass.handled).toEqual(["sd_open"]);
    expect(parseObserverReply("nonsense", input)).toEqual({ suggestions: [], handled: [] });
  });

  test("fingerprints match rephrasings of one ask, not different asks", () => {
    expect(sameAsk(askFingerprint("Confirm whether to keep a backup of the sessions table"), askFingerprint("Confirm keeping a backup of the sessions table?"))).toBe(true);
    expect(sameAsk(askFingerprint("Confirm whether to keep a backup of the sessions table"), askFingerprint("Choose the deploy region"))).toBe(false);
  });

  test("the tail is bounded by characters and keeps the newest turns", () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ _id: `m${i}`, role: i % 2 ? "user" : "assistant", content: "y".repeat(1_400), timestamp: 1_000 - i }));
    const tail = shapeObserverTail(rows);
    expect(tail.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(OBSERVER_TAIL_CHARS);
    expect(tail.at(-1)!.id).toBe("m0");
    expect(tail[0].ref).toBe("m1");
  });

  test("the plan skips covered asks, caps open suggestions and resolves handled ones", () => {
    const open = (id: string, q: string, anchor = "x") => ({ _id: id as any, observer: { fingerprint: askFingerprint(q), evidence: [anchor], state: "open" as const, at: 1 } });
    const dismissed = { _id: "sd_d" as any, observer: { fingerprint: askFingerprint("Rotate the staging API key"), evidence: ["m_old"], state: "dismissed" as const, at: 1 } };
    const plan = planObserverWrites(
      {
        suggestions: [
          { question: "Rotate the staging API key now", evidence: ["m_new"] },
          { question: "Approve the schema migration plan", evidence: ["m2"] },
          { question: "Choose a retention period for logs", evidence: ["m_a1"] },
          { question: "Pick the cache eviction policy", evidence: ["m_a1"] },
          { question: "Choose a name for the new service", evidence: ["m3"] },
          { question: "Review the scaling of the queue workers", evidence: ["m4"] },
        ],
        handled: ["sd_1"],
      },
      [open("sd_1", "Decide on retries"), open("sd_2", "Set the log retention period", "m_a1"), dismissed],
      [{ question: "Approve the schema migration plan?" }],
    );
    expect(plan.resolve).toEqual(["sd_1"]);
    expect(plan.insert.map((s) => s.question)).toEqual(["Pick the cache eviction policy", "Choose a name for the new service"]);
  });
});

describe("ask observer: after the idle summary", () => {
  test("off by default: no model call, nothing written", async () => {
    const s = await setup();
    observerReply = { suggestions: [{ question: "Confirm keeping a backup of the sessions table", evidence: ["m1"] }], handled: [] };
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(0);
    expect(await suggestions(s.t, s.conv)).toHaveLength(0);
  });

  test("on: one cheap structured pass files silent suggestions with evidence", async () => {
    const s = await setup({ enabled: true });
    await s.t.run(async (ctx) => {
      await ctx.db.insert("session_decisions", { conversation_id: s.conv, session_id: "s-obs", user_id: s.user, question: "Pick the auth library", options: [{ label: "A" }], blocking: true, status: "answered", created_at: NOW - 55_000 } as any);
    });
    observerReply = {
      suggestions: [
        { question: "Confirm keeping a backup of the sessions table", evidence: ["m1"] },
        { question: "Pick the auth library", evidence: ["m1"] },
        { question: "Choose the cutover window", evidence: ["m3"] },
        { question: "Set the session timeout", evidence: ["m2"] },
        { question: "Approve deleting the legacy readers", evidence: ["m3"] },
      ],
      handled: [],
    };
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(1);
    expect(lastObserverBody.model).toBe(wireModel(CHEAP_MODEL));
    expect(lastObserverBody.max_tokens).toBe(800);
    expect(lastObserverBody.output_config.format.type).toBe("json_schema");
    expect(lastObserverBody.messages[0].content).toContain("[answered] Pick the auth library");
    expect(lastObserverBody.messages[0].content).toContain("should I keep a backup of the sessions table");

    const rows = await suggestions(s.t, s.conv);
    expect(rows.map((r) => r.question).sort()).toEqual(["Choose the cutover window", "Confirm keeping a backup of the sessions table", "Set the session timeout"]);
    const backup = rows.find((r) => r.question.startsWith("Confirm"))!;
    expect(backup).toMatchObject({ status: "suggested", silent: true, blocking: false, asked_user_ids: [], observer: { state: "open", evidence: [String(s.ask)] } });

    const silent = await s.t.run(async (ctx) => ({
      inbox: (await ctx.db.query("decision_inbox").collect()).length,
      notifications: (await ctx.db.query("notifications").collect()).length,
      pushes: (await ctx.db.query("push_outbox").collect()).length,
    }));
    expect(silent).toEqual({ inbox: 0, notifications: 0, pushes: 0 });
    const listed = await s.t.withIdentity({ subject: `${String(s.user)}|test` }).query(api.sessionDecisions.listForUser, {});
    expect(listed.filter((d: any) => d.status === "suggested")).toHaveLength(3);
    expect(listed.filter((d: any) => d.status === "suggested").every((d: any) => d.in_queue === false)).toBe(true);
  });

  test("no new assistant text: no second call", async () => {
    const s = await setup({ enabled: true });
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(1);
    await elapse(s.t, s.conv);
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(1);
    await s.t.run(async (ctx) => { await ctx.db.insert("messages", { conversation_id: s.conv, role: "user", content: "thanks", timestamp: NOW - 10_000 } as any); });
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(1);
    await addAssistantText(s.t, s.conv, "Also cleaned up the old cron.", NOW - 5_000);
    await elapse(s.t, s.conv);
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(2);
  });

  test("a dismissed suggestion's ask never comes back", async () => {
    const s = await setup({ enabled: true });
    observerReply = { suggestions: [{ question: "Confirm keeping a backup of the sessions table", evidence: ["m1"] }], handled: [] };
    await settle(s.t, s.conv);
    const [row] = await suggestions(s.t, s.conv);
    const stranger = await s.t.run(async (ctx) => ctx.db.insert("users", { name: "Eve" } as any));
    await s.t.withIdentity({ subject: `${String(stranger)}|test` }).mutation(api.dispatch.dispatch, { action: "dismissObserverSuggestion", args: [String(row._id)] } as any);
    expect((await suggestions(s.t, s.conv))[0].observer?.state).toBe("open");
    await s.t.withIdentity({ subject: `${String(s.user)}|test` }).mutation(api.dispatch.dispatch, { action: "dismissObserverSuggestion", args: [String(row._id)] } as any);
    expect((await suggestions(s.t, s.conv))[0].observer?.state).toBe("dismissed");

    await addAssistantText(s.t, s.conv, "Reminder: keep a backup of the sessions table, or delete it outright?", NOW - 5_000);
    observerReply = { suggestions: [{ question: "Confirm whether to keep a backup of the sessions table", evidence: ["m4"] }], handled: [] };
    await elapse(s.t, s.conv);
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(2);
    expect(await suggestions(s.t, s.conv)).toHaveLength(1);
    const listed = await s.t.withIdentity({ subject: `${String(s.user)}|test` }).query(api.sessionDecisions.listForUser, {});
    expect(listed.filter((d: any) => d.status === "suggested")).toHaveLength(0);
  });

  test("a later turn that handles the ask withdraws the suggestion", async () => {
    const s = await setup({ enabled: true });
    observerReply = { suggestions: [{ question: "Confirm keeping a backup of the sessions table", evidence: ["m1"] }], handled: [] };
    await settle(s.t, s.conv);
    await addAssistantText(s.t, s.conv, "You said to keep a backup, so I exported the sessions table before dropping it.", NOW - 5_000);
    observerReply = { suggestions: [], handled: ["s1"] };
    await elapse(s.t, s.conv);
    await settle(s.t, s.conv);
    expect(lastObserverBody.messages[0].content).toContain("s1 [open] Confirm keeping a backup of the sessions table");
    const [row] = await suggestions(s.t, s.conv);
    expect(row.observer?.state).toBe("resolved");
    expect(row.resolved_at).toBeDefined();
  });

  test("a teammate who can read the session gets no suggestions", async () => {
    const s = await setup({ enabled: true });
    const teammate = await s.t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW } as any);
      const mate = await ctx.db.insert("users", { name: "Grace", team_id: team, active_team_id: team } as any);
      for (const user_id of [s.user, mate]) await ctx.db.insert("team_memberships", { team_id: team, user_id, role: "member", joined_at: NOW } as any);
      await ctx.db.patch(s.conv, { team_id: team, is_private: false, team_visibility: "full" } as any);
      return mate;
    });
    observerReply = { suggestions: [{ question: "Confirm keeping a backup of the sessions table", evidence: ["m1"] }], handled: [] };
    await settle(s.t, s.conv);
    expect(await listedSuggestions(s.t, s.user)).toHaveLength(1);
    expect(await listedSuggestions(s.t, teammate)).toHaveLength(0);
  });

  test("switching it off closes the open suggestions", async () => {
    const s = await setup({ enabled: true });
    observerReply = { suggestions: [{ question: "Confirm keeping a backup of the sessions table", evidence: ["m1"] }], handled: [] };
    await settle(s.t, s.conv);
    await s.t.withIdentity({ subject: `${String(s.user)}|test` }).mutation(api.dispatch.dispatch, { action: "setAskObserverEnabled", args: [false] } as any);
    const [row] = await suggestions(s.t, s.conv);
    expect(row.observer?.state).toBe("resolved");
    expect(row.resolved_at).toBeDefined();
    expect(await listedSuggestions(s.t, s.user)).toHaveLength(0);
  });

  test("two settles at once make one model call", async () => {
    const s = await setup({ enabled: true });
    observerReply = { suggestions: [{ question: "Confirm keeping a backup of the sessions table", evidence: ["m1"] }], handled: [] };
    await Promise.all([settle(s.t, s.conv), settle(s.t, s.conv)]);
    expect(observerCalls).toBe(1);
    expect(await suggestions(s.t, s.conv)).toHaveLength(1);
  });

  test("a failed model call that cost nothing gives the claim back", async () => {
    const s = await setup({ enabled: true });
    observerReply = { suggestions: [ASK], handled: [] };
    // A budget with no room refuses the call before anything is sent.
    const budget = await s.t.run(async (ctx) =>
      ctx.db.insert("team_budgets", { workspace: `user:${s.user}`, cap_usd: 0.000001, month: budgetMonth(Date.now()), spent_usd: 0, held_usd: 0, by_purpose: { judge: 0, grouping: 0, call: 0 }, refused: 0, history: [], updated_at: NOW }),
    );
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(0);
    expect((await row(s.t, s.conv)).ask_observer_claimed_at).toBeUndefined();
    expect((await row(s.t, s.conv)).ask_observer_last_text_at).toBeUndefined();
    await s.t.run(async (ctx) => ctx.db.delete(budget));
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(1);
    expect(await suggestions(s.t, s.conv)).toHaveLength(1);
  });

  test("a refused pass leaves the daily passes unspent, and a paid one counts", async () => {
    const s = await setup({ enabled: true });
    const budget = await s.t.run(async (ctx) =>
      ctx.db.insert("team_budgets", { workspace: `user:${s.user}`, cap_usd: 0.000001, month: budgetMonth(Date.now()), spent_usd: 0, held_usd: 0, by_purpose: { judge: 0, grouping: 0, call: 0 }, refused: 0, history: [], updated_at: NOW }),
    );
    const used = () => s.t.run(async (ctx) => (await ctx.db.query("rate_limits").collect()).find((r) => r.endpoint === "askObserverPass")?.request_count);
    const refused = OBSERVER_DAILY_PASSES + 1;
    for (let i = 0; i < refused; i++) await settle(s.t, s.conv);
    // Every settle got as far as the budget, so none was stopped by the daily limit.
    expect((await s.t.run(async (ctx) => ctx.db.get(budget)))?.refused).toBe(refused);
    expect(observerCalls).toBe(0);
    expect(await used()).toBe(0);

    await s.t.run(async (ctx) => ctx.db.delete(budget));
    observerStop = "max_tokens";
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(1);
    expect(await used()).toBe(1);
  });

  test("a paid call that comes to nothing keeps the claim, so the interval holds", async () => {
    const s = await setup({ enabled: true });
    observerReply = { suggestions: [ASK], handled: [] };
    observerStop = "max_tokens";
    await settle(s.t, s.conv);
    expect((await row(s.t, s.conv)).ask_observer_claimed_at).toBeDefined();
    expect((await row(s.t, s.conv)).ask_observer_last_text_at).toBeUndefined();
    observerStop = "end_turn";
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(1);
    await elapse(s.t, s.conv);
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(2);
    expect(await suggestions(s.t, s.conv)).toHaveLength(1);
  });

  test("settles inside the interval leave one trailing run that reads the newest text", async () => {
    const s = await filed();
    await addAssistantText(s.t, s.conv, "Should the cutover run tonight?", NOW - 5_000);
    await settle(s.t, s.conv);
    await addAssistantText(s.t, s.conv, "Also: may I rotate the staging key?", NOW - 4_000);
    await settle(s.t, s.conv);
    await settle(s.t, s.conv);
    // A settle that read its input before the run was booked gets no claim.
    expect(await s.t.mutation(internal.idleSummary.claimAskObserver, { conversation_id: s.conv, last_text_at: NOW - 4_000 })).toBeNull();
    expect(observerCalls).toBe(1);
    const jobs = await scheduled(s.t, "observeAsksTrailing");
    expect(jobs).toHaveLength(1);
    const conv = await row(s.t, s.conv);
    expect(conv.ask_observer_trailing_at).toBe(conv.ask_observer_claimed_at! + OBSERVER_MIN_INTERVAL_MS);
    expect(Math.abs(jobs[0].scheduledTime - conv.ask_observer_trailing_at!)).toBeLessThan(1_000);

    await elapse(s.t, s.conv);
    observerReply = { suggestions: [{ question: "Approve rotating the staging key", evidence: ["m5"] }], handled: [] };
    await s.t.action(internal.modelCalls.observeAsksTrailing, { conversation_id: s.conv });
    expect(observerCalls).toBe(2);
    expect(lastObserverBody.messages[0].content).toContain("may I rotate the staging key");
    expect(await suggestions(s.t, s.conv)).toHaveLength(2);
    await s.t.action(internal.modelCalls.observeAsksTrailing, { conversation_id: s.conv });
    expect(observerCalls).toBe(2);
  });

  test("a kill or a completion closes the open suggestions", async () => {
    const ends = [
      (s: Awaited<ReturnType<typeof filed>>) => gesture(s, "killSession"),
      (s: Awaited<ReturnType<typeof filed>>) => as(s.t, s.user).mutation(api.conversations.killSession, { conversation_id: s.conv }),
      (s: Awaited<ReturnType<typeof filed>>) => as(s.t, s.user).mutation(api.conversations.markSessionCompleted, { conversation_id: s.conv }),
    ];
    for (const end of ends) {
      const s = await filed();
      await end(s);
      expect(await states(s)).toEqual(["resolved"]);
      expect(await listedSuggestions(s.t, s.user)).toHaveLength(0);
    }
  });

  test("a close leaves the suggestions open, whether it stops the agent or sets it aside", async () => {
    const closed = await filed();
    await gesture(closed, "closeSession");
    const stopped = await row(closed.t, closed.conv);
    expect(stopped.inbox_closed_at).toBe(stopped.inbox_dismissed_at);
    expect(await states(closed)).toEqual(["open"]);

    const busy = await filed();
    await busy.t.run(async (ctx) => {
      const now = Date.now();
      await ctx.db.insert("managed_sessions", { session_id: "s-obs", conversation_id: busy.conv, user_id: busy.user, pid: 1, started_at: now, last_heartbeat: now, agent_status: "working", agent_status_updated_at: now } as any);
    });
    await gesture(busy, "closeSession");
    const aside = await row(busy.t, busy.conv);
    expect(aside.inbox_stashed_at).toBeDefined();
    expect(aside.inbox_closed_at).toBeDefined();
    expect(aside.inbox_dismissed_at).toBeUndefined();
    expect(await states(busy)).toEqual(["open"]);
  });

  test("switching it off closes more than one batch", async () => {
    const s = await filed();
    await s.t.run(async (ctx) => {
      const [first] = await ctx.db.query("session_decisions").collect();
      const { _id, _creationTime, ...copy } = first;
      for (let i = 0; i < OBSERVER_CLOSE_BATCH; i++) await ctx.db.insert("session_decisions", copy);
    });
    await as(s.t, s.user).mutation(api.dispatch.dispatch, { action: "setAskObserverEnabled", args: [false] } as any);
    for (let i = 0; i < 100 && (await states(s)).includes("open"); i++) {
      await new Promise((r) => setTimeout(r, 5));
      await s.t.finishInProgressScheduledFunctions();
    }
    expect((await states(s)).filter((state) => state === "open")).toHaveLength(0);
  });

  test("past the daily limit there is no claim and no model call", async () => {
    const s = await setup({ enabled: true });
    const claim = async (last_text_at: number) => {
      await elapse(s.t, s.conv);
      return s.t.mutation(internal.idleSummary.claimAskObserver, { conversation_id: s.conv, last_text_at });
    };
    for (let i = 0; i < OBSERVER_DAILY_PASSES; i++) expect(await claim(NOW + i)).not.toBeNull();
    expect(await claim(NOW + OBSERVER_DAILY_PASSES)).toBeNull();
    await elapse(s.t, s.conv);
    await settle(s.t, s.conv);
    expect(observerCalls).toBe(0);
  });

  test("turning it on and off rides dispatch onto the person's row", async () => {
    const s = await setup();
    const as = s.t.withIdentity({ subject: `${String(s.user)}|test` });
    await as.mutation(api.dispatch.dispatch, { action: "setAskObserverEnabled", args: [true] } as any);
    expect((await s.t.run(async (ctx) => ctx.db.get(s.user)))?.ask_observer_enabled).toBe(true);
    await as.mutation(api.dispatch.dispatch, { action: "setAskObserverEnabled", args: [false] } as any);
    expect((await s.t.run(async (ctx) => ctx.db.get(s.user)))?.ask_observer_enabled).toBeUndefined();
  });
});
