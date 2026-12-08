// The push relay, both sides. The relay (codecast.sh) takes a batch of Expo
// pushes only with a live codecast.sh API token, refuses anything but plain
// Expo pushes, spends from a per-account budget and forwards to Expo with its
// own access token. The sender (a self-hosted deployment) posts there only
// when PUSH_RELAY_URL and PUSH_RELAY_TOKEN are set, strips the push unless it
// opted into full content, and never sends a Live Activity or CallKit ring
// through it.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { httpRouter } from "convex/server";
import { hashToken } from "@platform/auth/convex";
import schema from "../schema";
import { internal } from "../_generated/api";
import { allModules } from "../testModules.testkit";
import {
  PUSH_RELAY_LIMITS,
  PUSH_RELAY_MAX_MESSAGES,
  PUSH_RELAY_RECEIPTS_PATH,
  PUSH_RELAY_SEND_PATH,
  expoPushHeaders,
  parseRelayMessages,
  parseRelayReceiptIds,
  pushRelayConfig,
} from "./pushRelay";
import { registerPushRelayRoutes } from "./pushRelayRoutes";

setDefaultTimeout(120_000);

const router = httpRouter();
registerPushRelayRoutes(router);
const modules = { ...allModules, "./http.ts": async () => ({ default: router }) };

const ACCOUNT_TOKEN = "r".repeat(64);
const RELAY_TOKEN = "s".repeat(64);
// Built at runtime: push protection reads credential-shaped literals.
const EXPO_TOKEN = ["expo", "access", "x".repeat(24)].join("-");
const PUSH_TOKEN = "ExponentPushToken[abcDEF123]";
const ENV_KEYS = ["EXPO_ACCESS_TOKEN", "PUSH_RELAY_URL", "PUSH_RELAY_TOKEN", "PUSH_RELAY_FULL_CONTENT", "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_AUTH_KEY"];

const realFetch = globalThis.fetch;
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

type Sent = { url: string; headers: Record<string, string>; body: any };

/** Records every outbound request and answers like Expo (or a relay passing Expo's answer on). */
function captureFetch(): Sent[] {
  const sent: Sent[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    sent.push({ url: String(url), headers: { ...(init?.headers ?? {}) }, body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).includes("getReceipts") || String(url).includes("/receipts")) {
      return new Response(JSON.stringify({ data: { "ticket-1": { status: "ok" } } }));
    }
    return new Response(JSON.stringify({ data: [{ status: "ok", id: `ticket-${sent.length}` }] }));
  }) as any;
  return sent;
}

const push = (over: Record<string, unknown> = {}) => ({ to: PUSH_TOKEN, title: "Hi", body: "There", data: { type: "session_idle" }, priority: "high", ...over });

async function setup() {
  const t = convexTest(schema, modules);
  const user = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Sam", email: "sam@selfhost.dev", push_token: PUSH_TOKEN } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(ACCOUNT_TOKEN), name: "push relay", created_at: 1, last_used_at: 1 } as any);
    return user;
  });
  const relay = (path: string, body: unknown, token: string | null = ACCOUNT_TOKEN, ip = "203.0.113.9") =>
    t.fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": ip, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  return { t, user, relay };
}

describe("relay input", () => {
  test("takes a batch of plain Expo pushes and nothing else", () => {
    expect(parseRelayMessages({ messages: [push(), push({ ttl: 45, sound: "huddle-ring.caf", categoryId: "huddle_ring", interruptionLevel: "time-sensitive", badge: 3, mutableContent: true, subtitle: "#t", channelId: "chat" })] })).toHaveProperty("messages");
    const refused = (body: unknown) => (parseRelayMessages(body) as { error?: string }).error;
    expect(refused({})).toContain("non-empty");
    expect(refused({ messages: [] })).toContain("non-empty");
    expect(refused({ messages: Array.from({ length: PUSH_RELAY_MAX_MESSAGES + 1 }, () => push()) })).toContain("at most");
    expect(refused({ messages: [push({ to: "not-a-token" })] })).toContain(".to");
    expect(refused({ messages: [push({ to: [PUSH_TOKEN, PUSH_TOKEN] })] })).toContain(".to");
    expect(refused({ messages: [push({ to: "fcm-raw-device-token" })] })).toContain(".to");
    expect(refused({ messages: [push({ _contentAvailable: true })] })).toContain("not accepted");
    expect(refused({ messages: [push({ interruptionLevel: "critical" })] })).toContain("interruptionLevel");
    expect(refused({ messages: [push({ data: ["x"] })] })).toContain("data");
    expect(refused({ messages: [push({ ttl: -1 })] })).toContain("ttl");
    expect(refused({ messages: [push({ data: { blob: "x".repeat(5000) } })] })).toContain("bytes");
  });

  test("takes ticket ids for receipts and nothing else", () => {
    expect(parseRelayReceiptIds({ ids: ["0a1b2c3d-aaaa-bbbb-cccc-1234567890ab"] })).toEqual({ ids: ["0a1b2c3d-aaaa-bbbb-cccc-1234567890ab"] });
    expect(parseRelayReceiptIds({ ids: [] })).toHaveProperty("error");
    expect(parseRelayReceiptIds({ ids: ["../x"] })).toHaveProperty("error");
    expect(parseRelayReceiptIds({ ids: Array.from({ length: 1001 }, (_, i) => `id-${i}`) })).toHaveProperty("error");
  });

  test("the sender needs both variables, and the access token header appears only when set", () => {
    expect(pushRelayConfig({})).toBeNull();
    expect(pushRelayConfig({ PUSH_RELAY_URL: "https://convex.codecast.sh" })).toBeNull();
    expect(pushRelayConfig({ PUSH_RELAY_URL: "https://convex.codecast.sh/", PUSH_RELAY_TOKEN: RELAY_TOKEN })).toEqual({
      sendUrl: `https://convex.codecast.sh${PUSH_RELAY_SEND_PATH}`,
      receiptsUrl: `https://convex.codecast.sh${PUSH_RELAY_RECEIPTS_PATH}`,
      token: RELAY_TOKEN,
      fullContent: false,
    });
    expect(pushRelayConfig({ PUSH_RELAY_URL: "https://r.test", PUSH_RELAY_TOKEN: RELAY_TOKEN, PUSH_RELAY_FULL_CONTENT: "1" })?.fullContent).toBe(true);
    expect(expoPushHeaders({}).Authorization).toBeUndefined();
    expect(expoPushHeaders({ EXPO_ACCESS_TOKEN: EXPO_TOKEN }).Authorization).toBe(`Bearer ${EXPO_TOKEN}`);
  });
});

