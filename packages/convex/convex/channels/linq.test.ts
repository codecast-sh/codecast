// Codecast's own iMessage number: the signed webhook, pairing, STOP, the
// stranger line, a paired person's text into their private personal anchor,
// a decision texted with numbered options and answered by "2", the line pinned
// on every send, the link rule for a chat's first message, and the reconciler.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "../schema";
import { allModules } from "../testModules.testkit";
import { api, internal } from "../_generated/api";
import { hmacSha256Hex } from "../lib/hmac";
import { answerCore, askCore } from "../sessionDecisions";
import { LINQ_OPENER, PAIR_CODE_BAD_REPLY, pairedReply, pairTokenIn, REPLY_WINDOW_MS, STOP_REPLY, answerableByNumber, decisionText, splitForNewChat, verifyLinqSignature } from "../lib/linqProtocol";
import { PERSONAL_DATA_BLOCK_WORDS } from "../lib/personalData";
import { PAIR_CODES_PER_NUMBER_PER_HOUR, PAIR_CODES_PER_USER_PER_HOUR, WRONG_CODES_PER_HOUR, issuePairCode } from "./linqInbound";
import { openChat } from "./linq";
import { TEXT_ME_PER_HOUR, TEXT_TEAMMATE_PER_HOUR, releaseHeldTexts, textPersonCore } from "./textRail";
import { stageTextAlert } from "../lib/textRail";
import { purgeAccountPass } from "../accountDelete";

setDefaultTimeout(120_000);

const SECRET = "linq_webhook_test_secret";
const LINE = "+14155550000";
const PHONE = "+14155551234";
const CHAT = "chat-ash";

type Call = { method: string; path: string; body: any };
let calls: Call[] = [];
let savedFetch: typeof fetch;
let savedEnv: Record<string, string | undefined> = {};
let nextId = 0;
// Per-test overrides: a function answering a call before the default does.
let respond: ((c: Call) => Response | null) | null = null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  calls = [];
  respond = null;
  savedEnv = { LINQ_WEBHOOK_SECRET: process.env.LINQ_WEBHOOK_SECRET, LINQ_API_KEY: process.env.LINQ_API_KEY };
  process.env.LINQ_WEBHOOK_SECRET = SECRET;
  process.env.LINQ_API_KEY = "linq_test_key";
  savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const call: Call = { method: init.method ?? "GET", path: url.pathname.replace("/api/partner", "") + url.search, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const custom = respond?.(call);
    if (custom) return custom;
    if (call.method === "POST" && call.path === "/v3/chats") return json({ chat: { id: `chat-new-${++nextId}`, message: { id: `out-${++nextId}` } } });
    if (call.method === "POST" && /\/v3\/chats\/[^/]+\/messages$/.test(call.path)) return json({ message: { id: `out-${++nextId}` } });
    return new Response(null, { status: 204 });
  }) as any;
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  for (const [k, val] of Object.entries(savedEnv)) {
    if (val === undefined) delete process.env[k];
    else process.env[k] = val;
  }
});

async function world(opts: { anchor?: "private" | "team" | "none" } = {}) {
  const t = convexTest(schema, allModules);
  await t.mutation(internal.channels.linqInbound.setLine, { phone_number: LINE });
  const ids = await t.run(async (ctx: any) => {
    const ash = await ctx.db.insert("users", { name: "Ash", email: "ash@example.dev" });
    const team = await ctx.db.insert("teams", { name: "Team", invite_code: "TEAM1234", created_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: ash, team_id: team, role: "member", joined_at: 1, visibility: "full" });
    const anchorConv = await ctx.db.insert("conversations", {
      user_id: ash, session_id: "anchor-s", agent_type: "claude_code", started_at: 10, updated_at: 10, message_count: 0, status: "active",
      is_private: opts.anchor !== "team", ...(opts.anchor === "team" ? { team_id: team } : {}),
    });
    if (opts.anchor !== "none") {
      await ctx.db.insert("anchors", { scope_type: "user", scope_user_id: ash, bot_user_id: ash, host_user_id: ash, conversation_id: anchorConv, name: "Ash's agent", status: "active", created_at: 1 });
    }
    const work = await ctx.db.insert("conversations", {
      user_id: ash, session_id: "work-s", title: "Billing fix", agent_type: "claude_code", started_at: 10, updated_at: 10, message_count: 0, status: "active", is_private: true,
    });
    return { ash, team, anchorConv, work };
  });
  return { t, ...ids };
}

// Runs what was scheduled to start now (deliveries, tapbacks), a few rounds
// deep; the delayed alert flushes are run by hand where a test needs them.
async function drain(t: any) {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 5));
    await t.finishInProgressScheduledFunctions();
  }
}

let msgSeq = 0;
async function inbound(t: any, text: string, extra: { from?: string; group?: boolean; line?: string; chat?: string; id?: string; reply_to?: string; ts?: number; sign?: string } = {}) {
  const id = extra.id ?? `in-${++msgSeq}`;
  const body = JSON.stringify({
    api_version: "v3",
    event_type: "message.received",
    data: {
      id,
      direction: "inbound",
      chat: { id: extra.chat ?? CHAT, is_group: extra.group ?? false, owner_handle: { handle: extra.line ?? LINE, is_me: true } },
      sender_handle: { handle: extra.from ?? PHONE, is_me: false },
      parts: [{ type: "text", value: text }],
      ...(extra.reply_to ? { reply_to: { message_id: extra.reply_to } } : {}),
    },
  });
  const ts = String(extra.ts ?? Math.floor(Date.now() / 1000));
  const sig = extra.sign ?? (await hmacSha256Hex(SECRET, `${ts}.${body}`));
  const res = await t.fetch("/linq/webhook", { method: "POST", headers: { "x-webhook-signature": sig, "x-webhook-timestamp": ts, "content-type": "application/json" }, body });
  await drain(t);
  return { status: res.status as number, body: (await res.json()) as any, id };
}

const rows = (t: any) => t.run((ctx: any) => ctx.db.query("channel_messages").collect());
const outbound = async (t: any) => (await rows(t)).filter((r: any) => r.direction === "outbound");
const sends = () => calls.filter((c) => c.method === "POST" && (c.path === "/v3/chats" || /\/messages$/.test(c.path)));
const sentText = (c: Call) => (c.body.message.parts[0] as any).value as string;

async function pair(t: any, ash: any) {
  const { code } = await t.run((ctx: any) => issuePairCode(ctx, ash, PHONE));
  const r = await inbound(t, code);
  expect(r.body.outcome).toBe("paired");
  calls = [];
}

describe("webhook signature", () => {
  test("a correct signature is accepted, a wrong one and a stale timestamp are refused", async () => {
    const { t } = await world();
    expect((await inbound(t, "hello")).status).toBe(200);
    expect((await inbound(t, "hello", { sign: "00".repeat(32) })).status).toBe(401);
    expect((await inbound(t, "hello", { ts: Math.floor(Date.now() / 1000) - 301 })).status).toBe(401);
  });

  test("no secret configured fails closed", async () => {
    expect(await verifyLinqSignature({ secret: undefined, signature: "ab", timestamp: "1", rawBody: "{}" })).toMatchObject({ ok: false, status: 503 });
    const ts = String(Math.floor(Date.now() / 1000));
    const good = await hmacSha256Hex(SECRET, `${ts}.{}`);
    expect(await verifyLinqSignature({ secret: SECRET, signature: good, timestamp: ts, rawBody: "{}" })).toEqual({ ok: true });
    expect(await verifyLinqSignature({ secret: SECRET, signature: good, timestamp: ts, rawBody: "{ }" })).toMatchObject({ ok: false, status: 401 });
  });
});

