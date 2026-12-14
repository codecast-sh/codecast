// A push relay refuses routinely, and the refresh has already recorded the send.
// Real schema and real handlers; the scheduler is captured so each retry runs
// when the test says so.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { getFunctionName } from "convex/server";
import { LIVE_ACTIVITY_PUSH_INTERVAL_MS } from "@codecast/shared/contracts";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import {
  LIVE_ACTIVITY_MAX_SEND_ATTEMPTS,
  clearDeadToken,
  finishLiveActivitySend,
  performLiveActivityRefresh,
  push,
  recordLiveActivityFailure,
  reportActivityEnded,
} from "./liveActivity";
import { parseRelayLiveActivity } from "./lib/pushRelay";

setDefaultTimeout(120_000);

const NOW = 1_800_000_000_000;
const TOKEN = "a".repeat(64);
const HANDLERS: Record<string, any> = {
  "liveActivity:recordLiveActivityFailure": recordLiveActivityFailure,
  "liveActivity:finishLiveActivitySend": finishLiveActivitySend,
  "liveActivity:clearDeadToken": clearDeadToken,
};
const ENV_KEYS = ["PUSH_RELAY_URL", "PUSH_RELAY_TOKEN", "PUSH_RELAY_FULL_CONTENT", "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_AUTH_KEY"];
const realNow = Date.now;
const realFetch = globalThis.fetch;
const realError = console.error;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
  process.env.PUSH_RELAY_TOKEN = "relay-token";
  console.error = () => undefined;
  at(NOW);
});
afterEach(() => {
  Date.now = realNow;
  globalThis.fetch = realFetch;
  console.error = realError;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function at(now: number) {
  Date.now = () => now;
}

type Answer = { status: number; body?: unknown; retryAfter?: number };

/** The relay's answers in order, the last one repeating. */
function relayAnswers(...answers: Answer[]) {
  const calls: any[] = [];
  globalThis.fetch = (async (_url: unknown, init: any) => {
    calls.push(JSON.parse(init.body));
    const { status, body, retryAfter } = answers[Math.min(calls.length, answers.length) - 1];
    return new Response(JSON.stringify(body ?? (status === 200 ? { ok: true, status } : { error: "refused" })), {
      status,
      headers: retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) },
    });
  }) as any;
  return calls;
}

/** One user with a phone, and one working session unless `quiet`. */
async function world(options: { quiet?: boolean; row?: Record<string, unknown> } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Sam", email: "sam@selfhost.dev" } as any);
    const row = await ctx.db.insert("live_activities", {
      user_id: user,
      environment: "production",
      activity_id: "act1",
      activity_token: TOKEN,
      last_state_key: "S0",
      updated_at: NOW,
      ...options.row,
    } as any);
    if (options.quiet) return { user, row, session: null };
    const conversation = await ctx.db.insert("conversations", {
      user_id: user,
      session_id: "s1",
      title: "Fix the parser",
      agent_type: "claude_code",
      project_path: "/Users/sam/src/codecast",
      status: "active",
      message_count: 5,
      started_at: NOW,
      updated_at: NOW,
    } as any);
    const session = await ctx.db.insert("managed_sessions", {
      user_id: user,
      session_id: "s1",
      conversation_id: conversation,
      pid: 1,
      started_at: NOW,
      last_heartbeat: NOW,
      agent_status: "working",
      agent_status_updated_at: NOW,
    } as any);
    return { user, row, session };
  });

  const scheduled: Array<{ delay: number; name: string; args: any }> = [];
  const scheduler = {
    runAfter: async (delay: number, fn: any, args: any) => void scheduled.push({ delay, name: getFunctionName(fn), args }),
  };
  const run = <T>(body: (ctx: any) => Promise<T>) => t.run((ctx) => body({ db: ctx.db, scheduler }));
  const sends = () => scheduled.filter((job) => job.name === "liveActivity:push");
  const refreshes = () => scheduled.filter((job) => job.name === "liveActivity:refresh");

  return {
    run,
    sends,
    refreshes,
    user: ids.user,
    row: () => t.run(async (ctx) => (await ctx.db.get(ids.row))!),
    refresh: () => run((ctx) => performLiveActivityRefresh(ctx, ids.user)),
    /** Run the newest queued send, as the scheduler would. */
    send: () => (push as any)._handler(
      { runMutation: (fn: any, args: any) => run((ctx) => HANDLERS[getFunctionName(fn)]._handler(ctx, args)) },
      sends().at(-1)!.args,
    ),
    /** Move the clock, with the session's daemon still beating. */
    async tick(now: number, agentStatus?: string) {
      at(now);
      if (ids.session) {
        await t.run((ctx) => ctx.db.patch(ids.session!, {
          last_heartbeat: now,
          ...(agentStatus ? { agent_status: agentStatus, agent_status_updated_at: now } : {}),
        } as any));
      }
    },
  };
}

