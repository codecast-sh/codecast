// The world the linq tests share: Linq's API faked at fetch, one person with a
// personal anchor, and signed webhook texts. A testkit (two dots), so the
// Convex bundler does not deploy it.
import { afterEach, beforeEach, expect } from "bun:test";
import { convexTest } from "convex-test";
import schema from "../schema";
import { allModules } from "../testModules.testkit";
import { internal } from "../_generated/api";
import { hmacSha256Hex } from "../lib/hmac";
import { issuePairCode } from "./linqInbound";

export const SECRET = "linq_webhook_test_secret";
export const LINE = "+14155550000";
export const PHONE = "+14155551234";
export const CHAT = "chat-ash";

export type Call = { method: string; path: string; body: any };
export const calls: Call[] = [];
let savedFetch: typeof fetch;
let savedEnv: Record<string, string | undefined> = {};
let nextId = 0;
// Per-test overrides: a function answering a call before the default does.
let respond: ((c: Call) => Response | null) | null = null;
export const respondWith = (fn: typeof respond) => {
  respond = fn;
};
export const clearCalls = () => {
  calls.length = 0;
};

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Fakes Linq's API and its keys around every test of the file that calls it. */
export function fakeLinq() {
  beforeEach(() => {
    clearCalls();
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
}

export async function world(opts: { anchor?: "private" | "team" | "none" } = {}) {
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
export async function drain(t: any) {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 5));
    await t.finishInProgressScheduledFunctions();
  }
}

let msgSeq = 0;
export async function inbound(t: any, text: string, extra: { from?: string; group?: boolean; line?: string; chat?: string; id?: string; reply_to?: string; ts?: number; sign?: string } = {}) {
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

export const rows = (t: any) => t.run((ctx: any) => ctx.db.query("channel_messages").collect());
export const outbound = async (t: any) => (await rows(t)).filter((r: any) => r.direction === "outbound");
export const sends = () => calls.filter((c) => c.method === "POST" && (c.path === "/v3/chats" || /\/messages$/.test(c.path)));
export const sentText = (c: Call) => (c.body.message.parts[0] as any).value as string;

export async function pair(t: any, ash: any) {
  const { code } = await t.run((ctx: any) => issuePairCode(ctx, ash, PHONE));
  const r = await inbound(t, code);
  expect(r.body.outcome).toBe("paired");
  clearCalls();
}