describe("pairing and strangers", () => {
  test("a six-digit code cannot take another account's verified number", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const other = await t.run((ctx) => ctx.db.insert("users", { name: "Jo" }));
    const { code } = await t.withIdentity({ subject: other }).mutation(api.channels.linqInbound.startPairing, { handle: PHONE });
    const before = await t.run((ctx) => ctx.db.query("phone_links").collect());
    expect((await inbound(t, code)).body.outcome).toBe("pair_conflict");
    expect(await t.run((ctx) => ctx.db.query("phone_links").collect())).toEqual(before);
    expect(sentText(sends()[0])).toContain("UNPAIR");
    expect((await rows(t)).some((r: any) => r.body === code)).toBe(false);
  });

  test("a number nobody paired gets one fixed reply with a sign-in link, and nothing else ever", async () => {
    const { t } = await world();
    const first = await inbound(t, "who is this?", { from: "+12025550199", chat: "chat-x" });
    expect(first.body.outcome).toBe("stranger");
    const second = await inbound(t, "hello??", { from: "+12025550199", chat: "chat-x" });
    expect(second.body.outcome).toBe("stranger_quiet");
    expect(sends()).toHaveLength(1);
    const stranger = splitForNewChat(sentText(sends()[0]));
    expect(stranger?.opener).toBe("Hi, this is codecast.");
    expect(stranger?.rest).toEndWith("/settings/phone");
    expect(sends()[0].path).toBe("/v3/chats/chat-x/messages");
    const pending = await t.run((ctx: any) => ctx.db.query("pending_messages").collect());
    expect(pending).toHaveLength(0);
  });

  test("texting the code verifies the number and records the chat", async () => {
    const { t, ash } = await world();
    const { code } = await t.run((ctx: any) => issuePairCode(ctx, ash, PHONE));
    const r = await inbound(t, code.slice(0, 3) + " " + code.slice(3));
    expect(r.body.outcome).toBe("paired");
    const link = await t.run((ctx: any) => ctx.db.query("phone_links").first());
    expect(link).toMatchObject({ handle: PHONE, linq_chat_id: CHAT });
    expect(link.verified_at).toBeNumber();
    expect(link.pair_code_hash).toBeUndefined();
    expect(sentText(sends()[0])).toBe(pairedReply({ name: "Ash", email: "ash@example.dev" }));
  });

  test("an expired code is refused and the number stays unverified", async () => {
    const { t, ash } = await world();
    const { code } = await t.run((ctx: any) => issuePairCode(ctx, ash, PHONE));
    await t.run(async (ctx: any) => {
      const link = await ctx.db.query("phone_links").first();
      await ctx.db.patch(link._id, { pair_code_expires_at: Date.now() - 1 });
    });
    const r = await inbound(t, code);
    expect(r.body.outcome).toBe("pair_code_bad");
    expect(sentText(sends()[0])).toBe(PAIR_CODE_BAD_REPLY);
    const link = await t.run((ctx: any) => ctx.db.query("phone_links").first());
    expect(link.verified_at).toBeUndefined();
  });
});