describe("a refused relay send", () => {
  test("a 429 on end waits out Retry-After and is then delivered", async () => {
    const calls = relayAnswers({ status: 429, retryAfter: 1800 }, { status: 200 });
    const w = await world({ quiet: true });
    expect(await w.refresh()).toEqual({ action: "end" });
    await w.send();
    expect((await w.row()).pending_end).toMatchObject({ token: TOKEN, activity_id: "act1" });
    expect(w.refreshes().at(-1)!.delay).toBe(1_800_000);

    // A status write inside the wait sends nothing and spends no attempt.
    await w.tick(NOW + 60_000);
    expect(await w.refresh()).toEqual({ action: "wait" });
    expect(w.sends()).toHaveLength(1);

    await w.tick(NOW + 1_800_000);
    expect(await w.refresh()).toEqual({ action: "end" });
    await w.send();
    expect(calls.map((call) => call.payload.aps.event)).toEqual(["end", "end"]);
    expect(parseRelayLiveActivity(calls[1], Date.now())).toHaveProperty("request");
    const row = await w.row();
    expect(row.pending_end).toBeUndefined();
    expect(row.retry_count).toBeUndefined();
    expect(row.retry_after_at).toBeUndefined();
  });

  test("a 429 on update is resent on the next refresh", async () => {
    const calls = relayAnswers({ status: 429 }, { status: 200 });
    const w = await world();
    expect(await w.refresh()).toEqual({ action: "update" });
    const stateKey = (await w.row()).last_state_key;
    await w.send();
    const refused = await w.row();
    expect(refused.last_state_key).toBeUndefined();
    expect(refused.retry_count).toBe(1);
    // The row holds a digest, not a second copy of the token.
    expect(refused.retry_key).toMatch(/^[0-9a-f]{64}$/);

    await w.tick(NOW + LIVE_ACTIVITY_PUSH_INTERVAL_MS);
    expect(await w.refresh()).toEqual({ action: "update" });
    await w.send();
    expect(calls).toHaveLength(2);
    const sent = await w.row();
    expect(sent.last_state_key).toBe(stateKey);
    expect(sent.retry_count).toBeUndefined();
  });

  test("a refused start is sent again once the wait is over", async () => {
    const calls = relayAnswers({ status: 503, retryAfter: 5 }, { status: 200 });
    const w = await world({ row: { activity_id: undefined, activity_token: undefined, last_state_key: undefined, push_to_start_token: TOKEN } });
    expect(await w.refresh()).toEqual({ action: "start" });
    await w.send();
    // A Retry-After under the push interval waits out the interval.
    expect(w.refreshes().at(-1)!.delay).toBe(LIVE_ACTIVITY_PUSH_INTERVAL_MS);

    await w.tick(NOW + LIVE_ACTIVITY_PUSH_INTERVAL_MS);
    expect(await w.refresh()).toEqual({ action: "start" });
    await w.send();
    expect(calls.map((call) => call.payload.aps.event)).toEqual(["start", "start"]);
    expect((await w.row()).retry_count).toBeUndefined();
  });

  test("a 400 that will never pass stops after the bound, until the picture changes", async () => {
    const calls = relayAnswers({ status: 400 });
    const w = await world();
    let result: unknown;
    for (let i = 0; i <= LIVE_ACTIVITY_MAX_SEND_ATTEMPTS + 1; i++) {
      await w.tick(NOW + i * LIVE_ACTIVITY_PUSH_INTERVAL_MS);
      const queued = w.sends().length;
      result = await w.refresh();
      if (w.sends().length > queued) await w.send();
    }
    expect(calls).toHaveLength(LIVE_ACTIVITY_MAX_SEND_ATTEMPTS);
    expect(result).toEqual({ action: "none", reason: "retry_exhausted" });
    // The sweep that catches lingers and lost heartbeats keeps running.
    expect((await w.row()).refresh_due_at).toBeGreaterThan(Date.now());

    await w.tick(Date.now() + LIVE_ACTIVITY_PUSH_INTERVAL_MS, "idle");
    expect(await w.refresh()).toEqual({ action: "update" });
  });

  test("a permanently refused end is dropped after the bound", async () => {
    const calls = relayAnswers({ status: 400 });
    const w = await world({ quiet: true });
    for (let i = 0; i <= LIVE_ACTIVITY_MAX_SEND_ATTEMPTS + 1; i++) {
      await w.tick(NOW + i * LIVE_ACTIVITY_PUSH_INTERVAL_MS);
      const queued = w.sends().length;
      await w.refresh();
      if (w.sends().length > queued) await w.send();
    }
    expect(calls).toHaveLength(LIVE_ACTIVITY_MAX_SEND_ATTEMPTS);
    expect((await w.row()).pending_end).toBeUndefined();
  });

  test("an end still in flight is not sent twice", async () => {
    const w = await world({ quiet: true });
    expect(await w.refresh()).toEqual({ action: "end" });
    await w.tick(NOW + 60_000);
    expect(await w.refresh()).toEqual({ action: "none" });
    expect(w.sends()).toHaveLength(1);
  });

  test("the phone reporting the activity gone drops the pending end", async () => {
    relayAnswers({ status: 429 });
    const w = await world({ quiet: true });
    await w.refresh();
    await w.send();
    await w.run((ctx) => (reportActivityEnded as any)._handler(
      { ...ctx, auth: { getUserIdentity: async () => ({ subject: `${w.user}|session` }) } },
      { activity_id: "act1" },
    ));
    expect((await w.row()).pending_end).toBeUndefined();
    await w.tick(NOW + 60_000);
    expect(await w.refresh()).toEqual({ action: "none" });
    expect(w.sends()).toHaveLength(1);
  });

  test("an APNs refusal behind the relay keeps the token and is retried", async () => {
    relayAnswers({ status: 502, body: { ok: false, status: 502, apns_status: 403, reason: "InvalidProviderToken" } });
    const w = await world();
    await w.refresh();
    expect(await w.send()).toMatchObject({ ok: false, status: 403, reason: "InvalidProviderToken" });
    const row = await w.row();
    expect(row.activity_token).toBe(TOKEN);
    expect(row.retry_count).toBe(1);
  });

  test("a sandbox token is never relayed, so an end leaves nothing to retry", async () => {
    const calls = relayAnswers({ status: 200 });
    const w = await world({ quiet: true, row: { environment: "sandbox" } });
    expect(await w.refresh()).toEqual({ action: "end" });
    await w.send();
    expect(calls).toHaveLength(0);
    expect((await w.row()).pending_end).toBeUndefined();
  });

  test("a direct APNs failure records nothing, as before", async () => {
    delete process.env.PUSH_RELAY_URL;
    const w = await world({ quiet: true });
    expect(await w.refresh()).toEqual({ action: "end" });
    // No APNs key on this deployment, so the direct send fails.
    expect(await w.send()).toMatchObject({ ok: false, status: 0 });
    const row = await w.row();
    expect(row.pending_end).toBeUndefined();
    expect(row.retry_count).toBeUndefined();
    expect(row.retry_after_at).toBeUndefined();
  });
});
