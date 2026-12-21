// `cast imsg`'s two server checks under convex-test: /cli/imsg/access runs
// the same privacy rule `cast mail` does, and /cli/imsg/send files a card
// showing the text, then hands back one send key only for that card
// answered Send and still showing that message.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { approvalContext, sendKeyFor } from "./imsgCli";

setDefaultTimeout(120_000);

async function setup(opts: { conversation?: Record<string, unknown> } = {}) {
  const t = convexTest(schema, allModules);
  const secret = "cli-secret-1";
  const ids = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Ash", email: "ash@example.dev" } as any);
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken(secret), name: "mac", created_at: 1, last_used_at: 1, device_id: "dev1" } as any);
    const other = await ctx.db.insert("users", { name: "Sam", email: "sam@example.dev" } as any);
    await ctx.db.insert("conversations", {
      user_id: me, session_id: "s1", agent_type: "claude_code", started_at: 10, updated_at: 10, message_count: 0, status: "active", is_private: true,
      ...opts.conversation,
    } as any);
    await ctx.db.insert("conversations", {
      user_id: other, session_id: "theirs", agent_type: "claude_code", started_at: 10, updated_at: 10, message_count: 0, status: "active", is_private: true,
    } as any);
    return { me, other };
  });
  const api_token = presentToken(secret, "dev1");
  const post = async (verb: string, body: Record<string, unknown>) => {
    const res = await t.fetch(`/cli/imsg/${verb}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token, ...body }) });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { t, post, ...ids };
}

const TEXT = { to: "Andriana (+15551230001)", text: "Running ten minutes late" };

describe("access", () => {
  test("a private session of the owner may read", async () => {
    const { post } = await setup();
    expect((await post("access", { session_id: "s1" })).body).toEqual({ ok: true });
  });

  test("a call naming no session is refused", async () => {
    const { post } = await setup();
    expect((await post("access", {})).body.code).toBe("NEEDS_SESSION");
  });

  test("a session with a share link is refused, naming Messages", async () => {
    const { post } = await setup({ conversation: { share_token: "tok" } });
    const res = await post("access", { session_id: "s1" });
    expect(res.body.code).toBe("NOT_PRIVATE");
    expect(res.body.error).toContain("This session has a share link.");
    expect(res.body.error).toContain("Messages may enter only a session nobody but you can read");
  });

  test("someone else's session is refused", async () => {
    const { post } = await setup();
    const res = await post("access", { session_id: "theirs" });
    expect(res.body.code).toBe("NOT_PRIVATE");
    expect(res.body.error).toContain("belongs to someone else");
  });

  test("an unknown session is refused until it syncs", async () => {
    const { post } = await setup();
    expect((await post("access", { session_id: "nope" })).body.code).toBe("SESSION_UNKNOWN");
  });

  test("a bad token is refused", async () => {
    const { t } = await setup();
    const res = await t.fetch("/cli/imsg/access", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: presentToken("wrong", "dev1") }) });
    expect(((await res.json()) as any).code).toBe("UNAUTHORIZED");
  });
});

describe("send approval", () => {
  test("the first call files a card showing exactly the text and returns no key", async () => {
    const { t, post } = await setup();
    const res = await post("send", { session_id: "s1", ...TEXT });
    expect(res.body.needs_approval).toMatch(/^sd-/);
    expect(res.body.key).toBeUndefined();
    const card: any = await t.run((ctx) => ctx.db.query("session_decisions").first());
    expect(card.question).toBe("Send this iMessage to Andriana (+15551230001)?");
    expect(card.context_md).toBe(approvalContext(TEXT));
    expect(card.context_md).toContain("Running ten minutes late");
    expect(card.options.map((o: any) => o.label)).toEqual(["Send", "Don't send"]);
    expect(card.category).toBe("external");
    expect((await post("send", { session_id: "s1", ...TEXT })).body.needs_approval).toBe(res.body.needs_approval);
  });

  test("a group send shows its members on the card", async () => {
    const { t, post } = await setup();
    await post("send", { session_id: "s1", to: "Weekend plans", members: ["+15551230001", "bob@example.com"], text: "on my way" });
    const card: any = await t.run((ctx) => ctx.db.query("session_decisions").first());
    expect(card.context_md).toContain("**Members:** +15551230001, bob@example.com");
  });

  test("pending, declined and changed messages get no key", async () => {
    const { t, post } = await setup();
    const ref = (await post("send", { session_id: "s1", ...TEXT })).body.needs_approval;
    expect((await post("send", { session_id: "s1", ...TEXT, approval: ref })).body.error).toContain("not answered yet");
    const card: any = await t.run((ctx) => ctx.db.query("session_decisions").first());
    await t.run((ctx) => ctx.db.patch(card._id, { status: "answered", answer_index: 1 }));
    expect((await post("send", { session_id: "s1", ...TEXT, approval: ref })).body.error).toContain("did not approve");
    await t.run((ctx) => ctx.db.patch(card._id, { answer_index: 0 }));
    const changed = await post("send", { session_id: "s1", ...TEXT, text: "Running an hour late", approval: ref });
    expect(changed.body.code).toBe("NOT_APPROVED");
    expect(changed.body.key).toBeUndefined();
  });

  test("the answered card returns one stable key for that card", async () => {
    const { t, post } = await setup();
    const ref = (await post("send", { session_id: "s1", ...TEXT })).body.needs_approval;
    const card: any = await t.run((ctx) => ctx.db.query("session_decisions").first());
    await t.run((ctx) => ctx.db.patch(card._id, { status: "answered", answer_index: 0 }));
    const ok = await post("send", { session_id: "s1", ...TEXT, approval: ref });
    expect(ok.body).toEqual({ approved: ref, key: await sendKeyFor(String(card._id)) });
    expect((await post("send", { session_id: "s1", ...TEXT, approval: ref })).body.key).toBe(ok.body.key);
  });

  test("a terminal with no session cannot ask", async () => {
    const { post } = await setup();
    expect((await post("send", TEXT)).body.code).toBe("NEEDS_SESSION");
  });

  test("a card asked from another session does not approve this one", async () => {
    const { t, post, me } = await setup();
    const ref = (await post("send", { session_id: "s1", ...TEXT })).body.needs_approval;
    const card: any = await t.run((ctx) => ctx.db.query("session_decisions").first());
    await t.run(async (ctx) => {
      await ctx.db.patch(card._id, { status: "answered", answer_index: 0 });
      await ctx.db.insert("conversations", { user_id: me, session_id: "s2", agent_type: "claude_code", started_at: 10, updated_at: 10, message_count: 0, status: "active", is_private: true } as any);
    });
    expect((await post("send", { session_id: "s2", ...TEXT, approval: ref })).body.error).toContain("asked from another session");
  });
});