describe("pairing by token", () => {
  const phone = api.channels.linqInbound;
  const another = "+14155550101";

  test("spaces anywhere in the prefix and body, mixed case and edited wording still identify one token", () => {
    expect(pairTokenIn("Pair this one, please! (c C 7 - a bCd E F G H - j k m n)")).toBe("CC7ABCDEFGHJKMN");
    expect(pairTokenIn("cc Jane and Steve")).toBeNull();
  });

  test("the confirmation identifies a partial profile without revealing the address through the name", () => {
    expect(pairedReply({ email: "ash@example.dev" })).toContain("paired with a***@example.dev on codecast");
    expect(pairedReply({ name: "ash@example.dev", email: "ash@example.dev" })).not.toContain("ash@example.dev");
    expect(pairedReply({ name: "Ash" })).toContain("paired with Ash on codecast");
    expect(pairedReply({ github_username: "Ash" })).toContain("paired with @ash on codecast");
    expect(pairedReply({ _id: "users_abcdef" })).toContain("paired with @person-abcdef on codecast");
  });

  test("only the signed-in caller gets the token, and only the latest hash lives for 15 minutes", async () => {
    const { t, ash } = await world();
    await expect(t.mutation(phone.startTokenPairing, {})).rejects.toThrow("Not authenticated");
    const as = t.withIdentity({ subject: ash });
    const first = await as.mutation(phone.startTokenPairing, {});
    const before = Date.now();
    const { result: next, ...acks } = await as.mutation(api.dispatch.dispatch, { action: "startPhoneTokenPairing", args: [], ack_positions: true });
    expect(JSON.stringify(acks)).not.toContain(next.token);
    expect(next.line).toBe(LINE);
    expect(next.pairing_id).toBeString();
    expect(next.pairing_id).not.toBe(first.pairing_id);
    expect(next.token).toMatch(/^CC7(-[23456789ABCDEFGHJKMNPQRTUVWXYZ]{4}){3}$/);
    expect(next.expires_at).toBeGreaterThanOrEqual(before + 900_000);
    expect(next.expires_at).toBeLessThanOrEqual(Date.now() + 900_000);
    const stored = await t.run((ctx) => ctx.db.query("phone_pair_tokens").collect());
    expect(stored).toHaveLength(1);
    const { token_hash } = stored[0];
    expect(token_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(stored[0]).toMatchObject({ user_id: ash, expires_at: next.expires_at });
    const state = await as.query(phone.myPhone, {});
    expect(state).toMatchObject({ verified: false, handle: null, pairing_id: next.pairing_id, pairing_until: next.expires_at });
    expect(JSON.stringify([stored, state])).not.toContain(next.token);
    expect(JSON.stringify(state)).not.toContain(token_hash);
    expect((await inbound(t, first.token)).body.outcome).toBe("pair_code_bad");
    const edited = next.token.toLowerCase().replaceAll("-", "  ");
    expect((await inbound(t, `Hello! Pair this phone please (${edited}). Thanks!`)).body.outcome).toBe("paired");
    expect(await as.query(phone.myPhone, {})).toMatchObject({ verified: true, handle: PHONE, pairing_until: null });
    const confirmation = sentText(sends()[1]);
    for (const part of ["Ash", "a***@example.dev", "agent that asked", "personal agent", "UNPAIR", "STOP"]) expect(confirmation).toContain(part);
    expect(confirmation).not.toContain("ash@example.dev");
    expect((await inbound(t, next.token, { from: another })).body.outcome).toBe("pair_code_bad");
    expect((await inbound(t, next.token)).body.outcome).toBe("pair_code_bad");
    expect(await t.run((ctx) => ctx.db.query("phone_pair_tokens").collect())).toHaveLength(0);
    expect((await rows(t)).filter((r: any) => r.direction === "inbound").every((r: any) => r.body === "[pairing code]")).toBe(true);
    expect(await t.run((ctx) => ctx.db.query("pending_messages").collect())).toHaveLength(0);
  });

  test("only the issuing account can cancel the current token and the original phone stays intact", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const as = t.withIdentity({ subject: ash });
    await as.mutation(phone.updateTextSettings, { text_from_team: false, text_deploy_failed: true });
    const original = await as.query(phone.myPhone, {});
    const stale = await as.mutation(phone.startTokenPairing, {});
    const current = await as.mutation(phone.startTokenPairing, {});
    const jo = await t.run((ctx) => ctx.db.insert("users", { name: "Jo" }));
    const args = { pairing_id: current.pairing_id };
    await expect(t.mutation(phone.cancelTokenPairing, args)).rejects.toThrow("Not authenticated");
    expect(await t.withIdentity({ subject: jo }).mutation(phone.cancelTokenPairing, args)).toBe(false);
    expect(await as.mutation(phone.cancelTokenPairing, { pairing_id: stale.pairing_id })).toBe(false);
    expect(await as.query(phone.myPhone, {})).toMatchObject(args);
    expect(await as.mutation(api.dispatch.dispatch, { action: "cancelPhoneTokenPairing", args: [current.pairing_id] })).toBe(true);
    expect(await as.mutation(phone.cancelTokenPairing, args)).toBe(false);
    expect((await inbound(t, current.token, { from: another })).body.outcome).toBe("pair_code_bad");
    expect(await as.query(phone.myPhone, {})).toEqual(original);
  });

  test("a held bad-code reply cannot go out after an unpaired sender texts STOP", async () => {
    const { t } = await world();
    await t.run(async (ctx) => {
      const line = await ctx.db.query("linq_lines").unique();
      await ctx.db.patch(line!._id, { reputation_state: "DELIVERY_LIMITED" });
    });
    expect((await inbound(t, "CC7-ABCD-EFGH-JKMN")).body.outcome).toBe("pair_code_bad");
    const [held] = await outbound(t);
    expect(held.status).toBe("held");
    expect(held.phone_link_id).toBeUndefined();
    await inbound(t, "STOP");
    expect(await t.query(internal.channels.linq.planDelivery, { message_id: held._id })).toEqual({ go: false, reason: "opted out" });
    const stop = (await outbound(t)).find((row: any) => row.kind === "compliance");
    expect(await t.query(internal.channels.linq.planDelivery, { message_id: stop._id })).toMatchObject({ go: true });
  });

  test("an inactive line cannot issue or accept a token", async () => {
    const { t, ash } = await world();
    const as = t.withIdentity({ subject: ash });
    const { token } = await as.mutation(phone.startTokenPairing, {});
    await t.run(async (ctx) => {
      const line = await ctx.db.query("linq_lines").unique();
      await ctx.db.patch(line!._id, { active: false });
    });
    await expect(as.mutation(phone.startTokenPairing, {})).rejects.toThrow("unavailable");
    expect((await inbound(t, token)).body.outcome).toBe("not_our_line");
    expect(await rows(t)).toHaveLength(0);
  });

  test("a legacy code stays bound to its number and unpair cancels outstanding tokens", async () => {
    const { t, ash } = await world();
    const as = t.withIdentity({ subject: ash });
    const { code } = await as.mutation(phone.startPairing, { handle: PHONE });
    expect((await inbound(t, code, { from: another })).body.outcome).toBe("pair_code_bad");
    expect((await inbound(t, code)).body.outcome).toBe("paired");
    const { token } = await as.mutation(phone.startTokenPairing, {});
    await as.mutation(phone.unpair, {});
    expect((await inbound(t, token)).body.outcome).toBe("pair_code_bad");
    expect(await as.query(phone.myPhone, {})).toMatchObject({ verified: false, handle: null, pairing_until: null });
  });

  test("the legacy and token methods share the same hourly allowance", async () => {
    const { t, ash } = await world();
    const as = t.withIdentity({ subject: ash });
    await as.mutation(phone.startPairing, { handle: PHONE });
    for (let i = 1; i < PAIR_CODES_PER_USER_PER_HOUR; i++) await as.mutation(phone.startTokenPairing, {});
    await expect(as.mutation(phone.startTokenPairing, {})).rejects.toThrow("Too many pairing codes");
    await expect(as.mutation(phone.startPairing, { handle: another })).rejects.toThrow("Too many pairing codes");
  });

  test("wrong and expired tokens share a per-sender budget, then even a valid token gets no reply", async () => {
    const { t, ash } = await world();
    const as = t.withIdentity({ subject: ash });
    const expired = await as.mutation(phone.startTokenPairing, {});
    await t.run(async (ctx) => {
      const row = await ctx.db.query("phone_pair_tokens").unique();
      await ctx.db.patch(row!._id, { expires_at: Date.now() });
    });
    expect((await inbound(t, expired.token)).body.outcome).toBe("pair_code_bad");
    for (let i = 1; i < WRONG_CODES_PER_HOUR; i++) {
      expect((await inbound(t, "CC7-ABCD-EFGH-JKMN")).body.outcome).toBe("pair_code_bad");
    }
    const { token } = await as.mutation(phone.startTokenPairing, {});
    expect((await inbound(t, token)).body.outcome).toBe("pair_limited");
    expect(sends()).toHaveLength(WRONG_CODES_PER_HOUR);
    expect(sends().every((call) => sentText(call) === PAIR_CODE_BAD_REPLY)).toBe(true);
    expect((await inbound(t, token, { from: another })).body.outcome).toBe("paired");
  });

  test("signature, line, group, sender and consent checks precede pairing", async () => {
    const { t, ash } = await world();
    const as = t.withIdentity({ subject: ash });
    const { token } = await as.mutation(phone.startTokenPairing, {});
    expect((await inbound(t, token, { sign: "bad" })).status).toBe(401);
    expect((await inbound(t, token, { line: another })).body.outcome).toBe("not_our_line");
    expect((await inbound(t, token, { group: true })).body.outcome).toBe("group");
    expect((await inbound(t, token, { from: "user@example.org" })).body.outcome).toBe("pair_code_bad");
    expect((await inbound(t, "STOP")).body.outcome).toBe("stop");
    expect((await inbound(t, "HELP")).body.outcome).toBe("help");
    expect(await as.query(phone.myPhone, {})).toMatchObject({ pairing_opted_out: false });
    const texts = sends().length;
    expect((await inbound(t, token)).body.outcome).toBe("opted_out");
    expect(sends()).toHaveLength(texts);
    expect(await as.query(phone.myPhone, {})).toMatchObject({ verified: false, pairing_opted_out: true });
    expect(JSON.stringify(await rows(t))).not.toContain(token);
    expect((await inbound(t, "START")).body.outcome).toBe("start");
    expect((await inbound(t, `Pair my phone with codecast: ${token}`)).body.outcome).toBe("paired");
    await inbound(t, "STOP");
    const retry = await as.mutation(phone.startTokenPairing, {});
    expect(await as.query(phone.myPhone, {})).toMatchObject({ pairing_opted_out: false });
    expect((await inbound(t, retry.token)).body.outcome).toBe("opted_out");
    await inbound(t, "START");
    expect(await as.query(phone.myPhone, {})).toMatchObject({ verified: true, pairing_id: retry.pairing_id });
    expect((await inbound(t, retry.token)).body.outcome).toBe("paired");
    expect(await as.query(phone.myPhone, {})).toMatchObject({ verified: true, pairing_id: null, pairing_until: null });
  });

  for (const action of ["UNPAIR", "replace", "account deletion"]) {
    test(`a legacy STOP survives ${action} until the old number texts START`, async () => {
      const { t, ash } = await world();
      const as = t.withIdentity({ subject: ash });
      await t.run(async (ctx) => {
        await ctx.db.insert("phone_links", {
          user_id: ash, handle: PHONE, linq_chat_id: CHAT, verified_at: 1, opted_out_at: 2, created_at: 1, updated_at: 2,
        });
        await ctx.db.insert("channel_messages", {
          direction: "inbound", kind: "compliance", status: "ignored", handle: PHONE, body: "STOP", created_at: 2, updated_at: 2,
        });
      });
      let nextOwner = ash;
      if (action === "account deletion") {
        await t.run(async (ctx) => {
          while (await purgeAccountPass(ctx, ash));
        });
        nextOwner = await t.run((ctx) => ctx.db.insert("users", { name: "Jo" }));
        expect(await t.run((ctx) => ctx.db.query("phone_links").collect())).toHaveLength(0);
      } else if (action === "UNPAIR") {
        expect((await inbound(t, "UNPAIR")).body.outcome).toBe("unpaired");
      } else {
        const replacement = await as.mutation(phone.startTokenPairing, {});
        expect((await inbound(t, replacement.token, { from: another, chat: "other" })).body.outcome).toBe("paired");
      }
      const { token } = await t.withIdentity({ subject: nextOwner }).mutation(phone.startTokenPairing, {});
      expect((await inbound(t, token)).body.outcome).toBe("opted_out");
      expect((await inbound(t, "START")).body.outcome).toBe("start");
      expect((await inbound(t, token)).body.outcome).toBe("paired");
    });
  }

  test("a verified phone stays put until its owner texts UNPAIR alone", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const jo = await t.run((ctx) => ctx.db.insert("users", { name: "Jo" }));
    const asJo = t.withIdentity({ subject: jo });
    const { token } = await asJo.mutation(phone.startTokenPairing, {});
    const links = () => t.run((ctx) => ctx.db.query("phone_links").collect());
    const before = await links();
    expect((await inbound(t, token)).body.outcome).toBe("pair_conflict");
    expect(sentText(sends()[0])).toContain("another codecast account");
    expect(sentText(sends()[0])).toContain("UNPAIR");
    expect(await links()).toEqual(before);
    expect((await inbound(t, "how do I unpair?")).body.outcome).toBe("delivered");
    expect((await inbound(t, "  uNpAiR ")).body.outcome).toBe("unpaired");
    expect(sentText(sends().at(-1)!)).toContain("no longer paired");
    expect(await links()).toHaveLength(0);
    expect((await inbound(t, token)).body.outcome).toBe("paired");
    expect(await asJo.query(phone.myPhone, {})).toMatchObject({ verified: true, handle: PHONE });
  });

  test("STOP on the old number cannot suppress a queued alert to the replacement phone", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const id = await t.run(({ db }) => stageTextAlert({ db }, ash, { kind: "blocked", body: "Waiting for you" }));
    const { token } = await t.withIdentity({ subject: ash }).mutation(phone.startTokenPairing, {});
    expect((await inbound(t, token, { from: another, chat: "new-chat" })).body.outcome).toBe("paired");
    await inbound(t, "STOP");
    await t.run((ctx) => ctx.db.patch(id!, { due_at: 1 }));
    await t.mutation(internal.channels.textRail.flush, { message_id: id! });
    await drain(t);
    expect(await t.run((ctx) => ctx.db.get(id!))).toMatchObject({ handle: another, linq_chat_id: "new-chat", status: "sent" });
    expect(sends().at(-1)?.path).toBe("/v3/chats/new-chat/messages");
    // A row already flushed by an older server can still have the old handle.
    await t.run((ctx) => ctx.db.patch(id!, { handle: PHONE, status: "held" }));
    expect(await t.query(internal.channels.linq.planDelivery, { message_id: id! })).toMatchObject({ go: true, chatId: "new-chat" });
  });

  test("UNPAIR confirms after STOP without resuming ordinary replies", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    await inbound(t, "STOP");
    calls = [];
    expect((await inbound(t, "UNPAIR")).body.outcome).toBe("unpaired");
    expect(sends()).toHaveLength(1);
    expect(sentText(sends()[0])).toContain("no longer paired");
    expect((await inbound(t, "hello")).body.outcome).toBe("opted_out");
    expect(sends()).toHaveLength(1);
  });

  test("replacing a phone keeps all four settings and stops pending sends to the previous chat", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const as = t.withIdentity({ subject: ash });
    const settings = { text_decisions: false, text_blocked: false, text_deploy_failed: true, text_from_team: false };
    await as.mutation(phone.updateTextSettings, settings);
    const queued = await t.run(async (ctx) => {
      const old = await ctx.db.query("phone_links").unique();
      return ctx.db.insert("channel_messages", { direction: "outbound", kind: "text", status: "sending", phone_link_id: old!._id, linq_chat_id: CHAT, body: "private", created_at: 1, updated_at: 1 });
    });
    const { token } = await as.mutation(phone.startTokenPairing, {});
    expect((await inbound(t, token, { from: another, chat: "new-chat" })).body.outcome).toBe("paired");
    expect(await as.query(phone.myPhone, {})).toMatchObject({ ...settings, verified: true, handle: another });
    expect(await t.run((ctx) => ctx.db.query("phone_links").collect())).toHaveLength(1);
    expect(await t.query(internal.channels.linq.planDelivery, { message_id: queued })).toMatchObject({ go: false });
    expect((await inbound(t, "hello")).body.outcome).toBe("stranger");
  });
});

