// The push relay, both sides. The relay (codecast.sh) takes a batch of Expo
// pushes only with a live codecast.sh API token, refuses anything but plain
// Expo pushes, spends from a per-account budget and forwards to Expo with its
// own access token. The sender (a self-hosted deployment) posts there only
// when PUSH_RELAY_URL and PUSH_RELAY_TOKEN are set, strips the push unless it
// opted into full content, and never sends a CallKit ring through it.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { httpRouter } from "convex/server";
import { hashToken } from "@platform/auth/convex";
import {
  CALL_GUEST_WAITING_PUSH_TYPE,
  CALL_PUSH_CATEGORY,
  CALL_PUSH_SOUND,
  CALL_PUSH_TYPE_MISSED,
  CALL_PUSH_TYPE_RING,
} from "@codecast/shared/contracts";
import schema from "../schema";
import { internal } from "../_generated/api";
import { allModules } from "../testModules.testkit";
import {
  PUSH_RELAY_LIMITS,
  PUSH_RELAY_LIVE_ACTIVITY_PATH,
  PUSH_RELAY_MAX_BODY_BYTES,
  PUSH_RELAY_MAX_MESSAGES,
  PUSH_RELAY_RECEIPTS_PATH,
  PUSH_RELAY_SEND_PATH,
  expoPushHeaders,
  parseRelayMessages,
  parseRelayReceiptIds,
  pushRelayConfig,
} from "./pushRelay";
import { registerPushRelayRoutes } from "./pushRelayRoutes";
import { stripPushContent } from "./pushPrivacy";

setDefaultTimeout(120_000);

const router = httpRouter();
registerPushRelayRoutes(router);
const modules = { ...allModules, "./http.ts": async () => ({ default: router }) };

const ACCOUNT_TOKEN = "r".repeat(64);
const RELAY_TOKEN = "s".repeat(64);
// Built at runtime: push protection reads credential-shaped literals.
const EXPO_TOKEN = ["expo", "access", "x".repeat(24)].join("-");
const PUSH_TOKEN = "ExponentPushToken[abcDEF123]";
const ENV_KEYS = ["EXPO_ACCESS_TOKEN", "PUSH_RELAY_URL", "PUSH_RELAY_TOKEN", "PUSH_RELAY_FULL_CONTENT", "PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT", "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_AUTH_KEY"];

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

async function setup(options: { relayEnabled?: boolean } = {}) {
  const t = convexTest(schema, modules);
  const user = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", {
      name: "Sam",
      email: "sam@selfhost.dev",
      push_token: PUSH_TOKEN,
      ...(options.relayEnabled === false ? {} : { push_relay_enabled: true }),
    } as any);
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

async function addAccount(t: ReturnType<typeof convexTest>, token: string, email: string) {
  return await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: email, email, push_relay_enabled: true } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "push relay", created_at: 1, last_used_at: 1 } as any);
    return user;
  });
}