describe("the relay route", () => {
  test("refuses a request without a live codecast.sh API token, before Expo hears of it", async () => {
    const sent = captureFetch();
    const { relay } = await setup();
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] }, null)).status).toBe(401);
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] }, "z".repeat(64))).status).toBe(401);
    expect((await relay(PUSH_RELAY_RECEIPTS_PATH, { ids: ["ticket-1"] }, null)).status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  test("an address that keeps presenting unknown tokens is cut off", async () => {
    captureFetch();
    const { relay } = await setup();
    const statuses: number[] = [];
    for (let i = 0; i <= PUSH_RELAY_LIMITS.unknown_token_per_minute.max; i++) {
      statuses.push((await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] }, "z".repeat(64), "198.51.100.7")).status);
    }
    expect(statuses.slice(0, -1).every((s) => s === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  test("refuses a bad batch without forwarding any of it", async () => {
    const sent = captureFetch();
    const { relay } = await setup();
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push(), push({ to: "nope" })] })).status).toBe(400);
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: Array.from({ length: PUSH_RELAY_MAX_MESSAGES + 1 }, () => push()) })).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  test("forwards the batch to Expo with codecast.sh's access token and returns Expo's tickets", async () => {
    process.env.EXPO_ACCESS_TOKEN = EXPO_TOKEN;
    const sent = captureFetch();
    const { relay } = await setup();
    const res = await relay(PUSH_RELAY_SEND_PATH, { messages: [push(), push({ title: "Two" })] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [{ status: "ok", id: "ticket-1" }] });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://exp.host/--/api/v2/push/send");
    expect(sent[0].headers.Authorization).toBe(`Bearer ${EXPO_TOKEN}`);
    expect(sent[0].body).toEqual([push(), push({ title: "Two" })]);
    expect(JSON.stringify(sent[0])).not.toContain(ACCOUNT_TOKEN);
  });

  test("forwards without an Authorization header while codecast.sh has no access token", async () => {
    const sent = captureFetch();
    const { relay } = await setup();
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] })).status).toBe(200);
    expect(sent[0].headers.Authorization).toBeUndefined();
  });

  test("relays receipts for the ticket ids it is given", async () => {
    process.env.EXPO_ACCESS_TOKEN = EXPO_TOKEN;
    const sent = captureFetch();
    const { relay } = await setup();
    const res = await relay(PUSH_RELAY_RECEIPTS_PATH, { ids: ["ticket-1"] });
    expect(await res.json()).toEqual({ data: { "ticket-1": { status: "ok" } } });
    expect(sent[0].url).toBe("https://exp.host/--/api/v2/push/getReceipts");
    expect(sent[0].headers.Authorization).toBe(`Bearer ${EXPO_TOKEN}`);
    expect(sent[0].body).toEqual({ ids: ["ticket-1"] });
  });

  test("spends from a per-account message budget", async () => {
    const sent = captureFetch();
    const { relay } = await setup();
    const batch = { messages: Array.from({ length: PUSH_RELAY_MAX_MESSAGES }, () => push()) };
    const full = PUSH_RELAY_LIMITS.messages_per_minute.max / PUSH_RELAY_MAX_MESSAGES;
    for (let i = 0; i < full; i++) expect((await relay(PUSH_RELAY_SEND_PATH, batch)).status).toBe(200);
    const over = await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] });
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(sent).toHaveLength(full);
  });
});