describe("pairing rate limits", () => {
  test("a person gets at most 5 codes an hour, across numbers", async () => {
    const { t, ash } = await world();
    const as = t.withIdentity({ subject: ash });
    for (let i = 0; i < PAIR_CODES_PER_USER_PER_HOUR; i++) {
      // A different number each time, so only the person's own limit applies.
      await as.mutation(api.channels.linqInbound.startPairing, { handle: `+1415555020${i}` });
    }
    await expect(as.mutation(api.channels.linqInbound.startPairing, { handle: "+14155550299" })).rejects.toThrow(/Too many pairing codes\. Try again in \d+ minutes?/);
  });

  test("a number gets at most 3 codes an hour, across people, and a refusal spends nothing", async () => {
    const { t } = await world();
    const people = await t.run(async (ctx: any) => Promise.all([1, 2, 3, 4].map((i) => ctx.db.insert("users", { name: `P${i}` }))));
    for (let i = 0; i < PAIR_CODES_PER_NUMBER_PER_HOUR; i++) {
      await t.withIdentity({ subject: people[i] }).mutation(api.channels.linqInbound.startPairing, { handle: PHONE });
    }
    await expect(t.withIdentity({ subject: people[3] }).mutation(api.channels.linqInbound.startPairing, { handle: PHONE })).rejects.toThrow(/Too many pairing codes/);
    // The refused person still has their own hour: another number works.
    await t.withIdentity({ subject: people[3] }).mutation(api.channels.linqInbound.startPairing, { handle: "+14155550300" });
    // And a fourth person's code for this number was never issued.
    const forPhone = await t.run((ctx: any) => ctx.db.query("phone_links").withIndex("by_handle", (q: any) => q.eq("handle", PHONE)).collect());
    expect(forPhone).toHaveLength(PAIR_CODES_PER_NUMBER_PER_HOUR);
  });
});

