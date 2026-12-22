import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { httpRouter } from "convex/server";
import { hashToken } from "@platform/auth/convex";
import {
  deriveLiveActivityState,
  LIVE_ACTIVITY_ATTRIBUTES_TYPE,
  LIVE_ACTIVITY_DETAIL_LIMIT,
  LIVE_ACTIVITY_DISPLAYED_SESSIONS,
  LIVE_ACTIVITY_TITLE_LIMIT,
} from "@codecast/shared/contracts";
import schema from "../schema";
import { internal } from "../_generated/api";
import { allModules } from "../testModules.testkit";
import { APNS_LIVE_ACTIVITY_TOPIC } from "../apns";
import { buildLiveActivityPayload, stripLiveActivityContentState } from "../liveActivity";
import { liveActivitySessionOf } from "./liveActivitySessions";
import { sha256Hex } from "./hash";
import {
  LIVE_ACTIVITY_RELAY_LIMITS,
  LIVE_ACTIVITY_RELAY_MAX_BODY_BYTES,
  PUSH_RELAY_LIVE_ACTIVITY_PATH,
  PUSH_RELAY_LIMITS,
  buildRelayLiveActivityPayload,
  parseRelayLiveActivity,
  sendLiveActivityThroughRelay,
  stampRelayLiveActivity,
  type LiveActivityRelayRequest,
} from "./pushRelay";
import { registerPushRelayRoutes } from "./pushRelayRoutes";

setDefaultTimeout(120_000);

const router = httpRouter();
registerPushRelayRoutes(router);
const modules = { ...allModules, "./http.ts": async () => ({ default: router }) };
const ACCOUNT_TOKEN = "r".repeat(64);
const RELAY_TOKEN = "s".repeat(64);
const NOW = 1_800_000_000_000;
const ENV_KEYS = ["PUSH_RELAY_URL", "PUSH_RELAY_TOKEN", "PUSH_RELAY_FULL_CONTENT", "PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT", "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_AUTH_KEY", "APNS_ENV"];

let pem: string;
beforeAll(async () => {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)).toString("base64");
  pem = ["-----BEGIN PRIVATE KEY-----", pkcs8, "-----END PRIVATE KEY-----"].join("\n");
});

const realFetch = globalThis.fetch;
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.APNS_KEY_ID = "KEYID12345";
  process.env.APNS_TEAM_ID = "TEAMID1234";
  process.env.APNS_AUTH_KEY = pem;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function contentState(now = NOW) {
  return deriveLiveActivityState([{
    id: "conv1",
    title: "Fix the parser",
    detail: "A session detail",
    agent: "claude",
    project: "codecast",
    status: "working",
    startedAt: now - 60_000,
    updatedAt: now - 1_000,
  }], now);
}

function wire(event: "start" | "update" | "end" = "start", now = NOW): LiveActivityRelayRequest {
  return {
    token: "a".repeat(64),
    priority: event === "update" ? 5 : 10,
    payload: buildLiveActivityPayload({ event, content_state: contentState(now), urgent: event !== "update", now }),
  };
}

const refused = (body: unknown) => (parseRelayLiveActivity(body, NOW) as { error?: string }).error;

function withState(patch: Record<string, unknown>): LiveActivityRelayRequest {
  const request = wire();
  request.payload.aps["content-state"] = { ...contentState(), ...patch };
  return request;
}

function withSession(patch: Record<string, unknown>): LiveActivityRelayRequest {
  const request = wire();
  const state = contentState();
  state.sessions[0] = { ...state.sessions[0], ...patch } as any;
  request.payload.aps["content-state"] = state;
  return request;
}

type Sent = { url: string; headers: Record<string, string>; body: any };
function captureFetch(): Sent[] {
  const sent: Sent[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    sent.push({ url: String(url), headers: { ...(init?.headers ?? {}) }, body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).startsWith("https://convex.codecast.sh")) {
      return new Response(JSON.stringify({ ok: true, status: 200 }), { status: 200 });
    }
    return new Response(null, { status: 200 });
  }) as any;
  return sent;
}

