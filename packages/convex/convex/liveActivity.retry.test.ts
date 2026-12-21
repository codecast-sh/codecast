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
  reportActivity,
  reportActivityEnded,
} from "./liveActivity";
import { parseRelayLiveActivity } from "./lib/pushRelay";
import { LIVE_ACTIVITY_END_LEASE_MS } from "./lib/liveActivityRefresh";

setDefaultTimeout(120_000);

const NOW = 1_800_000_000_000;
const TOKEN = "a".repeat(64);
const START_TOKEN = "b".repeat(64);
/** Past the longest jittered wait after a refusal with no Retry-After. */
const PAST_WAIT = LIVE_ACTIVITY_PUSH_INTERVAL_MS * 1.2 + 1;
const HANDLERS: Record<string, any> = {
  "liveActivity:recordLiveActivityFailure": recordLiveActivityFailure,
  "liveActivity:finishLiveActivitySend": finishLiveActivitySend,
  "liveActivity:clearDeadToken": clearDeadToken,
};
const ENV_KEYS = ["PUSH_RELAY_URL", "PUSH_RELAY_TOKEN", "PUSH_RELAY_FULL_CONTENT", "PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT", "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_AUTH_KEY"];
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
    const user = await ctx.db.insert("users", { name: "Sam", email: "sam@selfhost.dev", notifications_enabled: true } as any);
    const row = await ctx.db.insert("live_activities", {
      user_id: user,
      environment: "production",
      activity_id: "act1",
      activity_token: TOKEN,
      last_state_key: "S0",
      updated_at: NOW,
      ...options.row,
    } as any);
    if (options.quiet) return { user, row, session: null, conversation: null };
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
    return { user, row, session, conversation };
  });

  const scheduled: Array<{ delay: number; name: string; args: any }> = [];
  const scheduler = {
    runAfter: async (delay: number, fn: any, args: any) => void scheduled.push({ delay, name: getFunctionName(fn), args }),
  };
  const run = <T>(body: (ctx: any) => Promise<T>) => t.run((ctx) => body({ db: ctx.db, scheduler }));
  const sends = () => scheduled.filter((job) => job.name === "liveActivity:push");
  const refreshes = () => scheduled.filter((job) => job.name === "liveActivity:refresh");
  /** A mutation the signed-in phone calls. */
  const phone = (mutation: any, args: Record<string, unknown>) => run((ctx) => mutation._handler(
    { ...ctx, auth: { getUserIdentity: async () => ({ subject: `${ids.user}|session` }) } },
    args,
  ));

  return {
    sends,
    refreshes,
    phone,
    row: () => t.run(async (ctx) => (await ctx.db.get(ids.row))!),
    refresh: () => run((ctx) => performLiveActivityRefresh(ctx, ids.user)),
    /** Run a queued send (the newest by default), as the scheduler would. */
    send: (index = -1) => (push as any)._handler(
      { runMutation: (fn: any, args: any) => run((ctx) => HANDLERS[getFunctionName(fn)]._handler(ctx, args)) },
      sends().at(index)!.args,
    ),
    /** Take the one session off the strip, or put it back. */
    hide: (hidden: boolean) => t.run((ctx) => ctx.db.patch(ids.conversation!, { inbox_killed_at: hidden ? Date.now() : undefined } as any)),
    /** Move the clock to the end of the current wait. */
    async waitOut(this: { row: () => Promise<any>; tick: (now: number) => Promise<void> }) {
      await this.tick((await this.row()).retry_after_at);
    },
    /** Move the clock, with the session's daemon still beating. */
    async tick(now: number, agentStatus?: string) {
      at(now);
      if (ids.session) {
        await t.run((ctx) => ctx.db.patch(ids.session!, {
          last_heartbeat: now,
          // A status has to have settled for a minute to read as more than working.
          ...(agentStatus ? { agent_status: agentStatus, agent_status_updated_at: now - 60_000 } : {}),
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
    const delay = w.refreshes().at(-1)!.delay;
    expect(delay).toBeGreaterThanOrEqual(1_800_000);
    expect(delay).toBeLessThanOrEqual(2_160_000);

    // A status write inside the wait sends nothing and spends no attempt.
    await w.tick(NOW + 60_000);
    expect(await w.refresh()).toEqual({ action: "wait" });
    expect(w.sends()).toHaveLength(1);

    await w.waitOut();
    expect(await w.refresh()).toEqual({ action: "end" });
    await w.send();
    expect(calls.map((call) => call.payload.aps.event)).toEqual(["end", "end"]);
    expect(parseRelayLiveActivity(calls[1], Date.now())).toHaveProperty("request");
    const row = await w.row();
    expect(row.pending_end).toBeUndefined();
    expect(row.retry_count).toBeUndefined();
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

    await w.waitOut();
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
    expect(w.refreshes().at(-1)!.delay).toBeGreaterThanOrEqual(LIVE_ACTIVITY_PUSH_INTERVAL_MS);
    expect(w.refreshes().at(-1)!.delay).toBeLessThan(PAST_WAIT);

    await w.waitOut();
    expect(await w.refresh()).toEqual({ action: "start" });
    await w.send();
    expect(calls.map((call) => call.payload.aps.event)).toEqual(["start", "start"]);
    expect((await w.row()).retry_count).toBeUndefined();
  });

  test("a send refused every time stops after the bound, until the picture changes", async () => {
    const calls = relayAnswers({ status: 503 });
    const w = await world();
    let result: unknown;
    for (let i = 0; i <= LIVE_ACTIVITY_MAX_SEND_ATTEMPTS + 1; i++) {
      await w.tick(NOW + i * PAST_WAIT);
      const queued = w.sends().length;
      result = await w.refresh();
      if (w.sends().length > queued) await w.send();
    }
    expect(calls).toHaveLength(LIVE_ACTIVITY_MAX_SEND_ATTEMPTS);
    expect(result).toEqual({ action: "none", reason: "retry_exhausted" });
    // The sweep that catches lingers and lost heartbeats keeps running.
    expect((await w.row()).refresh_due_at).toBeGreaterThan(Date.now());

    const spentKey = (await w.row()).retry_key;
    await w.tick(Date.now() + PAST_WAIT, "idle");
    expect(await w.refresh()).toEqual({ action: "update" });
    expect((await w.row()).retry_key).not.toBe(spentKey);
  });

  test("an end refused every time is dropped after the bound", async () => {
    const calls = relayAnswers({ status: 503 });
    const w = await world({ quiet: true });
    for (let i = 0; i <= LIVE_ACTIVITY_MAX_SEND_ATTEMPTS + 1; i++) {
      await w.tick(NOW + i * PAST_WAIT);
      const queued = w.sends().length;
      await w.refresh();
      if (w.sends().length > queued) await w.send();
    }
    expect(calls).toHaveLength(LIVE_ACTIVITY_MAX_SEND_ATTEMPTS);
    expect((await w.row()).pending_end).toBeUndefined();
  });

  const REPEATS: Array<[string, Answer]> = [
    ["relay 400", { status: 400 }],
    ["relay 401", { status: 401 }],
    ["relay 403", { status: 403 }],
    ["APNs 403", { status: 502, body: { ok: false, status: 502, apns_status: 403, reason: "InvalidProviderToken" } }],
  ];
  for (const [name, answer] of REPEATS) {
    test(`a ${name} is not retried, on update or end`, async () => {
      const calls = relayAnswers(answer);
      const w = await world();
      await w.refresh();
      await w.send();
      expect((await w.row()).activity_token).toBe(TOKEN);
      await w.tick(NOW + PAST_WAIT);
      expect(await w.refresh()).toEqual({ action: "none", reason: "retry_exhausted" });
      expect(w.sends()).toHaveLength(1);

      // A new picture is a new request, and is tried once.
      await w.hide(true);
      await w.tick(NOW + 2 * PAST_WAIT);
      expect(await w.refresh()).toEqual({ action: "end" });
      await w.send();
      expect((await w.row()).pending_end).toBeUndefined();
      await w.tick(NOW + 3 * PAST_WAIT);
      expect(await w.refresh()).toEqual({ action: "none" });
      expect(calls).toHaveLength(2);
    });
  }

  test("an urgent update stays urgent across a refusal", async () => {
    const calls = relayAnswers({ status: 200 }, { status: 503 }, { status: 200 });
    const w = await world();
    await w.refresh();
    await w.send();
    const shown = (await w.row()).last_status_key;

    await w.tick(NOW + PAST_WAIT, "idle");
    expect(await w.refresh()).toEqual({ action: "update" });
    await w.send();
    // The phone still has the old picture, and the row says so.
    expect((await w.row()).last_status_key).toBe(shown);

    await w.waitOut();
    expect(await w.refresh()).toEqual({ action: "update" });
    await w.send();
    expect(calls.map((call) => call.priority).slice(1)).toEqual([10, 10]);
  });

  test("retries from one shared refusal are spread out", async () => {
    const realRandom = Math.random;
    const delays: number[] = [];
    try {
      for (const roll of [0, 0.5]) {
        at(NOW);
        relayAnswers({ status: 429, retryAfter: 60 });
        const w = await world({ quiet: true });
        await w.refresh();
        Math.random = () => roll;
        await w.send();
        Math.random = realRandom;
        delays.push(w.refreshes().at(-1)!.delay);
      }
    } finally {
      Math.random = realRandom;
    }
    expect(delays).toEqual([60_000, 66_000]);
  });

  /** A bound strip whose end was just refused, on a phone that takes push-to-start. */
  async function refusedEnd(...answers: Answer[]) {
    const calls = relayAnswers(...answers);
    const w = await world({ row: { push_to_start_token: START_TOKEN } });
    await w.hide(true);
    expect(await w.refresh()).toEqual({ action: "end" });
    return { calls, w };
  }
  const sent = (calls: any[]) => calls.map((call) => `${call.payload.aps.event} ${call.token === TOKEN ? "old" : "start"}`);

  test("new work ends the old activity before it starts another", async () => {
    const { calls, w } = await refusedEnd({ status: 503 }, { status: 200 });
    await w.send();
    await w.hide(false);
    await w.waitOut();
    expect(await w.refresh()).toEqual({ action: "start" });
    await w.send(1);
    await w.send(2);
    expect(sent(calls)).toEqual(["end old", "end old", "start start"]);
    expect((await w.row()).pending_end).toBeUndefined();
  });

  test("an end refused after its replacement started is still delivered", async () => {
    const { calls, w } = await refusedEnd({ status: 200 }, { status: 503 }, { status: 200 });
    // The end is still in flight when the new start goes out and binds.
    await w.hide(false);
    expect(await w.refresh()).toEqual({ action: "start" });
    await w.send(1);
    await w.phone(reportActivity, { activity_id: "act2", token: "c".repeat(64), environment: "production" });
    await w.send(0);
    expect((await w.row()).pending_end).toMatchObject({ activity_id: "act1", attempts: 1 });

    await w.waitOut();
    expect(await w.refresh()).toEqual({ action: "end" });
    await w.send();
    expect(sent(calls)).toEqual(["start start", "end old", "end old"]);
    const row = await w.row();
    expect(row.pending_end).toBeUndefined();
    expect(row.activity_id).toBe("act2");
  });

  test("a late report of the replaced activity does not take the binding back", async () => {
    const { w } = await refusedEnd({ status: 503 }, { status: 200 });
    await w.send();
    await w.hide(false);
    await w.waitOut();
    await w.refresh();
    await w.phone(reportActivity, { activity_id: "act1", token: "d".repeat(64), environment: "production" });
    expect((await w.row()).activity_id).toBeUndefined();
    expect((await w.row()).pending_end).toMatchObject({ activity_id: "act1", token: "d".repeat(64) });

    await w.phone(reportActivity, { activity_id: "act2", token: "c".repeat(64), environment: "production" });
    expect((await w.row()).activity_id).toBe("act2");
    expect((await w.row()).pending_end).toBeDefined();
  });

  test("a new token for the replaced activity gets the end its old one can no longer report", async () => {
    const rotated = "d".repeat(64);
    const { calls, w } = await refusedEnd({ status: 200 }, { status: 503 }, { status: 200 });
    await w.hide(false);
    await w.refresh();
    await w.send(1);
    await w.phone(reportActivity, { activity_id: "act1", token: rotated, environment: "production" });
    // The end still in flight to the old token is refused, and no longer matches.
    await w.send(0);
    await w.refresh();
    expect(w.sends().at(-1)!.args).toMatchObject({ event: "end", token: rotated });
    await w.send();
    expect(calls.at(-1).token).toBe(rotated);
    expect((await w.row()).pending_end).toBeUndefined();
  });

  test("the same activity reported again takes its binding back and is ended", async () => {
    const { w } = await refusedEnd({ status: 503 });
    await w.send();
    await w.phone(reportActivity, { activity_id: "act1", token: TOKEN, environment: "production" });
    expect((await w.row()).activity_id).toBe("act1");
    expect((await w.row()).pending_end).toBeUndefined();
    await w.waitOut();
    expect(await w.refresh()).toEqual({ action: "end" });
  });

  test("an end still in flight is not sent twice", async () => {
    const w = await world({ quiet: true });
    expect(await w.refresh()).toEqual({ action: "end" });
    await w.tick(NOW + LIVE_ACTIVITY_END_LEASE_MS - 1);
    expect(await w.refresh()).toEqual({ action: "none" });
    expect(w.sends()).toHaveLength(1);
  });

  test("an end whose action died is sent again once the lease is over, by the refresh armed with it", async () => {
    const w = await world({ quiet: true });
    expect(await w.refresh()).toEqual({ action: "end" });
    // The push action never reported back. A wake-up waits at the lease.
    const armed = w.refreshes().filter((job) => job.delay >= LIVE_ACTIVITY_END_LEASE_MS);
    expect(armed.length).toBeGreaterThan(0);
    // The row names the armed job as the one that owns the next fire.
    expect((await w.row()).refresh_due_at).toBe(armed.at(-1)!.args.due);
    expect((await w.row()).pending_end?.in_flight_at).toBe(NOW);
    await w.tick(NOW + LIVE_ACTIVITY_END_LEASE_MS);
    expect(await w.refresh()).toEqual({ action: "end" });
    expect(w.sends()).toHaveLength(2);
    expect((await w.row()).pending_end?.in_flight_at).toBe(NOW + LIVE_ACTIVITY_END_LEASE_MS);
  });

  test("a due end and a new end in one refresh: the second waits, so a refusal of the first still finds its marker", async () => {
    const old = { token: "d".repeat(64), activity_id: "actOld", environment: "production", content_state: { version: 1, headline: "old", status: "idle", live: 0, waiting: 0, overflow: 0, sessions: [] }, attempts: 0 };
    const w = await world({ quiet: true, row: { pending_end: old } });
    expect(await w.refresh()).toEqual({ action: "end" });
    // Only the marker's end went out; the bound activity keeps its binding for the next round.
    expect(w.sends().map((job) => job.args.activity_id)).toEqual(["actOld"]);
    expect((await w.row()).activity_id).toBe("act1");
    expect((await w.row()).pending_end).toMatchObject({ activity_id: "actOld", in_flight_at: NOW });
    // The marker's end is refused: it is still the marker, so it is retried rather than dropped as superseded.
    relayAnswers({ status: 503 });
    await w.send();
    expect((await w.row()).pending_end).toMatchObject({ activity_id: "actOld", attempts: 1 });
    // Once it is delivered, the next refresh ends the bound activity.
    relayAnswers({ status: 200 });
    await w.waitOut();
    await w.refresh();
    await w.send();
    expect((await w.row()).pending_end).toBeUndefined();
    await w.refresh();
    expect(w.sends().map((job) => job.args.activity_id)).toEqual(["actOld", "actOld", "act1"]);
  });

  test("a refresh inside the lease arms the wake-up for what is left of it", async () => {
    const w = await world({ quiet: true });
    await w.refresh();
    await w.tick(NOW + 30_000);
    await w.refresh();
    // The wake-up armed for the lease is still the one pending.
    expect((await w.row()).refresh_due_at).toBe(NOW + LIVE_ACTIVITY_END_LEASE_MS);
  });

  test("the phone reporting the activity gone drops the pending end", async () => {
    relayAnswers({ status: 429 });
    const w = await world({ quiet: true });
    await w.refresh();
    await w.send();
    await w.phone(reportActivityEnded, { activity_id: "act1" });
    expect((await w.row()).pending_end).toBeUndefined();
    await w.tick(NOW + 60_000);
    expect(await w.refresh()).toEqual({ action: "none" });
    expect(w.sends()).toHaveLength(1);
  });

  test("an APNs server fault behind the relay keeps the token and is retried", async () => {
    relayAnswers({ status: 502, body: { ok: false, status: 502, apns_status: 500, reason: "InternalServerError" } });
    const w = await world();
    await w.refresh();
    expect(await w.send()).toMatchObject({ ok: false, status: 500, reason: "InternalServerError" });
    const row = await w.row();
    expect(row.activity_token).toBe(TOKEN);
    expect(row.retry_count).toBe(1);
  });

  test("a sandbox row under the relay is left alone, and said so once", async () => {
    const calls = relayAnswers({ status: 200 });
    const logged: unknown[] = [];
    console.error = (...args: unknown[]) => void logged.push(args);
    const w = await world({ row: { environment: "sandbox", push_to_start_token: START_TOKEN } });
    const before = await w.row();
    for (let i = 0; i < 3; i++) {
      await w.tick(NOW + i * 60_000);
      expect(await w.refresh()).toEqual({ action: "none", reason: "relay_sandbox" });
    }
    expect(await w.row()).toEqual({ ...before, relay_skip_logged: true });
    expect(logged).toHaveLength(1);
    expect(w.sends()).toHaveLength(0);
    expect(w.refreshes()).toHaveLength(0);
    expect(calls).toHaveLength(0);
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