describe("compliance", () => {
  test("STOP opts out before anything else, confirms once, and later texts wake nothing", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const r = await inbound(t, "stop");
    expect(r.body.outcome).toBe("stop");
    expect(sentText(sends()[0])).toBe(STOP_REPLY);
    const link = await t.run((ctx: any) => ctx.db.query("phone_links").first());
    expect(link.opted_out_at).toBeNumber();
    calls = [];
    expect((await inbound(t, "are you there")).body.outcome).toBe("opted_out");
    expect(sends()).toHaveLength(0);
    const res = await t.mutation(internal.channels.textRail.textMe, { user_id: ash, body: "build is green" });
    expect(res).toMatchObject({ ok: false });
    expect((await inbound(t, "START")).body.outcome).toBe("start");
  });
});

describe("agent texts", () => {
  test("a person gets at most TEXT_ME_PER_HOUR agent texts an hour", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    calls = [];
    for (let i = 0; i < TEXT_ME_PER_HOUR; i++) {
      expect(await t.mutation(internal.channels.textRail.textMe, { user_id: ash, body: `update ${i}` })).toMatchObject({ ok: true });
    }
    const over = await t.mutation(internal.channels.textRail.textMe, { user_id: ash, body: "one too many" });
    expect(over).toMatchObject({ ok: false });
    expect((over as any).error).toMatch(/this hour/);
  });
});

describe("a paired person's text", () => {
  test("reaches a private personal anchor, saying it came by text and goes back by text", async () => {
    const { t, ash, anchorConv } = await world();
    await pair(t, ash);
    const r = await inbound(t, "what's blocking the release?");
    expect(r.body.outcome).toBe("delivered");
    const pending = await t.run((ctx: any) => ctx.db.query("pending_messages").collect());
    expect(pending).toHaveLength(1);
    expect(pending[0].conversation_id).toBe(anchorConv);
    expect(pending[0].content).toContain("came by text");
    expect(pending[0].content).toContain("cast text me");
    expect(pending[0].content).toContain("what's blocking the release?");
    const row = (await rows(t)).find((m: any) => m.linq_message_id === r.id);
    expect(row).toMatchObject({ status: "delivered_to_anchor", conversation_id: anchorConv, user_id: ash });
  });

  test("a duplicate delivery (webhook retry) is a no-op", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    await inbound(t, "ping", { id: "dup-1" });
    const again = await inbound(t, "ping", { id: "dup-1" });
    expect(again.body.outcome).toBe("duplicate");
    expect(await t.run((ctx: any) => ctx.db.query("pending_messages").collect())).toHaveLength(1);
  });

  test("is refused for a team-visible anchor, naming why, once", async () => {
    const { t, ash } = await world({ anchor: "team" });
    await pair(t, ash);
    const r = await inbound(t, "read my mail");
    expect(r.body.outcome).toBe("refused_team_visible");
    expect(sentText(sends()[0])).toContain(PERSONAL_DATA_BLOCK_WORDS.team_visible);
    expect(await t.run((ctx: any) => ctx.db.query("pending_messages").collect())).toHaveLength(0);
    calls = [];
    expect((await inbound(t, "hello?")).body.outcome).toBe("refused_team_visible_quiet");
    expect(sends()).toHaveLength(0);
  });

  test("with no personal anchor gets a refusal and wakes nothing", async () => {
    const { t, ash } = await world({ anchor: "none" });
    await pair(t, ash);
    expect((await inbound(t, "hi")).body.outcome).toBe("refused_no_anchor");
    expect(await t.run((ctx: any) => ctx.db.query("pending_messages").collect())).toHaveLength(0);
  });
});

describe("decisions by text", () => {
  async function askAndText(t: any, ash: any) {
    const d = await t.run((ctx: any) =>
      askCore(ctx, { userId: ash }, { session_id: "work-s", question: "Ship the billing fix now?", options: [{ label: "Ship it" }, { label: "Wait for review" }], context_md: "Why.", category: "approach" }),
    );
    expect(d.error).toBeUndefined();
    const staged = (await outbound(t)).find((r: any) => r.kind === "decision");
    expect(staged).toMatchObject({ status: "queued", decision_id: d.id });
    await t.run((ctx: any) => ctx.db.patch(staged._id, { due_at: Date.now() }));
    await t.mutation(internal.channels.textRail.flush, { message_id: staged._id });
    await drain(t);
    return { d, staged };
  }

  test("a card texts its question with numbered options, and a reply of 2 answers it", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const { d, staged } = await askAndText(t, ash);
    const text = sentText(sends()[0]);
    expect(text).toContain("Ship the billing fix now?");
    expect(text).toContain("1. Ship it\n2. Wait for review");
    const sent = (await outbound(t)).find((r: any) => r._id === staged._id);
    expect(sent.status).toBe("sent");
    calls = [];
    const r = await inbound(t, "2", { reply_to: sent.linq_message_id });
    expect(r.body.outcome).toBe("decision_answered");
    const row = await t.run((ctx: any) => ctx.db.get(d.id));
    expect(row).toMatchObject({ status: "answered", answer_index: 1 });
    expect(sentText(sends()[0])).toContain("Wait for review");
  });

  test("a word reply to a decision text reaches the anchor with the decision id", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const { d, staged } = await askAndText(t, ash);
    const sent = (await outbound(t)).find((r: any) => r._id === staged._id);
    const r = await inbound(t, "what does review cover?", { reply_to: sent.linq_message_id });
    expect(r.body.outcome).toBe("delivered");
    const pending = await t.run((ctx: any) => ctx.db.query("pending_messages").collect());
    expect(pending[0].content).toContain(d.short_id);
  });

  test("a card answered before the hold ends is not texted", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const d = await t.run((ctx: any) =>
      askCore(ctx, { userId: ash }, { session_id: "work-s", question: "Ship?", options: [{ label: "Yes" }, { label: "No" }], context_md: "Why.", category: "approach" }),
    );
    await t.run(async (ctx: any) => {
      await answerCore(ctx, { userId: ash }, { decision_id: d.short_id, answer_index: 0 });
    });
    const staged = (await outbound(t)).find((r: any) => r.kind === "decision");
    await t.run((ctx: any) => ctx.db.patch(staged._id, { due_at: Date.now() }));
    await t.mutation(internal.channels.textRail.flush, { message_id: staged._id });
    expect((await outbound(t)).find((r: any) => r._id === staged._id).status).toBe("skipped");
  });
});