async function setup(options: { relayEnabled?: boolean } = {}) {
  const t = convexTest(schema, modules);
  const user = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", {
      name: "Sam",
      email: "sam@selfhost.dev",
      ...(options.relayEnabled === false ? {} : { push_relay_enabled: true }),
    } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(ACCOUNT_TOKEN), name: "push relay", created_at: 1, last_used_at: 1 } as any);
    return user;
  });
  const relay = (body: unknown, token: string | null = ACCOUNT_TOKEN, ip = "203.0.113.9") => t.fetch(PUSH_RELAY_LIVE_ACTIVITY_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": ip, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { t, user, relay };
}

describe("Live Activity relay input", () => {
  test("accepts exactly the start, update and end payloads the sender builds", () => {
    for (const event of ["start", "update", "end"] as const) {
      expect(parseRelayLiveActivity(wire(event), NOW), event).toHaveProperty("request");
    }
    expect(wire().payload.aps["attributes-type"]).toBe(LIVE_ACTIVITY_ATTRIBUTES_TYPE);
    // A session resumed after years keeps its own start time.
    const longAgo = new Date(NOW - 10 * 366 * 24 * 3600_000).toISOString();
    expect(parseRelayLiveActivity(withSession({ startedAt: longAgo, updatedAt: longAgo }), NOW)).toHaveProperty("request");
  });

  test("refuses envelope fields, destination selectors, bad tokens and priorities", () => {
    expect(refused(null)).toContain("object");
    expect(refused({})).toContain("required");
    for (const key of ["topic", "pushType", "environment", "host", "codecast_relay", "codecast_relay_account", "extra"]) {
      expect(refused({ ...wire(), [key]: "attacker" }), key).toContain("not accepted");
    }
    expect(refused({ ...wire(), token: "not-a-token" })).toContain("token");
    expect(refused({ ...wire(), token: "a".repeat(257) })).toContain("token");
    expect(refused({ ...wire(), priority: 1 })).toContain("priority");
    expect(refused({ ...wire(), priority: 5 })).toContain("10");
    expect(refused({ ...wire("end"), priority: 5 })).toContain("10");
    expect(refused({ ...wire(), payload: { ...wire().payload, extra: true } })).toContain("payload.extra");
    expect(refused({ ...wire(), payload: { aps: { ...wire().payload.aps, extra: true } } })).toContain("aps.extra");
    expect(refused({ ...wire(), payload: { aps: { ...wire().payload.aps, event: "ring" } } })).toContain("event");
  });

  test("validates every content-state field and refuses unknown or missing keys", () => {
    expect(refused(withState({ extra: true }))).toContain("not accepted");
    const missing = contentState() as any;
    delete missing.headline;
    expect(refused(withState({ headline: undefined }))).toContain("headline");
    expect(refused({ ...wire(), payload: { aps: { ...wire().payload.aps, "content-state": missing } } })).toContain("headline");
    const cases = [
      { version: 2 },
      { headline: "x".repeat(LIVE_ACTIVITY_TITLE_LIMIT + 1) },
      { headline: 7 },
      { detail: "x".repeat(LIVE_ACTIVITY_DETAIL_LIMIT + 1) },
      { detail: 7 },
      { status: "ringing" },
      { live: -1 },
      { live: 0, waiting: 1 },
      { waiting: 1.5 },
      { overflow: -1 },
      { sessions: {} },
      { sessions: Array.from({ length: LIVE_ACTIVITY_DISPLAYED_SESSIONS + 1 }, () => contentState().sessions[0]) },
      { updatedAt: "not-a-date" },
      { updatedAt: new Date(NOW - 301_000).toISOString() },
      { updatedAt: new Date(NOW + 301_000).toISOString() },
    ];
    for (const patch of cases) expect(refused(withState(patch)), JSON.stringify(patch)).toContain("content-state");
  });

  test("validates every session field, its lengths and its ISO dates", () => {
    expect(refused(withSession({ extra: true }))).toContain("not accepted");
    const cases = [
      { id: "x".repeat(129) },
      { title: "x".repeat(LIVE_ACTIVITY_TITLE_LIMIT + 1) },
      { detail: "x".repeat(LIVE_ACTIVITY_DETAIL_LIMIT + 1) },
      { detail: null },
      { agent: "x".repeat(65) },
      { project: "x".repeat(257) },
      { status: "idle" },
      { startedAt: "yesterday" },
      { startedAt: new Date(0).toISOString() },
      { updatedAt: new Date(NOW + 301_000).toISOString() },
    ];
    for (const patch of cases) expect(refused(withSession(patch)), JSON.stringify(patch)).toContain("sessions[0]");
    const missing = wire();
    const state = contentState() as any;
    delete state.sessions[0].agent;
    missing.payload.aps["content-state"] = state;
    expect(refused(missing)).toContain("agent is required");
  });

  test("validates start attributes and alert, and forbids them on updates", () => {
    const wrongType = wire();
    wrongType.payload.aps["attributes-type"] = "OtherAttributes";
    expect(refused(wrongType)).toContain("attributes-type");
    expect(refused({ ...wire(), payload: { aps: { ...wire().payload.aps, attributes: { extra: "x" } } } })).toContain("attributes");
    expect(refused({ ...wire(), payload: { aps: { ...wire().payload.aps, alert: { title: "Hi", body: "There", extra: true } } } })).toContain("alert.extra");
    expect(refused({ ...wire(), payload: { aps: { ...wire().payload.aps, alert: { title: "x".repeat(LIVE_ACTIVITY_TITLE_LIMIT + 1), body: "There" } } } })).toContain("alert.title");
    expect(refused({ ...wire(), payload: { aps: { ...wire().payload.aps, alert: { title: "Hi", body: "x".repeat(LIVE_ACTIVITY_DETAIL_LIMIT + 1) } } } })).toContain("alert.body");
    const missingAlert = wire();
    delete missingAlert.payload.aps.alert;
    expect(refused(missingAlert)).toContain("alert is required");
    expect(refused({ ...wire("update"), payload: { aps: { ...wire("update").payload.aps, alert: { title: "Hi", body: "There" } } } })).toContain("alert is not accepted");
    expect(refused({ ...wire("update"), payload: { aps: { ...wire("update").payload.aps, attributes: {} } } })).toContain("attributes is not accepted");
  });

  test("bounds APNs timestamps, dismissal and relevance", () => {
    for (const timestamp of [Math.floor(NOW / 1000) - 301, Math.floor(NOW / 1000) + 301, 1.5]) {
      expect(refused({ ...wire(), payload: { aps: { ...wire().payload.aps, timestamp } } })).toContain("timestamp");
    }
    expect(refused({ ...wire(), payload: { aps: { ...wire().payload.aps, "stale-date": Math.floor(NOW / 1000) - 1 } } })).toContain("stale-date");
    expect(refused({ ...wire(), payload: { aps: { ...wire().payload.aps, "stale-date": Math.floor(NOW / 1000) + 24 * 3600 + 1 } } })).toContain("stale-date");
    expect(refused({ ...wire(), payload: { aps: { ...wire().payload.aps, "relevance-score": 101 } } })).toContain("relevance-score");
    expect(refused({ ...wire("end"), payload: { aps: { ...wire("end").payload.aps, "dismissal-date": Math.floor(NOW / 1000) + 24 * 3600 + 1 } } })).toContain("dismissal-date");
    const missingDismissal = wire("end");
    delete missingDismissal.payload.aps["dismissal-date"];
    expect(refused(missingDismissal)).toContain("dismissal-date is required");
    expect(refused({ ...wire("update"), payload: { aps: { ...wire("update").payload.aps, "dismissal-date": Math.floor(NOW / 1000) } } })).toContain("dismissal-date is not accepted");
  });

  test("sender edge cases always produce a relay-valid payload in both content modes", () => {
    const old = NOW - 10 * 366 * 24 * 3600_000;
    const verdict = { state: "working", agentStatus: "working", activity: { isUnresponsive: false }, awaitingInput: false, lastMsg: null };
    const conversations = [
      { title: "", project_path: "/src/codecast", subtitle: "" },
      { title: "   ", project_path: "/src/   ", subtitle: "   " },
      { title: undefined, project_path: undefined, thread_state: "  \n " },
      { title: "x".repeat(5000), project_path: `/src/${"p".repeat(500)}`, subtitle: "y".repeat(5000) },
      // Three bytes a character: four such rows pass the relay's byte cap.
      { title: "漢".repeat(500), project_path: `/src/${"漢".repeat(500)}`, subtitle: "漢".repeat(500), agent_type: "a".repeat(100) },
    ];
    for (const [i, conv] of conversations.entries()) {
      const rows = [1, 2, 3, 4].map((n) =>
        liveActivitySessionOf({ _id: `conv${n}`.padEnd(200, "i"), _creationTime: old, ...conv }, verdict, old)!);
      for (const count of [1, 4]) {
        const full = deriveLiveActivityState(rows.slice(0, count), NOW);
        for (const stripped of [false, true]) {
          const state = stripped ? stripLiveActivityContentState(full) : full;
          for (const event of ["start", "update", "end"] as const) {
            const payload = buildRelayLiveActivityPayload({ event, content_state: state, urgent: event !== "update", now: NOW });
            const request = { token: "a".repeat(64), priority: event === "update" ? 5 as const : 10 as const, payload };
            const label = `conversation ${i}, ${count} rows, stripped=${stripped}, ${event}`;
            expect((parseRelayLiveActivity(request, NOW) as { error?: string }).error, label).toBeUndefined();
            const sent = payload.aps["content-state"] as ReturnType<typeof deriveLiveActivityState>;
            expect(sent.sessions.length + sent.overflow, label).toBe(count);
          }
        }
      }
    }
  });

  test("the 4096-byte limit applies to the stamped payload", () => {
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    const base = wire().payload;
    // Exactly 4096 bytes as built: it fits until the relay's stamp goes on.
    const pad = (n: number) => ({ ...base, pad: "x".repeat(n) });
    let n = 0;
    while (bytes(pad(n)) < 4096) n++;
    expect(bytes(pad(n))).toBe(4096);
    expect(stampRelayLiveActivity(pad(n), "acct")).toEqual({ error: "payload is too large" });
    const stamped = stampRelayLiveActivity(pad(n - 100), "acct") as { payload: Record<string, unknown> };
    expect(stamped.payload).toMatchObject({ codecast_relay: "codecast.sh", codecast_relay_account: "acct" });
    expect(bytes(stamped.payload)).toBeLessThanOrEqual(4096);
    // The sender's own target leaves room for a real account id's stamp.
    const sized = buildRelayLiveActivityPayload({ event: "update", content_state: contentState(), urgent: false, now: NOW });
    expect(stampRelayLiveActivity(sized, "k".repeat(32))).toHaveProperty("payload");
  });

  test("a hung relay is cut off for an end, never for a start", async () => {
    let signal: AbortSignal | undefined;
    globalThis.fetch = (async (_url: any, init: any) => {
      signal = init.signal;
      throw new DOMException("timed out", "TimeoutError");
    }) as any;
    const relay = { sendUrl: "", receiptsUrl: "", liveActivityUrl: "https://r.test/la", token: RELAY_TOKEN, fullContent: false, liveActivityFullContent: false };
    expect(await sendLiveActivityThroughRelay(relay, wire("end"))).toMatchObject({ ok: false, status: 0 });
    expect(signal).toBeInstanceOf(AbortSignal);
    // A start is never cut off: it may already have been delivered.
    expect(await sendLiveActivityThroughRelay(relay, wire("start"))).toMatchObject({ ok: false, status: 0 });
    expect(signal).toBeUndefined();
  });

  test("stripped multi-session detail does not repeat the project", () => {
    const rows = ["First", "Second"].map((title, index) => ({
      id: `conv${index}`,
      title,
      agent: "claude",
      project: "codecast",
      status: "working" as const,
      startedAt: NOW - 60_000 + index,
      updatedAt: NOW - 1_000,
    }));
    const stripped = stripLiveActivityContentState(deriveLiveActivityState(rows, NOW));
    expect(stripped.detail).toBe("codecast");
    expect(stripped.detail).not.toContain("codecast · codecast");
  });
});