describe("relay input", () => {
  test("takes a batch of plain Expo pushes with flat routing ids and nothing else", () => {
    const routing = {
      type: "chat_reply", count: 2, conversationId: "conv-1", taskId: "task-1", entity_type: "code", entity_id: "owner/repo#12",
      channelId: "channel-1", messageId: "message-1", threadRootId: "thread-1", recordingId: "recording-1",
      notificationSeq: 7, notificationEpoch: crypto.randomUUID(), notificationKey: `${crypto.randomUUID()}.7`,
    };
    expect(parseRelayMessages({ messages: [push({ data: routing }), push({ data: { ...routing, entity_id: "owner/repo@abc123" }, ttl: 45, sound: "default", categoryId: "chat", interruptionLevel: "time-sensitive", badge: 3, mutableContent: true, subtitle: "#t", channelId: "chat" })] })).toHaveProperty("messages");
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
    expect(refused({ messages: [push({ data: { blob: "x".repeat(5000) } })] })).toContain("data");
    for (const data of [
      { unknown: "x" }, { link: "/chat/c1" }, { url: "https://example.test" },
      { codecast_relay: "codecast.sh" }, { codecast_relay_account: "forged" },
      { room_key: "room-1" }, { invite_id: "invite-1" },
      { conversationId: { nested: "x" } }, { conversationId: "not an id" }, { conversationId: "x".repeat(129) },
      { entity_id: "https://attacker.test/owner/repo#12" },
      { count: -1 }, { count: 1.5 }, { count: 100_000 },
      { notificationSeq: -1 }, { notificationSeq: 1.5 }, { notificationSeq: 1_000_000_001 },
    ]) expect(refused({ messages: [push({ data })] }), JSON.stringify(data)).toContain("data");
    expect(refused({ messages: [push({ sound: CALL_PUSH_SOUND })] })).toContain("sound");
    expect(refused({ messages: [push({ categoryId: CALL_PUSH_CATEGORY })] })).toContain("categoryId");
  });

  test("takes ticket ids for receipts and nothing else", () => {
    expect(parseRelayReceiptIds({ ids: ["0a1b2c3d-aaaa-bbbb-cccc-1234567890ab", "0a1b2c3d-aaaa-bbbb-cccc-1234567890ab"] })).toEqual({ ids: ["0a1b2c3d-aaaa-bbbb-cccc-1234567890ab"] });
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
      liveActivityUrl: `https://convex.codecast.sh${PUSH_RELAY_LIVE_ACTIVITY_PATH}`,
      token: RELAY_TOKEN,
      fullContent: false,
      liveActivityFullContent: false,
    });
    expect(pushRelayConfig({ PUSH_RELAY_URL: "https://r.test", PUSH_RELAY_TOKEN: RELAY_TOKEN, PUSH_RELAY_FULL_CONTENT: "1" })).toMatchObject({ fullContent: true, liveActivityFullContent: false });
    expect(pushRelayConfig({ PUSH_RELAY_URL: "https://r.test", PUSH_RELAY_TOKEN: RELAY_TOKEN, PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT: "1" })).toMatchObject({ fullContent: false, liveActivityFullContent: true });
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

  test("a valid token on an account without the internal opt-in gets 403 for send and receipts", async () => {
    const sent = captureFetch();
    const { t, user, relay } = await setup({ relayEnabled: false });
    expect((await t.run((ctx) => ctx.db.get(user)))?.push_relay_enabled).toBeUndefined();
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] })).status).toBe(403);
    expect((await relay(PUSH_RELAY_RECEIPTS_PATH, { ids: ["ticket-1"] })).status).toBe(403);
    expect(sent).toHaveLength(0);
    await t.mutation(internal.pushReceipts.setPushRelayEnabled, { user_id: user, enabled: true });
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] })).status).toBe(200);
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
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push({ data: { url: "https://attacker.test" } })] })).status).toBe(400);
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push({ data: { codecast_relay: "codecast.sh" } })] })).status).toBe(400);
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push({ sound: CALL_PUSH_SOUND })] })).status).toBe(400);
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push({ categoryId: CALL_PUSH_CATEGORY })] })).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  test("rejects every call notification type in full-content and stripped form without sound or category", async () => {
    const sent = captureFetch();
    const { relay } = await setup();
    for (const type of [CALL_PUSH_TYPE_RING, CALL_PUSH_TYPE_MISSED, CALL_GUEST_WAITING_PUSH_TYPE]) {
      const full = push({ data: { type, invite_id: "invite-1", room_key: "room-1" } });
      const stripped = stripPushContent(full, null);
      for (const message of [full, { ...stripped, to: PUSH_TOKEN, priority: "high" }]) {
        expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [message] })).status).toBe(400);
      }
    }
    expect(sent).toHaveLength(0);
  });

  test("checks the 4096-byte limit on the stamped message and spends nothing when it is over", async () => {
    const sent = captureFetch();
    const { t, user, relay } = await setup();
    const bytes = (m: unknown) => new TextEncoder().encode(JSON.stringify(m)).length;
    const stampedBytes = (m: any) => bytes({ ...m, data: { ...m.data, codecast_relay: "codecast.sh", codecast_relay_account: String(user) } });
    // Fits as sent (4096 bytes), over the limit once the relay adds its stamp.
    let body = "€".repeat(1200);
    while (bytes(push({ body })) < 4096) body += "x";
    const fits = push({ body: body.slice(0, body.length - 1) });
    const over = push({ body });
    expect(bytes(over)).toBe(4096);
    expect(stampedBytes(over)).toBeGreaterThan(4096);
    expect(parseRelayMessages({ messages: [over] })).toHaveProperty("messages");
    const res = await relay(PUSH_RELAY_SEND_PATH, { messages: [over] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toContain("4096");
    expect(sent).toHaveLength(0);
    expect(await t.run((ctx) => ctx.db.query("ip_rate_limits").collect())).toHaveLength(0);
    // A message whose stamped form fits still goes through.
    while (stampedBytes(fits) > 4096) fits.body = fits.body.slice(0, -1);
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [fits] })).status).toBe(200);
  });

  test("forwards the batch to Expo with codecast.sh's access token and returns Expo's tickets", async () => {
    process.env.EXPO_ACCESS_TOKEN = EXPO_TOKEN;
    const sent = captureFetch();
    const { t, user, relay } = await setup();
    const res = await relay(PUSH_RELAY_SEND_PATH, { messages: [push(), push({ title: "Two" })] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [{ status: "ok", id: "ticket-1" }] });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://exp.host/--/api/v2/push/send");
    expect(sent[0].headers.Authorization).toBe(`Bearer ${EXPO_TOKEN}`);
    const provenance = { codecast_relay: "codecast.sh", codecast_relay_account: String(user) };
    expect(sent[0].body).toEqual([
      { ...push(), data: { ...push().data, ...provenance } },
      { ...push({ title: "Two" }), data: { ...push().data, ...provenance } },
    ]);
    expect(JSON.stringify(sent[0])).not.toContain(ACCOUNT_TOKEN);
    const tickets = await t.run((ctx) => ctx.db.query("push_relay_tickets").collect());
    expect(tickets.map((row) => [row.ticket_id, row.owner_id])).toEqual([["ticket-1", user]]);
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
    const { t, user, relay } = await setup();
    await t.run((ctx) => ctx.db.insert("push_relay_tickets", { ticket_id: "ticket-1", owner_id: user, sent_at: Date.now() }));
    const res = await relay(PUSH_RELAY_RECEIPTS_PATH, { ids: ["ticket-1"] });
    expect(await res.json()).toEqual({ data: { "ticket-1": { status: "ok" } } });
    expect(sent[0].url).toBe("https://exp.host/--/api/v2/push/getReceipts");
    expect(sent[0].headers.Authorization).toBe(`Bearer ${EXPO_TOKEN}`);
    expect(sent[0].body).toEqual({ ids: ["ticket-1"] });
  });

  test("a per-account rejection does not drain either shared send budget", async () => {
    const sent = captureFetch();
    const { t, relay } = await setup();
    const batch = { messages: Array.from({ length: PUSH_RELAY_MAX_MESSAGES }, () => push()) };
    const full = PUSH_RELAY_LIMITS.messages_per_minute.max / PUSH_RELAY_MAX_MESSAGES;
    for (let i = 0; i < full; i++) expect((await relay(PUSH_RELAY_SEND_PATH, batch)).status).toBe(200);
    const globalSpent = () => t.run(async (ctx) => {
      const rows = await ctx.db.query("ip_rate_limits").collect();
      return Object.fromEntries(rows.filter((row) => row.key.startsWith("push-relay-global-")).map((row) => [row.key, row.count]));
    });
    const before = await globalSpent();
    const over = await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] });
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await globalSpent()).toEqual(before);
    expect(sent).toHaveLength(full);
  });

  test("global send refusals commit none of the four budget counters", async () => {
    const sent = captureFetch();
    const { t, relay } = await setup();
    const counts = () => t.run(async (ctx) => Object.fromEntries((await ctx.db.query("ip_rate_limits").collect()).map((row) => [row.key, row.count])));
    await t.run((ctx) => ctx.db.insert("ip_rate_limits", {
      key: "push-relay-global-hour", count: PUSH_RELAY_LIMITS.global_messages_per_hour.max, window_start: Date.now(),
    }));
    const hourBefore = await counts();
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] })).status).toBe(429);
    expect(await counts()).toEqual(hourBefore);
    await t.run(async (ctx) => {
      const hour = await ctx.db.query("ip_rate_limits").withIndex("by_key", (q) => q.eq("key", "push-relay-global-hour")).first();
      await ctx.db.patch(hour!._id, { count: 0 });
      await ctx.db.insert("ip_rate_limits", {
        key: "push-relay-global-min", count: PUSH_RELAY_LIMITS.global_messages_per_minute.max, window_start: Date.now(),
      });
    });
    const minuteBefore = await counts();
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] })).status).toBe(429);
    expect(await counts()).toEqual(minuteBefore);
    expect(sent).toHaveLength(0);
  });

  test("shared send minute and hour budgets cover every account", async () => {
    const sent = captureFetch();
    const { t, relay } = await setup();
    const otherToken = "t".repeat(64);
    await addAccount(t, otherToken, "other@selfhost.dev");
    await t.run((ctx) => ctx.db.insert("ip_rate_limits", {
      key: "push-relay-global-min", count: PUSH_RELAY_LIMITS.global_messages_per_minute.max - 1, window_start: Date.now(),
    }));
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] })).status).toBe(200);
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] }, otherToken)).status).toBe(429);
    await t.run(async (ctx) => {
      const minute = await ctx.db.query("ip_rate_limits").withIndex("by_key", (q) => q.eq("key", "push-relay-global-min")).first();
      await ctx.db.patch(minute!._id, { count: 0 });
      const hour = await ctx.db.query("ip_rate_limits").withIndex("by_key", (q) => q.eq("key", "push-relay-global-hour")).first();
      await ctx.db.patch(hour!._id, { count: PUSH_RELAY_LIMITS.global_messages_per_hour.max });
    });
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] })).status).toBe(429);
    expect(sent).toHaveLength(1);
  });

  test("shared receipt budget is spent only after per-account admission", async () => {
    const sent = captureFetch();
    const { t, user, relay } = await setup();
    await t.run((ctx) => ctx.db.insert("push_relay_tickets", { ticket_id: "ticket-1", owner_id: user, sent_at: Date.now() }));
    await t.run((ctx) => ctx.db.insert("ip_rate_limits", {
      key: `push-relay-receipts:${user}`, count: PUSH_RELAY_LIMITS.receipt_requests_per_minute.max, window_start: Date.now(),
    }));
    expect((await relay(PUSH_RELAY_RECEIPTS_PATH, { ids: ["ticket-1"] })).status).toBe(429);
    expect(await t.run(async (ctx) => ctx.db.query("ip_rate_limits").withIndex("by_key", (q) => q.eq("key", "push-relay-receipts-global")).first())).toBeNull();
    await t.run(async (ctx) => {
      const account = await ctx.db.query("ip_rate_limits").withIndex("by_key", (q) => q.eq("key", `push-relay-receipts:${user}`)).first();
      await ctx.db.patch(account!._id, { count: 0 });
      await ctx.db.insert("ip_rate_limits", {
        key: "push-relay-receipts-global", count: PUSH_RELAY_LIMITS.global_receipt_requests_per_minute.max, window_start: Date.now(),
      });
    });
    expect((await relay(PUSH_RELAY_RECEIPTS_PATH, { ids: ["ticket-1"] })).status).toBe(429);
    const account = await t.run(async (ctx) => ctx.db.query("ip_rate_limits").withIndex("by_key", (q) => q.eq("key", `push-relay-receipts:${user}`)).first());
    expect(account?.count).toBe(0);
    expect(sent).toHaveLength(0);
  });

  test("receipts forward only the caller's unexpired ids, deduped, and all-foreign requests skip Expo", async () => {
    const sent = captureFetch();
    const { t, user, relay } = await setup();
    const other = await addAccount(t, "t".repeat(64), "other@selfhost.dev");
    await t.run(async (ctx) => {
      await ctx.db.insert("push_relay_tickets", { ticket_id: "own", owner_id: user, sent_at: Date.now() });
      await ctx.db.insert("push_relay_tickets", { ticket_id: "foreign", owner_id: other, sent_at: Date.now() });
      await ctx.db.insert("push_relay_tickets", { ticket_id: "expired", owner_id: user, sent_at: Date.now() - 24 * 3600_000 - 1 });
    });
    const res = await relay(PUSH_RELAY_RECEIPTS_PATH, { ids: ["own", "foreign", "own", "expired"] });
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toEqual({ ids: ["own"] });
    const empty = await relay(PUSH_RELAY_RECEIPTS_PATH, { ids: ["foreign", "expired"] });
    expect(await empty.json()).toEqual({ data: {} });
    expect(sent).toHaveLength(1);
  });

  test("records only successful Expo tickets for the caller", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ data: [
        { status: "ok", id: "accepted-1" },
        { status: "error", id: "refused" },
        { status: "ok", id: "accepted-2" },
      ] }));
    }) as any;
    const { t, user, relay } = await setup();
    expect((await relay(PUSH_RELAY_SEND_PATH, { messages: [push()] })).status).toBe(200);
    const rows = await t.run((ctx) => ctx.db.query("push_relay_tickets").collect());
    expect(rows.map((row) => [row.ticket_id, row.owner_id])).toEqual([["accepted-1", user], ["accepted-2", user]]);
    expect(await (await relay(PUSH_RELAY_RECEIPTS_PATH, { ids: ["refused"] })).json()).toEqual({ data: {} });
    expect(calls).toBe(1);
  });

  test("prunes relay tickets older than 24 hours and keeps fresh ones", async () => {
    const { t, user } = await setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("push_relay_tickets", { ticket_id: "old", owner_id: user, sent_at: Date.now() - 24 * 3600_000 - 1 });
      await ctx.db.insert("push_relay_tickets", { ticket_id: "fresh", owner_id: user, sent_at: Date.now() });
    });
    expect(await t.mutation(internal.pushReceipts.pruneRelayTickets, {})).toEqual({ deleted: 1 });
    const rows = await t.run((ctx) => ctx.db.query("push_relay_tickets").collect());
    expect(rows.map((row) => row.ticket_id)).toEqual(["fresh"]);
  });

  test("a full prune page schedules the next until the expired backlog is drained", async () => {
    const { t, user } = await setup();
    await t.run(async (ctx) => {
      for (const id of ["old-1", "old-2", "old-3"]) {
        await ctx.db.insert("push_relay_tickets", { ticket_id: id, owner_id: user, sent_at: Date.now() - 24 * 3600_000 - 1 });
      }
      await ctx.db.insert("push_relay_tickets", { ticket_id: "fresh", owner_id: user, sent_at: Date.now() });
    });
    expect(await t.mutation(internal.pushReceipts.pruneRelayTickets, { limit: 2 })).toEqual({ deleted: 2 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await t.finishAllScheduledFunctions(() => {});
    const rows = await t.run((ctx) => ctx.db.query("push_relay_tickets").collect());
    expect(rows.map((row) => row.ticket_id)).toEqual(["fresh"]);
  });

  test("cancels a chunked body at the byte cap without calling Expo", async () => {
    const sent = captureFetch();
    const { t } = await setup();
    let cancelled = false;
    let overflowSent = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"messages":'));
      },
      pull(controller) {
        if (overflowSent) return;
        overflowSent = true;
        controller.enqueue(new Uint8Array(PUSH_RELAY_MAX_BODY_BYTES).fill(120));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await t.fetch(PUSH_RELAY_SEND_PATH, {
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
    await t.action(internal.notifications.sendPushNotification, send(user, {
      data: { ...send(user).data, entity_type: "code", entity_id: "owner/repo@abc123" },
    }));
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(`https://convex.codecast.sh${PUSH_RELAY_SEND_PATH}`);
    expect(sent[0].headers.Authorization).toBe(`Bearer ${RELAY_TOKEN}`);
    const [msg] = sent[0].body.messages;
    expect(msg.title).toBe("Session waiting for input");
    expect(msg.subtitle).toBeUndefined();
    expect(msg.data).toEqual({ type: "session_idle", notificationKey: "e.1", entity_type: "code", entity_id: "owner/repo@abc123" });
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

  test("PUSH_RELAY_FULL_CONTENT=1 keeps the words but sends only relay-safe routing data", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = RELAY_TOKEN;
    process.env.PUSH_RELAY_FULL_CONTENT = "1";
    const sent = captureFetch();
    const { t, user } = await setup();
    await t.action(internal.notifications.sendPushNotification, send(user, {
      data: {
        type: "decision_waiting", entity_type: "code", entity_id: "owner/repo#12", conversationId: "conv-1",
        decision_id: "d1", decision_ids: ["d1"], link: "/decisions/d1", notificationKey: "e.1",
      },
    }));
    const [msg] = sent[0].body.messages;
    expect(msg.title).toBe("Fix the flaky login test");
    expect(msg.body).toBe("Should I delete the retry loop?");
    expect(msg.data).toEqual({
      type: "decision_waiting", entity_type: "code", entity_id: "owner/repo#12", conversationId: "conv-1", notificationKey: "e.1",
    });
    expect(parseRelayMessages(sent[0].body)).toHaveProperty("messages");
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

  test("a CallKit ring keeps using direct APNs when the relay is configured", async () => {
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
    expect(sent.map((s) => new URL(s.url).host)).toEqual(["api.push.apple.com"]);
  });
});