describe("sending", () => {
  test("a new chat always names codecast's line as from, and a link never rides its first message", async () => {
    await openChat(LINE, PHONE, "Your sign-in link is ready. Open https://codecast.sh/settings/phone to pair.");
    expect(calls[0]).toMatchObject({ method: "POST", path: "/v3/chats" });
    expect(calls[0].body.from).toBe(LINE);
    expect(sentText(calls[0])).toBe("Your sign-in link is ready.");
    expect(sentText(calls[1])).toContain("https://codecast.sh");
    expect(calls[1].path).toMatch(/^\/v3\/chats\/chat-new-\d+\/messages$/);
  });

  test("a link Linq still refuses as a first message (1005) goes again behind the fixed opener", async () => {
    let refused = false;
    respond = (c) => {
      if (c.path === "/v3/chats" && !refused) {
        refused = true;
        return json({ error: { code: 1005, message: "first message cannot contain a link" } }, 400);
      }
      return null;
    };
    await openChat(LINE, PHONE, "Hello there friend");
    expect(calls.filter((c) => c.path === "/v3/chats").every((c) => c.body.from === LINE)).toBe(true);
    expect(sentText(calls[1])).toBe(LINQ_OPENER);
    expect(splitForNewChat("no links here")).toBeNull();
  });

  test("codecast never opens a chat on its own: every reply goes into the chat the person opened, never through auto-routing", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    await t.mutation(internal.channels.textRail.textMe, { user_id: ash, body: "build is green" });
    await drain(t);
    expect(calls.some((c) => c.path === "/v3/messages")).toBe(false);
    expect(calls.some((c) => c.path === "/v3/chats")).toBe(false);
    expect(sends()[0].path).toBe(`/v3/chats/${CHAT}/messages`);
    // An outbound row with no chat is refused rather than opened.
    const id = await t.run((ctx: any) => ctx.db.insert("channel_messages", { direction: "outbound", kind: "text", status: "sending", body: "hi", handle: "+12025550111", created_at: 1, updated_at: 1 }));
    calls = [];
    await t.action(internal.channels.linq.deliver, { message_id: id });
    expect(calls).toHaveLength(0);
    expect((await t.run((ctx: any) => ctx.db.get(id))).status).toBe("skipped");
  });

  test("DELIVERY_LIMITED holds texts and recovery releases them", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    await t.mutation(internal.channels.linqInbound.handleEvent, { event: "phone_number.status_updated", data: { phone_number: LINE, new_reputation: "CRITICAL" } });
    await t.mutation(internal.channels.textRail.textMe, { user_id: ash, body: "build is green" });
    await drain(t);
    expect(sends()).toHaveLength(0);
    expect((await outbound(t)).at(-1).status).toBe("held");
    await t.mutation(internal.channels.linqInbound.handleEvent, { event: "phone_number.status_updated", data: { phone_number: LINE, reputation: { state: "HEALTHY" } } });
    await drain(t);
    expect(sends()).toHaveLength(1);
    expect((await outbound(t)).at(-1).status).toBe("sent");
  });
});

describe("round-2 edges", () => {
  test("held texts past one page all go out, a page per mutation", async () => {
    const { t, ash } = await world();
    await t.run(async (ctx: any) => {
      for (let i = 0; i < 205; i++) {
        await ctx.db.insert("channel_messages", { direction: "outbound", kind: "text", status: "held", user_id: ash, body: `t${i}`, created_at: i, updated_at: i });
      }
    });
    const byStatus = async (s: string) => (await rows(t)).filter((r: any) => r.status === s).length;
    expect(await t.run((ctx: any) => releaseHeldTexts(ctx))).toBe(200);
    expect(await byStatus("held")).toBe(5);
    await t.mutation(internal.channels.textRail.releaseHeld, {});
    expect(await byStatus("held")).toBe(0);
  });

  test("a late delivery result never overwrites a finished status", async () => {
    const { t, ash } = await world();
    const id = await t.run((ctx: any) =>
      ctx.db.insert("channel_messages", { direction: "outbound", kind: "text", status: "delivered", user_id: ash, body: "hi", created_at: 1, updated_at: 1 }),
    );
    await t.mutation(internal.channels.linq.markOutbound, { message_id: id, status: "skipped", error: "late" });
    const row = await t.run((ctx: any) => ctx.db.get(id));
    expect(row.status).toBe("delivered");
    expect(row.error).toBeUndefined();
  });

  test("deleting the account removes texts its number sent before pairing, and nobody else's", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    await t.run(async (ctx: any) => {
      await ctx.db.insert("channel_messages", { direction: "inbound", kind: "stranger", status: "received", handle: PHONE, body: "hello?", created_at: 1, updated_at: 1 });
      await ctx.db.insert("channel_messages", { direction: "inbound", kind: "stranger", status: "received", handle: "+15550000999", body: "other", created_at: 1, updated_at: 1 });
    });
    await t.withIdentity({ subject: ash }).mutation(api.channels.linqInbound.startTokenPairing, {});
    await t.run(async (ctx: any) => {
      while (await purgeAccountPass(ctx, ash));
    });
    expect(await t.run((ctx) => ctx.db.query("phone_pair_tokens").collect())).toHaveLength(0);
    const left = await rows(t);
    expect(left.map((r: any) => r.handle)).toEqual(["+15550000999"]);
  });
});

describe("reconciler", () => {
  test("replays a text the webhook missed, once, and holds the cursor when a call fails", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    let fail = true;
    respond = (c) => {
      if (c.method === "GET" && c.path.startsWith("/v3/chats?")) {
        return fail ? json({ error: "boom" }, 500) : json({ chats: [{ id: CHAT, updated_at: new Date().toISOString(), is_group: false }] });
      }
      if (c.method === "GET" && c.path.startsWith(`/v3/chats/${CHAT}/messages`)) {
        return json({ messages: [{ id: "missed-1", is_from_me: false, parts: [{ type: "text", value: "did you get this?" }], from_handle: { handle: PHONE } }] });
      }
      return null;
    };
    const failed = await t.action(internal.channels.linqInbound.reconcile, {});
    expect(failed.advanced).toBe(false);
    const line1 = await t.run((ctx: any) => ctx.db.query("linq_lines").first());
    expect(line1.reconcile_since).toBeUndefined();

    fail = false;
    const ok = await t.action(internal.channels.linqInbound.reconcile, {});
    expect(ok).toMatchObject({ advanced: true, messages: 1 });
    await drain(t);
    const pending = await t.run((ctx: any) => ctx.db.query("pending_messages").collect());
    expect(pending).toHaveLength(1);
    expect(pending[0].content).toContain("did you get this?");
    const line2 = await t.run((ctx: any) => ctx.db.query("linq_lines").first());
    expect(line2.reconcile_since).toBeString();
    expect(line2.reconcile_chat_cursors).toEqual({ [CHAT]: "missed-1" });

    // A second run with the same window replays nothing new.
    await t.run((ctx: any) => ctx.db.patch(line2._id, { reconcile_since: undefined, reconcile_chat_cursors: {} }));
    await t.action(internal.channels.linqInbound.reconcile, {});
    expect(await t.run((ctx: any) => ctx.db.query("pending_messages").collect())).toHaveLength(1);
  });
});

describe("Settings > Phone (myPhone and the store's dispatch writes)", () => {
  const dispatch = (as: any, action: string, args: unknown[]) => as.mutation(api.dispatch.dispatch, { action, args });

  test("walks unpaired, pairing, paired, opted out and unpaired, with the code only in the press's own answer", async () => {
    const { t, ash, anchorConv } = await world();
    const as = t.withIdentity({ subject: ash });
    expect(await as.query(api.channels.linqInbound.myPhone, {})).toMatchObject({ line: LINE, handle: null, verified: false, agent_id: anchorConv, agent_block: null });

    const started = await dispatch(as, "startPhonePairing", ["(415) 555-1234"]);
    expect(started.code).toMatch(/^\d{6}$/);
    expect(started.line).toBe(LINE);
    const pairing = await as.query(api.channels.linqInbound.myPhone, {});
    expect(pairing).toMatchObject({ handle: PHONE, verified: false, pairing_until: expect.any(Number) });
    expect(JSON.stringify(pairing)).not.toContain(started.code);

    expect((await inbound(t, started.code)).body.outcome).toBe("paired");
    expect(await as.query(api.channels.linqInbound.myPhone, {})).toMatchObject({ handle: PHONE, verified: true, opted_out: false, pairing_until: null, text_decisions: true, text_blocked: true, text_deploy_failed: false });

    await dispatch(as, "setPhoneTextKinds", [{ text_deploy_failed: true, text_blocked: false }]);
    expect(await as.query(api.channels.linqInbound.myPhone, {})).toMatchObject({ text_decisions: true, text_blocked: false, text_deploy_failed: true });

    await inbound(t, "STOP");
    expect(await as.query(api.channels.linqInbound.myPhone, {})).toMatchObject({ verified: true, opted_out: true });

    await dispatch(as, "unpairPhone", []);
    expect(await as.query(api.channels.linqInbound.myPhone, {})).toMatchObject({ handle: null, verified: false, opted_out: false });
  });

  test("names why a text would not reach the personal agent, and setPrivacy clears it", async () => {
    const team = await world({ anchor: "team" });
    const as = team.t.withIdentity({ subject: team.ash });
    expect(await as.query(api.channels.linqInbound.myPhone, {})).toMatchObject({ agent_id: team.anchorConv, agent_block: "team_visible" });
    await dispatch(as, "setPrivacy", [team.anchorConv, true]);
    expect(await as.query(api.channels.linqInbound.myPhone, {})).toMatchObject({ agent_block: null });

    const none = await world({ anchor: "none" });
    expect(await none.t.withIdentity({ subject: none.ash }).query(api.channels.linqInbound.myPhone, {})).toMatchObject({ agent_id: null, agent_block: "no_anchor" });
  });
});