describe("the Live Activity relay route", () => {
  test("requires a live account token and shares the unknown-token IP budget", async () => {
    const sent = captureFetch();
    const { relay } = await setup();
    expect((await relay(wire("start", Date.now()), null)).status).toBe(401);
    expect((await relay(wire("start", Date.now()), "z".repeat(64))).status).toBe(401);
    const statuses: number[] = [];
    for (let i = 0; i <= PUSH_RELAY_LIMITS.unknown_token_per_minute.max; i++) {
      statuses.push((await relay(wire("start", Date.now()), "z".repeat(64), "198.51.100.7")).status);
    }
    expect(statuses.slice(0, -1).every((status) => status === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    expect(sent).toHaveLength(0);
  });

  test("an account without relay enablement gets the same 403", async () => {
    const sent = captureFetch();
    const { t, user, relay } = await setup({ relayEnabled: false });
    expect((await relay(wire("start", Date.now()))).status).toBe(403);
    expect(sent).toHaveLength(0);
    await t.mutation(internal.pushReceipts.setPushRelayEnabled, { user_id: user, enabled: true });
    expect((await relay(wire("start", Date.now()))).status).toBe(200);
  });

  test("uses only the official production topic and stamps the sending account", async () => {
    process.env.APNS_ENV = "sandbox";
    const sent = captureFetch();
    const { user, relay } = await setup();
    for (const event of ["start", "update", "end"] as const) {
      const res = await relay(wire(event, Date.now()));
      expect(res.status, event).toBe(200);
      expect(await res.json()).toEqual({ ok: true, status: 200 });
    }
    expect(sent.map((row) => row.url)).toEqual([
      `https://api.push.apple.com/3/device/${"a".repeat(64)}`,
      `https://api.push.apple.com/3/device/${"a".repeat(64)}`,
      `https://api.push.apple.com/3/device/${"a".repeat(64)}`,
    ]);
    expect(sent.map((row) => row.headers["apns-priority"])).toEqual(["10", "5", "10"]);
    for (const row of sent) {
      expect(row.headers["apns-topic"]).toBe(APNS_LIVE_ACTIVITY_TOPIC);
      expect(row.headers["apns-push-type"]).toBe("liveactivity");
      expect(row.body.codecast_relay).toBe("codecast.sh");
      expect(row.body.codecast_relay_account).toBe(String(user));
      expect(row.body.aps["content-state"].codecast_relay_account).toBeUndefined();
    }
    expect(JSON.stringify(sent)).not.toContain(ACCOUNT_TOKEN);
  });

  test("returns APNs failures as 502 and records a hashed caller audit row", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ reason: "InvalidProviderToken" }), { status: 403, headers: { "apns-id": "apns-test-id" } })) as any;
    const { t, user, relay } = await setup();
    const res = await relay(wire("update", Date.now()));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false, status: 502, apns_status: 403, reason: "InvalidProviderToken", apns_id: "apns-test-id" });
    const rows = await t.run((ctx) => ctx.db.query("live_activity_relay_sends").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      owner_id: user,
      token_hash: await sha256Hex("a".repeat(64)),
      event: "update",
      apns_status: 403,
      apns_id: "apns-test-id",
    });
    expect(JSON.stringify(rows)).not.toContain("a".repeat(64));
  });

  test("send records expire with the ticket records", async () => {
    const { t, user } = await setup();
    const row = { owner_id: user, token_hash: "h", event: "end" as const, apns_status: 200 };
    await t.run(async (ctx) => {
      await ctx.db.insert("live_activity_relay_sends", { ...row, sent_at: Date.now() - 24 * 3600_000 - 1 });
      await ctx.db.insert("live_activity_relay_sends", { ...row, token_hash: "fresh", sent_at: Date.now() });
    });
    expect(await t.mutation(internal.pushReceipts.pruneRelayTickets, {})).toEqual({ deleted: 1 });
    const kept = await t.run((ctx) => ctx.db.query("live_activity_relay_sends").collect());
    expect(kept.map((send) => send.token_hash)).toEqual(["fresh"]);
  });

  test("destination selectors and a malformed content state never reach APNs", async () => {
    const sent = captureFetch();
    const { relay } = await setup();
    for (const patch of [{ topic: "attacker" }, { pushType: "voip" }, { environment: "sandbox" }, { host: "https://attacker.test" }]) {
      expect((await relay({ ...wire("start", Date.now()), ...patch })).status).toBe(400);
    }
    expect((await relay(withState({ extra: true }))).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  test("per-account minute and hour refusals return Retry-After without spending global budgets", async () => {
    const sent = captureFetch();
    const { t, user, relay } = await setup();
    for (const [key, limit] of [
      [`live-activity-relay-min:${user}`, LIVE_ACTIVITY_RELAY_LIMITS.updates_per_minute],
      [`live-activity-relay-hour:${user}`, LIVE_ACTIVITY_RELAY_LIMITS.updates_per_hour],
    ] as const) {
      await t.run((ctx) => ctx.db.insert("ip_rate_limits", { key, count: limit.max, window_start: Date.now() }));
      const res = await relay(wire("start", Date.now()));
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    }
    const globals = await t.run((ctx) => ctx.db.query("ip_rate_limits").collect());
    expect(globals.filter((row) => row.key.includes("global"))).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  test("global refusals are atomic across all four counters", async () => {
    const sent = captureFetch();
    const { t, relay } = await setup();
    const counts = () => t.run(async (ctx) => Object.fromEntries((await ctx.db.query("ip_rate_limits").collect()).map((row) => [row.key, row.count])));
    for (const [key, limit] of [
      ["live-activity-relay-global-min", LIVE_ACTIVITY_RELAY_LIMITS.global_updates_per_minute],
      ["live-activity-relay-global-hour", LIVE_ACTIVITY_RELAY_LIMITS.global_updates_per_hour],
    ] as const) {
      await t.run((ctx) => ctx.db.insert("ip_rate_limits", { key, count: limit.max, window_start: Date.now() }));
      const before = await counts();
      const res = await relay(wire("start", Date.now()));
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await counts()).toEqual(before);
    }
    expect(sent).toHaveLength(0);
  });

  test("cancels a chunked body at the Live Activity byte cap", async () => {
    const sent = captureFetch();
    const { t } = await setup();
    let cancelled = false;
    let overflowSent = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"token":'));
      },
      pull(controller) {
        if (overflowSent) return;
        overflowSent = true;
        controller.enqueue(new Uint8Array(LIVE_ACTIVITY_RELAY_MAX_BODY_BYTES).fill(120));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await t.fetch(PUSH_RELAY_LIVE_ACTIVITY_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ACCOUNT_TOKEN}` },
      body: stream,
      duplex: "half",
    } as any);
    expect(res.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(sent).toHaveLength(0);
  });
});

describe("the Live Activity relay sender", () => {
  const args = (user: any, now = Date.now()) => ({
    user_id: user,
    event: "start" as const,
    token: "b".repeat(64),
    environment: "production" as const,
    content_state: contentState(now),
    urgent: true,
    now,
  });

  test("uses APNs unless both relay variables are set", async () => {
    const sent = captureFetch();
    const { t, user } = await setup();
    await t.action(internal.liveActivity.push, { ...args(user), environment: "sandbox" as const });
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    await t.action(internal.liveActivity.push, { ...args(user), environment: "sandbox" as const });
    process.env.PUSH_RELAY_TOKEN = RELAY_TOKEN;
    await t.action(internal.liveActivity.push, args(user));
    expect(sent.map((row) => new URL(row.url).host)).toEqual(["api.sandbox.push.apple.com", "api.sandbox.push.apple.com", "convex.codecast.sh"]);
    expect(sent[2].url).toBe(`https://convex.codecast.sh${PUSH_RELAY_LIVE_ACTIVITY_PATH}`);
    expect(sent[2].headers.Authorization).toBe(`Bearer ${RELAY_TOKEN}`);
    expect(sent[2].body.topic).toBeUndefined();
    expect(sent[2].body.environment).toBeUndefined();
    expect(parseRelayLiveActivity(sent[2].body)).toHaveProperty("request");
  });

  test("skips a sandbox token without sending, retrying or clearing it", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = RELAY_TOKEN;
    const sent = captureFetch();
    const { t, user } = await setup();
    await t.run((ctx) => ctx.db.insert("live_activities", { user_id: user, push_to_start_token: "b".repeat(64), environment: "sandbox", updated_at: Date.now() }));
    const errors: string[] = [];
    const realError = console.error;
    console.error = (...args: any[]) => void errors.push(args.join(" "));
    try {
      const result = await t.action(internal.liveActivity.push, { ...args(user), environment: "sandbox" as const });
      expect(result).toMatchObject({ ok: false, status: 0 });
    } finally {
      console.error = realError;
    }
    expect(errors).toHaveLength(1);
    expect(sent).toHaveLength(0);
    const row = await t.run((ctx) => ctx.db.query("live_activities").first());
    expect(row?.push_to_start_token).toBe("b".repeat(64));
    expect(row?.retry_count).toBeUndefined();
  });

  test("strips at send by default and keeps full content only with the opt-in", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = RELAY_TOKEN;
    const sent = captureFetch();
    const { t, user } = await setup();
    const fullAlert = { title: "Fix the parser", body: "A session detail" };
    await t.action(internal.liveActivity.push, { ...args(user), alert: fullAlert });
    const stripped = sent[0].body.payload.aps;
    expect(stripped["content-state"].headline).toBe("codecast");
    expect(stripped["content-state"].sessions[0].title).toBe("codecast");
    expect(stripped.alert.title).toBe("codecast");
    expect(JSON.stringify(stripped)).not.toContain("Fix the parser");
    expect(JSON.stringify(stripped)).not.toContain("A session detail");
    expect(parseRelayLiveActivity(sent[0].body)).toHaveProperty("request");

    // The push opt-in does not reach the Lock Screen.
    process.env.PUSH_RELAY_FULL_CONTENT = "1";
    await t.action(internal.liveActivity.push, { ...args(user), alert: fullAlert });
    expect(JSON.stringify(sent[1].body)).not.toContain("Fix the parser");
    delete process.env.PUSH_RELAY_FULL_CONTENT;

    process.env.PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT = "1";
    await t.action(internal.liveActivity.push, { ...args(user), alert: fullAlert });
    expect(sent[2].body.payload.aps["content-state"].headline).toBe("Fix the parser");
    expect(sent[2].body.payload.aps["content-state"].sessions[0].detail).toBe("A session detail");
    expect(sent[2].body.payload.aps.alert).toEqual(fullAlert);
    expect(parseRelayLiveActivity(sent[2].body)).toHaveProperty("request");
  });

  test("a relayed dead-token answer keeps the existing token cleanup", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = RELAY_TOKEN;
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false, status: 502, apns_status: 400, reason: "BadDeviceToken" }), { status: 502 })) as any;
    const { t, user } = await setup();
    await t.run((ctx) => ctx.db.insert("live_activities", { user_id: user, push_to_start_token: "b".repeat(64), environment: "production", updated_at: Date.now() }));
    const realError = console.error;
    console.error = () => undefined;
    try {
      await t.action(internal.liveActivity.push, args(user));
    } finally {
      console.error = realError;
    }
    const row = await t.run((ctx) => ctx.db.query("live_activities").first());
    expect((await t.run((ctx) => ctx.db.get(row!._id)))?.push_to_start_token).toBeUndefined();
  });
});
