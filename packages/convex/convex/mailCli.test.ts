// `cast mail` through /cli/mail/* (mailCli.ts) under convex-test, with Whisk
// faked at fetch: a session others can read is refused before Whisk is
// called, a caller with no connection is told where to connect, a send files
// an approval card instead of sending, and a send naming the answered card
// reaches Whisk once with exactly the message the card showed.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { sealWhiskToken } from "./whisk";
import { WHISK_PROVIDER } from "./lib/whisk";
import { approvalContext, listQuery } from "./mailCli";

setDefaultTimeout(120_000);

const SECRET = "whisk-app-secret";
const ENV = { WHISK_APP_SECRET_CODECAST: SECRET, WHISK_CONVEX_URL: "https://fox.convex.cloud" };
const SCOPES = ["mail.read", "mail.draft", "mail.send", "mail.organize"];

type Call = { path: string; args: any };
let whiskCalls: Call[] = [];
const realFetch = globalThis.fetch;
const before: Record<string, string | undefined> = {};

const THREAD = { _id: "t1", account_id: "acct1", gmail_id: "g-thread-1", subject: "Lunch", snippet: "Are you free", participants: [{ name: "Ana", email: "ana@example.com" }], message_count: 1, last_at: Date.UTC(2026, 11, 4), is_unread: true, label_ids: ["INBOX"] };