describe("approval cards by text", () => {
  test("a protected card (a send, a deploy, a spend) is never answered by a number: the text cannot show what it approves", () => {
    const card = { question: "Send this iMessage to Sam?", short_id: "sd-1", kind: "single", options: [{ label: "Send" }, { label: "Don't send" }] };
    expect(answerableByNumber({ ...card, category: "external" })).toBe(false);
    expect(decisionText({ ...card, category: "external" }, "Mail agent")).toEndWith("Open codecast to answer.");
    expect(answerableByNumber({ ...card, category: "approach" })).toBe(true);
    expect(decisionText({ ...card, category: "approach" }, "Mail agent")).toContain("2. Don't send");
  });
});

describe("what the line trusts", () => {
  test("a text that does not name the line it reached is not answered on a shared account", async () => {
    const { t } = await world();
    const r = await t.mutation(internal.channels.linqInbound.handleEvent, {
      event: "message.received",
      data: { id: "no-line-1", parts: [{ type: "text", value: "hi" }], sender_handle: { handle: PHONE }, chat: { id: CHAT, is_group: false } },
    });
    expect(r.outcome).toBe("not_our_line");
    expect(sends()).toHaveLength(0);
  });

  test("a reply to a decision text codecast sent someone else answers nothing", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const d = await t.run((ctx: any) =>
      askCore(ctx, { userId: ash }, { session_id: "work-s", question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }], context_md: "Why.", category: "approach" }),
    );
    const other = await t.run((ctx: any) => ctx.db.insert("users", { name: "Sam", email: "sam@example.dev" }));
    await t.run((ctx: any) =>
      ctx.db.insert("channel_messages", {
        direction: "outbound", kind: "decision", status: "sent", linq_message_id: "sams-card", user_id: other, decision_id: d.id, body: "Ship it?", created_at: 1, updated_at: 1,
      }),
    );
    calls = [];
    const r = await inbound(t, "2", { reply_to: "sams-card" });
    expect(r.body.outcome).not.toBe("decision_answered");
    expect((await t.run((ctx: any) => ctx.db.get(d.id))).status).toBe("pending");
  });

  test("the reconciler keeps cursors only for chats it read and chats a paired person owns", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const line = await t.run((ctx: any) => ctx.db.query("linq_lines").first());
    await t.mutation(internal.channels.linqInbound.saveReconcileState, {
      line_id: line._id,
      cursors: { [CHAT]: "m-1", "stranger-chat": "m-2", "read-chat": "m-3" },
      read: ["read-chat"],
    });
    const after = await t.run((ctx: any) => ctx.db.get(line._id));
    expect(after.reconcile_chat_cursors).toEqual({ [CHAT]: "m-1", "read-chat": "m-3" });
  });
});