describe("the sender", () => {
  const send = (user: any, over: Record<string, unknown> = {}) => ({
    push_token: PUSH_TOKEN,
    title: "Fix the flaky login test",
    subtitle: "#web",
    body: "Should I delete the retry loop?",
    data: { type: "session_idle", preview: "retry loop", notificationKey: "e.1" },
    user_id: user,
    ...over,
  });

  test("unset, it posts to exp.host as before, with the access token only when this deployment has one", async () => {
    const sent = captureFetch();
    const { t, user } = await setup();
    await t.action(internal.notifications.sendPushNotification, send(user));
    expect(sent[0].url).toBe("https://exp.host/--/api/v2/push/send");
    expect(sent[0].headers.Authorization).toBeUndefined();
    expect(sent[0].body.body).toBe("Should I delete the retry loop?");
    process.env.EXPO_ACCESS_TOKEN = EXPO_TOKEN;
    await t.action(internal.notifications.sendPushNotification, send(user));
    expect(sent[1].headers.Authorization).toBe(`Bearer ${EXPO_TOKEN}`);
  });

  test("with the relay set, it posts there with the relay token, stripped of what was said", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = RELAY_TOKEN;
    const sent = captureFetch();
    const { t, user } = await setup();
    await t.action(internal.notifications.sendPushNotification, send(user));
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(`https://convex.codecast.sh${PUSH_RELAY_SEND_PATH}`);
    expect(sent[0].headers.Authorization).toBe(`Bearer ${RELAY_TOKEN}`);
    const [msg] = sent[0].body.messages;
    expect(msg.title).toBe("Session waiting for input");
    expect(msg.subtitle).toBeUndefined();
    expect(msg.data).toEqual({ type: "session_idle", notificationKey: "e.1" });
    const wire = JSON.stringify(sent[0].body);
    for (const said of ["flaky", "retry", "#web"]) expect(wire).not.toContain(said);
    // The relay's tickets feed the same receipt handling as Expo's.
    const tickets = await t.run((ctx) => ctx.db.query("push_tickets").collect());
    expect(tickets.map((r) => r.ticket_id)).toEqual(["ticket-1"]);
    // And what the sender builds passes the relay's own check.
    expect(parseRelayMessages(sent[0].body)).toHaveProperty("messages");
  });

  test("a refusal from the relay is reported, not taken for a ticket", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = RELAY_TOKEN;
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "Too many pushes" }), { status: 429 })) as any;
    const { t, user } = await setup();
    const errors: string[] = [];
    const realError = console.error;
    console.error = (...a: any[]) => void errors.push(a.join(" "));
    try {
      await t.action(internal.notifications.sendPushNotification, send(user));
    } finally {
      console.error = realError;
    }
    expect(errors.some((e) => e.includes("PushRelay429"))).toBe(true);
    expect(await t.run((ctx) => ctx.db.query("push_tickets").collect())).toEqual([]);
    expect((await t.run((ctx) => ctx.db.get(user)))?.push_token).toBe(PUSH_TOKEN);
  });

  test("PUSH_RELAY_FULL_CONTENT=1 sends the push as built", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = RELAY_TOKEN;
    process.env.PUSH_RELAY_FULL_CONTENT = "1";
    const sent = captureFetch();
    const { t, user } = await setup();
    await t.action(internal.notifications.sendPushNotification, send(user));
    const [msg] = sent[0].body.messages;
    expect(msg.title).toBe("Fix the flaky login test");
    expect(msg.body).toBe("Should I delete the retry loop?");
  });

  test("the receipt sweep reads receipts through the relay when it is set", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = RELAY_TOKEN;
    const sent = captureFetch();
    const { t, user } = await setup();
    await t.run((ctx) => ctx.db.insert("push_tickets", { ticket_id: "ticket-1", push_token: PUSH_TOKEN, user_id: user, sent_at: 1 }));
    await t.action(internal.pushReceipts.sweep, {});
    expect(sent[0].url).toBe(`https://convex.codecast.sh${PUSH_RELAY_RECEIPTS_PATH}`);
    expect(sent[0].headers.Authorization).toBe(`Bearer ${RELAY_TOKEN}`);
    expect(sent[0].body).toEqual({ ids: ["ticket-1"] });
  });

  test("a CallKit ring and a Live Activity go to APNs with the deployment's own key, never through the relay", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = RELAY_TOKEN;
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)).toString("base64");
    process.env.APNS_KEY_ID = "KEYID12345";
    process.env.APNS_TEAM_ID = "TEAMID1234";
    process.env.APNS_AUTH_KEY = ["-----BEGIN PRIVATE KEY-----", pkcs8, "-----END PRIVATE KEY-----"].join("\n");
    const sent = captureFetch();
    const { t, user } = await setup();
    await t.action(internal.apnsVoip.sendVoipRing, {
      voip_push_token: "a".repeat(64),
      user_id: user,
      invite_id: "inv-1",
      room_key: "room-1",
      caller_id: "caller-1",
      caller_name: "Ada",
    });
    await t.action(internal.liveActivity.push, {
      user_id: user,
      event: "start",
      token: "b".repeat(64),
      environment: "production",
      content_state: {},
      urgent: true,
      now: Date.now(),
    });
    expect(sent.map((s) => new URL(s.url).host)).toEqual(["api.push.apple.com", "api.push.apple.com"]);
  });
});