beforeEach(() => {
  whiskCalls = [];
  for (const [key, value] of Object.entries(ENV)) {
    before[key] = process.env[key];
    process.env[key] = value;
  }
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (!url.startsWith("https://fox.convex.cloud/api/")) return new Response("{}", { status: 404 });
    const body = JSON.parse(String(init.body));
    expect(body.args.token).toBe("app-token-1");
    const { token: _token, ...args } = body.args;
    whiskCalls.push({ path: body.path, args });
    const value =
      body.path === "sync:getAccount" ? { accounts: [{ _id: "acct1", email: "me@example.com" }] }
      : body.path === "search:runFullSearch" ? { rows: [THREAD], cursor: null }
      : body.path === "dispatch:dispatch" && args.action === "sendMessage" ? { message_gmail_id: "g-msg-9", thread_gmail_id: "g-thread-9" }
      : null;
    return new Response(JSON.stringify({ status: "success", value }));
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function setup(opts: { connected?: boolean; conversation?: Record<string, unknown> } = {}) {
  const t = convexTest(schema, allModules);
  const secret = "cli-secret-1";
  const ids = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Ash", email: "ash@example.dev" } as any);
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken(secret), name: "mac", created_at: 1, last_used_at: 1, device_id: "dev1" } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: me,
      session_id: "s1",
      agent_type: "claude_code",
      started_at: 10,
      updated_at: 10,
      message_count: 0,
      status: "active",
      is_private: true,
      ...opts.conversation,
    } as any);
    if (opts.connected !== false) {
      await ctx.db.insert("app_installations", {
        provider: WHISK_PROVIDER,
        scope_user_id: me,
        connected_by: me,
        access_token_enc: await sealWhiskToken("app-token-1", SECRET),
        account_label: "me@example.com",
        granted_scopes: SCOPES,
        created_at: 1,
        updated_at: 1,
      } as any);
    }
    return { me, conv };
  });
  const api_token = presentToken(secret, "dev1");
  const post = async (verb: string, body: Record<string, unknown>) => {
    const res = await t.fetch(`/cli/mail/${verb}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token, ...body }) });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { t, post, ...ids };
}

const MESSAGE = { to: ["ana@example.com"], subject: "Lunch Friday", body: "Friday at noon works.\n\nAsh" };
const sends = () => whiskCalls.filter((c) => c.path === "dispatch:dispatch" && c.args.action === "sendMessage");

describe("privacy", () => {
  test("a team-visible session is refused with the reason, before Whisk is called", async () => {
    const { t, post, me } = await setup();
    await t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "Team", invite_code: "TEAM1234", created_at: 1 } as any);
      await ctx.db.insert("team_memberships", { user_id: me, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
      const conv = await ctx.db.query("conversations").first();
      await ctx.db.patch(conv!._id, { team_id: team, is_private: false });
    });
    const res = await post("ls", { session_id: "s1" });
    expect(res.body.code).toBe("NOT_PRIVATE");
    expect(res.body.error).toContain("Your team can read this session.");
    expect(res.body.error).toContain("a private session must do this step");
    expect(whiskCalls).toEqual([]);
  });

  test("a session with a share link is refused", async () => {
    const { post } = await setup({ conversation: { share_token: "tok" } });
    const res = await post("read", { session_id: "s1", thread: "g-thread-1" });
    expect(res.body.code).toBe("NOT_PRIVATE");
    expect(res.body.error).toContain("This session has a share link.");
    expect(whiskCalls).toEqual([]);
  });

  test("a private session reads its owner's mail", async () => {
    const { post } = await setup();
    const res = await post("ls", { session_id: "s1", unread: true, since: "2d" });
    expect(res.body.error).toBeUndefined();
    expect(res.body.query).toBe("in:inbox is:unread newer_than:2d");
    expect(res.body.threads[0]).toMatchObject({ id: "g-thread-1", subject: "Lunch", unread: true });
  });

  test("a plain terminal with no session is the person, and reads", async () => {
    const { post } = await setup();
    const res = await post("search", { query: "from:ana" });
    expect(res.body.threads).toHaveLength(1);
    expect(whiskCalls.find((c) => c.path === "search:runFullSearch")?.args).toEqual({ q: "from:ana" });
  });

  test("a session the server has not seen is refused", async () => {
    const { post } = await setup();
    const res = await post("ls", { session_id: "nope" });
    expect(res.body.code).toBe("SESSION_UNKNOWN");
  });
});

describe("not connected", () => {
  test("names Settings > Integrations > Mail", async () => {
    const { post } = await setup({ connected: false });
    const res = await post("ls", { session_id: "s1" });
    expect(res.body.code).toBe("NOT_CONNECTED");
    expect(res.body.error).toBe("Mail is not connected. Connect it in Settings > Integrations > Mail.");
  });
});

describe("sending", () => {
  test("send without an approval files a card showing the message and sends nothing", async () => {
    const { t, post } = await setup();
    const res = await post("send", { session_id: "s1", ...MESSAGE });
    expect(res.body.needs_approval).toMatch(/^sd-/);
    expect(res.body.message).toContain(`--approval ${res.body.needs_approval}`);
    expect(sends()).toEqual([]);
    const card: any = await t.run((ctx) => ctx.db.query("session_decisions").first());
    expect(card.question).toBe("Send this email to ana@example.com?");
    expect(card.options.map((o: any) => o.label)).toEqual(["Send", "Don't send"]);
    expect(card.context_md).toContain("**To:** ana@example.com");
    expect(card.context_md).toContain("**Subject:** Lunch Friday");
    expect(card.context_md).toContain("Friday at noon works.");
    expect(card.category).toBe("external");
    // Asking again reuses the open card.
    expect((await post("send", { session_id: "s1", ...MESSAGE })).body.needs_approval).toBe(res.body.needs_approval);
    expect(await t.run((ctx) => ctx.db.query("session_decisions").collect())).toHaveLength(1);
  });

  test("send from a plain terminal without an approval is refused", async () => {
    const { post } = await setup();
    const res = await post("send", MESSAGE);
    expect(res.body.code).toBe("NEEDS_SESSION");
    expect(sends()).toEqual([]);
  });

  test("a pending, declined or different-message approval sends nothing", async () => {
    const { t, post } = await setup();
    const ref = (await post("send", { session_id: "s1", ...MESSAGE })).body.needs_approval;
    expect((await post("send", { session_id: "s1", ...MESSAGE, approval: ref })).body.error).toContain("not answered yet");
    const card: any = await t.run((ctx) => ctx.db.query("session_decisions").first());
    await t.run((ctx) => ctx.db.patch(card._id, { status: "answered", answer_index: 1 }));
    expect((await post("send", { session_id: "s1", ...MESSAGE, approval: ref })).body.error).toContain("did not approve");
    await t.run((ctx) => ctx.db.patch(card._id, { answer_index: 0 }));
    const changed = await post("send", { session_id: "s1", ...MESSAGE, body: "Actually, Saturday.", approval: ref });
    expect(changed.body.code).toBe("NOT_APPROVED");
    expect(changed.body.error).toContain("approved a different message");
    expect(sends()).toEqual([]);
  });

  test("send naming the answered card reaches Whisk with exactly that message, keyed by the card", async () => {
    const { t, post } = await setup();
    const ref = (await post("send", { session_id: "s1", ...MESSAGE })).body.needs_approval;
    const card: any = await t.run((ctx) => ctx.db.query("session_decisions").first());
    await t.run((ctx) => ctx.db.patch(card._id, { status: "answered", answer_index: 0 }));
    const res = await post("send", { session_id: "s1", ...MESSAGE, approval: ref });
    expect(res.body).toMatchObject({ sent: "g-msg-9", thread: "g-thread-9", approval: ref });
    expect(sends()).toHaveLength(1);
    const [sent] = sends()[0].args.args;
    expect(sent).toMatchObject({ account_id: "acct1", to: [{ email: "ana@example.com" }], subject: "Lunch Friday", body_text: MESSAGE.body });
    // The same approval again carries the same key, which Whisk lands once.
    await post("send", { session_id: "s1", ...MESSAGE, approval: ref });
    expect(sends()[1].args.args[0].client_id).toBe(sent.client_id);
  });

  test("a draft needs no approval", async () => {
    const { t, post } = await setup();
    const res = await post("draft", { session_id: "s1", ...MESSAGE });
    expect(res.body.error).toBeUndefined();
    const saved = whiskCalls.find((c) => c.path === "dispatch:dispatch" && c.args.action === "saveDraft");
    expect(saved?.args.args[0]).toMatchObject({ subject: "Lunch Friday", mode: "new" });
    expect(await t.run((ctx) => ctx.db.query("session_decisions").collect())).toHaveLength(0);
  });
});

describe("pieces", () => {
  test("ls builds a Gmail query", () => {
    expect(listQuery({})).toBe("in:inbox");
    expect(listQuery({ all: true })).toBe("newer_than:7d");
    expect(listQuery({ since: "36h", from: "Ana Ruiz" })).toBe('in:inbox newer_than:2d from:"Ana Ruiz"');
    expect(listQuery({ since: "2026-12-01", all: true })).toBe("after:2026/12/01");
    expect(listQuery({ since: "soon" })).toEqual({ error: expect.stringContaining("--since") });
  });

  test("the card fences a body holding backticks", () => {
    const md = approvalContext({ to: ["a@b.co"], subject: "s", body: "```js\nx\n```" });
    expect(md).toContain("````text\n```js\nx\n```\n````");
  });
});