describe("agents texting people, and replies back to the session", () => {
  const JO_PHONE = "+14155559876";
  const JO_CHAT = "chat-jo";

  async function withJo(t: any, team: any) {
    return t.run(async (ctx: any) => {
      const jo = await ctx.db.insert("users", { name: "Jo", email: "jo@example.dev", github_username: "jo" });
      await ctx.db.insert("team_memberships", { user_id: jo, team_id: team, role: "member", joined_at: 1, visibility: "full" });
      return jo;
    });
  }

  async function pairJo(t: any, jo: any) {
    const { code } = await t.run((ctx: any) => issuePairCode(ctx, jo, JO_PHONE));
    expect((await inbound(t, code, { from: JO_PHONE, chat: JO_CHAT })).body.outcome).toBe("paired");
    calls = [];
  }

  const text = (t: any, from: any, to: string, body: string, conversation_id?: any) =>
    t.run((ctx: any) => textPersonCore(ctx, from, { to, body, conversation_id })).then(async (r: any) => {
      await drain(t);
      return r;
    });

  const pendings = (t: any) => t.run((ctx: any) => ctx.db.query("pending_messages").collect());

  test("an agent's text says whose agent and which session, and an iMessage reply to it goes back to that session", async () => {
    const { t, ash, work, anchorConv } = await world();
    await pair(t, ash);
    expect(await text(t, ash, "me", "Drop the staging table? Reply yes or no.", work)).toMatchObject({ ok: true, to: "me" });
    expect(sentText(sends()[0])).toBe("Your agent · Billing fix\n\nDrop the staging table? Reply yes or no.");
    const asked = (await outbound(t)).find((r: any) => r.kind === "text")!;

    const r = await inbound(t, "yes, drop it", { reply_to: asked.linq_message_id });
    expect(r.body.outcome).toBe("delivered_to_session");
    const [p] = await pendings(t);
    expect(p.conversation_id).toBe(work);
    expect(p.conversation_id).not.toBe(anchorConv);
    expect(p.content).toContain("Ash (your person) replied by text");
    expect(p.content).toContain("Drop the staging table? Reply yes or no.");
    expect(p.content).not.toContain("Billing fix");
    expect(p.content).toContain("cast text me");
    expect(p.content.endsWith("yes, drop it")).toBe(true);
    expect((await rows(t)).find((m: any) => m.linq_message_id === r.id)).toMatchObject({ status: "delivered_to_session", conversation_id: work, reply_to: asked.linq_message_id });
  });

  test("a plain text soon after an agent's text answers it, the next line keeps the thread, and after the window it goes to the personal agent", async () => {
    const { t, ash, work, anchorConv } = await world();
    await pair(t, ash);
    await text(t, ash, "me", "Which region, us or eu?", work);
    expect((await inbound(t, "eu")).body.outcome).toBe("delivered_to_session");
    expect((await inbound(t, "and keep the old bucket")).body.outcome).toBe("delivered_to_session");
    expect((await pendings(t)).map((p: any) => p.conversation_id)).toEqual([work, work]);

    await t.run(async (ctx: any) => {
      for (const r of await ctx.db.query("channel_messages").collect()) await ctx.db.patch(r._id, { created_at: r.created_at - REPLY_WINDOW_MS - 60_000 });
    });
    expect((await inbound(t, "what's on my plate today?")).body.outcome).toBe("delivered");
    expect((await pendings(t)).at(-1).conversation_id).toBe(anchorConv);
  });

  test("an agent text with no session behind it is not a thread: the reply goes to the personal agent", async () => {
    const { t, ash, anchorConv } = await world();
    await pair(t, ash);
    await text(t, ash, "me", "Deploy is green.");
    expect(sentText(sends()[0])).toBe("Your agent\n\nDeploy is green.");
    expect((await inbound(t, "thanks")).body.outcome).toBe("delivered");
    expect((await pendings(t))[0].conversation_id).toBe(anchorConv);
  });

  test("an agent texts a teammate by handle, and the teammate's reply comes back into the sender's session", async () => {
    const { t, ash, team, work } = await world();
    const jo = await withJo(t, team);
    await pairJo(t, jo);
    expect(await text(t, ash, "@jo", "Your PR's checks are red on main. Fix or revert?", work)).toMatchObject({ ok: true, to: "@jo" });
    const sent = sends()[0];
    expect(sent.path).toBe(`/v3/chats/${JO_CHAT}/messages`);
    expect(sentText(sent)).toBe("Ash's agent · Billing fix\n\nYour PR's checks are red on main. Fix or revert?");
    const row = (await outbound(t)).find((r: any) => r.kind === "text")!;
    expect(row).toMatchObject({ user_id: jo, from_user_id: ash, conversation_id: work });

    const r = await inbound(t, "revert it", { from: JO_PHONE, chat: JO_CHAT });
    expect(r.body.outcome).toBe("delivered_to_session");
    const [p] = await pendings(t);
    expect(p.conversation_id).toBe(work);
    expect(p.content).toContain("Jo (@jo) replied by text");
    expect(p.content).toContain("cast text @jo");
  });

  test("a teammate's thread ends when the agent's text leaves the window, however often they reply", async () => {
    const { t, ash, team, work } = await world();
    const jo = await withJo(t, team);
    await pairJo(t, jo);
    await text(t, ash, "@jo", "Fix or revert?", work);
    const ageAll = (ms: number) =>
      t.run(async (ctx: any) => {
        for (const r of await ctx.db.query("channel_messages").collect()) await ctx.db.patch(r._id, { created_at: r.created_at - ms });
      });
    const outcomes: string[] = [];
    for (let i = 0; i < 4; i++) {
      outcomes.push((await inbound(t, `line ${i}`, { from: JO_PHONE, chat: JO_CHAT })).body.outcome);
      await ageAll(REPLY_WINDOW_MS / 2 + 60_000);
    }
    expect(outcomes.slice(0, 2)).toEqual(["delivered_to_session", "delivered_to_session"]);
    expect(outcomes.slice(2)).not.toContain("delivered_to_session");
    expect((await pendings(t)).filter((p: any) => p.conversation_id === work)).toHaveLength(2);
  });

  test("a bare number replying to an agent's text goes to that agent, not to an open decision", async () => {
    const { t, ash, work } = await world();
    await pair(t, ash);
    const d = await t.run((ctx: any) =>
      askCore(ctx, { userId: ash }, { session_id: "work-s", question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }], context_md: "Why.", category: "approach" }),
    );
    await t.run((ctx: any) =>
      ctx.db.insert("channel_messages", { direction: "outbound", kind: "decision", status: "sent", linq_message_id: "card", user_id: ash, decision_id: d.id, body: "Ship it?", created_at: Date.now() - 60_000, updated_at: 1 }),
    );
    await text(t, ash, "me", "Which of the two exports, 1 or 2?", work);
    const asked = (await outbound(t)).find((r: any) => r.kind === "text")!;
    expect((await inbound(t, "2", { reply_to: asked.linq_message_id })).body.outcome).toBe("delivered_to_session");
    expect((await inbound(t, "1")).body.outcome).toBe("delivered_to_session");
    expect((await t.run((ctx: any) => ctx.db.get(d.id))).status).toBe("pending");
    expect((await pendings(t)).map((p: any) => p.conversation_id)).toEqual([work, work]);
  });

  test("six digits from a paired phone answer the agent, unless a pairing code is waiting", async () => {
    const { t, ash, work } = await world();
    await pair(t, ash);
    await text(t, ash, "me", "What is the login code?", work);
    const asked = (await outbound(t)).find((r: any) => r.kind === "text")!;
    // More than the wrong codes an hour allows, so none of them counted as one.
    for (let i = 0; i < 6; i++) expect((await inbound(t, "120778", { reply_to: asked.linq_message_id })).body.outcome).toBe("delivered_to_session");
    expect((await inbound(t, "120 779")).body.outcome).toBe("delivered_to_session");
    const got = await pendings(t);
    expect(got.map((p: any) => p.conversation_id)).toEqual(Array(7).fill(work));
    expect(got[0].content).toContain("120778");
    expect(got[6].content).toContain("120 779");
    const bodies = async () => (await rows(t)).filter((r: any) => r.direction === "inbound").map((r: any) => r.body);
    expect((await bodies()).slice(-2)).toEqual(["120778", "120 779"]);

    const { code } = await t.withIdentity({ subject: ash }).mutation(api.channels.linqInbound.startPairing, { handle: PHONE });
    expect((await inbound(t, code)).body.outcome).toBe("paired");
    expect((await bodies()).at(-1)).toBe("[pairing code]");
    expect((await inbound(t, "120778", { reply_to: asked.linq_message_id })).body.outcome).toBe("delivered_to_session");

    // A code that ran out no longer claims the person's replies.
    await t.withIdentity({ subject: ash }).mutation(api.channels.linqInbound.startPairing, { handle: PHONE });
    await t.run(async (ctx: any) => {
      for (const l of await ctx.db.query("phone_links").collect()) await ctx.db.patch(l._id, { pair_code_expires_at: Date.now() - 1 });
    });
    expect((await inbound(t, "120778", { reply_to: asked.linq_message_id })).body.outcome).toBe("delivered_to_session");
  });

  test("refuses an unknown handle, a teammate who never paired, one who turned teammates off, and a seventh text from one teammate in an hour", async () => {
    const { t, ash, team } = await world();
    expect(await text(t, ash, "@nobody", "hi")).toMatchObject({ ok: false, error: expect.stringContaining("No one called @nobody") });
    const jo = await withJo(t, team);
    expect(await text(t, ash, "@jo", "hi")).toMatchObject({ ok: false, error: expect.stringContaining("has not paired a phone") });
    await pairJo(t, jo);
    for (let i = 0; i < TEXT_TEAMMATE_PER_HOUR; i++) expect(await text(t, ash, "@jo", `ping ${i}`)).toMatchObject({ ok: true });
    expect(await text(t, ash, "@jo", "one more")).toMatchObject({ ok: false, error: expect.stringContaining("this hour") });
    await t.run(async (ctx: any) => {
      const l = await ctx.db.query("phone_links").withIndex("by_user", (q: any) => q.eq("user_id", jo)).first();
      await ctx.db.patch(l._id, { text_from_team: false });
    });
    expect(await text(t, ash, "@jo", "hi")).toMatchObject({ ok: false, error: expect.stringContaining("turned off texts from teammates' agents") });
  });

  test("a person outside the sender's teams can't be texted, even by their exact handle", async () => {
    const { t, ash } = await world();
    await t.run(async (ctx: any) => {
      const other = await ctx.db.insert("teams", { name: "Other", invite_code: "OTHER123", created_at: 1 });
      const sam = await ctx.db.insert("users", { name: "Sam", email: "sam@example.dev", github_username: "sam" });
      await ctx.db.insert("team_memberships", { user_id: sam, team_id: other, role: "member", joined_at: 1, visibility: "full" });
    });
    expect(await text(t, ash, "@sam", "hi")).toMatchObject({ ok: false, error: expect.stringContaining("No one called @sam") });
  });
});
