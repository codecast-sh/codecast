// `cast decide ls --session <ref>` takes what codecast shows a person: a short id or a conversation id, as well as the
// agent's own session id the CLI detects. Each used to answer "Session not found" for a live session.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const api = anyApi as any;
const TOKEN = "e".repeat(64);
const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

test("decide ls finds a session by its agent session id, short id and conversation id alike", async () => {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const convId = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const id = await ctx.db.insert("conversations", {
      user_id: ana, agent_type: "claude_code", session_id: "sess-ref-1", title: "Ads",
      started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", project_path: "/repo",
    } as any);
    await ctx.db.patch(id, { short_id: String(id).slice(0, 7) } as any);
    return String(id);
  });
  const asked = await t.mutation(api.sessionDecisions.ask, {
    api_token: TOKEN, session_id: "sess-ref-1", question: "Which campaign first?",
    options: [{ label: "Search", description: "x" }, { label: "Social", description: "y" }],
  });
  expect(asked.error).toBeUndefined();
  for (const ref of ["sess-ref-1", convId.slice(0, 7), convId]) {
    const listed = await t.mutation(api.sessionDecisions.listForSession, { api_token: TOKEN, session_id: ref });
    expect(listed.error).toBeUndefined();
    expect(listed.decisions.map((d: any) => String(d.id))).toContain(asked.id);
  }
});

test("a teammate's session named by short id is still refused", async () => {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const short = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    const bo = await ctx.db.insert("users", { name: "Bo" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const id = await ctx.db.insert("conversations", {
      user_id: bo, agent_type: "claude_code", session_id: "sess-bo", title: "Bo's",
      started_at: now, updated_at: now, message_count: 1, is_private: true, status: "active", project_path: "/repo",
    } as any);
    await ctx.db.patch(id, { short_id: String(id).slice(0, 7) } as any);
    return String(id).slice(0, 7);
  });
  const listed = await t.mutation(api.sessionDecisions.listForSession, { api_token: TOKEN, session_id: short });
  expect(listed.error).toBe("Unauthorized: not your session");
});

test("a card asked by short id records the agent's session, and edit and cancel accept the short id", async () => {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const short = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const id = await ctx.db.insert("conversations", {
      user_id: ana, agent_type: "claude_code", session_id: "sess-ref-2", title: "Ads",
      started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", project_path: "/repo",
    } as any);
    await ctx.db.patch(id, { short_id: String(id).slice(0, 7) } as any);
    return String(id).slice(0, 7);
  });
  const options = [{ label: "Search", description: "x" }, { label: "Social", description: "y" }];
  const asked = await t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: short, question: "Which first?", options });
  expect(asked.error).toBeUndefined();
  const stored = await t.run(async (ctx) => (await ctx.db.query("session_decisions").collect()).find((r: any) => String(r._id) === asked.id));
  expect(stored?.session_id).toBe("sess-ref-2");
  // The agent's own session id still edits the card it asked by short id.
  const byAgent = await t.mutation(api.sessionDecisions.edit, { api_token: TOKEN, decision_id: asked.id, session_id: "sess-ref-2", question: "Which first, this week?" });
  expect(byAgent.error).toBeUndefined();
  const byShort = await t.mutation(api.sessionDecisions.edit, { api_token: TOKEN, decision_id: asked.id, session_id: short, question: "Which first, today?" });
  expect(byShort.error).toBeUndefined();
  const cancelled = await t.mutation(api.sessionDecisions.withdraw, { api_token: TOKEN, decision_id: asked.id, session_id: short });
  expect(cancelled.error).toBeUndefined();
});

test("a comment from a session named by short id is that session's, not a loose comment", async () => {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const convId = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const id = await ctx.db.insert("conversations", {
      user_id: ana, agent_type: "claude_code", session_id: "sess-ref-3", title: "Ads",
      started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", project_path: "/repo",
    } as any);
    await ctx.db.patch(id, { short_id: String(id).slice(0, 7) } as any);
    return String(id);
  });
  const asked = await t.mutation(api.sessionDecisions.ask, {
    api_token: TOKEN, session_id: "sess-ref-3", question: "Which first?",
    options: [{ label: "Search", description: "x" }, { label: "Social", description: "y" }],
  });
  expect(asked.error).toBeUndefined();
  const said = await t.mutation(api.decisionThread.commentForCli, { api_token: TOKEN, decision_id: asked.id, text: "Search converts better.", session_id: convId.slice(0, 7) });
  expect(said.error).toBeUndefined();
  const comment = await t.run(async (ctx) => ctx.db.get(said.comment_id));
  expect(String((comment as any)?.decision_session_id)).toBe(convId);
});

// ct-86756: a Build hand called itself by its short id, which a newer session of the same person shared; its presenter
// asked "for session <short id>", the newest twin took the card, and the run's gate, asking the hand, found none.
test("a card asked by a short id two of the caller's sessions share is refused, naming each; a distinct ref lands it", async () => {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const { hand, twin, short } = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const row = (session_id: string, title: string) => ({
      user_id: ana, agent_type: "claude_code", session_id, title,
      started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", project_path: "/repo",
    });
    const hand = await ctx.db.insert("conversations", row("sess-hand", "Grader decline bug") as any);
    const twin = await ctx.db.insert("conversations", row("sess-twin", "Review reach") as any);
    const short = String(hand).slice(0, 7);
    await ctx.db.patch(hand, { short_id: short } as any);
    await ctx.db.patch(twin, { short_id: short } as any);
    return { hand: String(hand), twin: String(twin), short };
  });
  const options = [{ label: "Ship", description: "x" }, { label: "No", description: "y" }];
  const refused = await t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: short, question: "Ship it?", options });
  // Each twin is named by a ref that reaches it alone.
  const handRef = /(\S+) \(Grader decline bug\)/.exec(refused.error ?? "")?.[1] ?? "";
  const twinRef = /(\S+) \(Review reach\)/.exec(refused.error ?? "")?.[1] ?? "";
  expect(hand.startsWith(handRef) && handRef.length > short.length).toBe(true);
  expect(twin.startsWith(twinRef) && twinRef.length > short.length).toBe(true);
  expect(await t.run(async (ctx) => (await ctx.db.query("session_decisions").collect()).length)).toBe(0);
  for (const ref of [handRef, hand, "sess-hand"]) {
    const asked = await t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: ref, question: `Ship it (${ref})?`, options });
    expect(asked.error).toBeUndefined();
    const stored: any = await t.run(async (ctx) => ctx.db.get(asked.id));
    expect(String(stored.conversation_id)).toBe(hand);
    await t.mutation(api.sessionDecisions.withdraw, { api_token: TOKEN, decision_id: asked.id, session_id: ref });
  }
});

// The name a session learns for itself is what `cast state` echoes; with a twin it is the ref that reaches it alone.
test("pinning a state echoes a ref that reaches the session alone when its short id is shared", async () => {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const { hand, short } = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const row = (session_id: string) => ({
      user_id: ana, agent_type: "claude_code", session_id, title: session_id,
      started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", project_path: "/repo",
    });
    const hand = await ctx.db.insert("conversations", row("sess-pin-hand") as any);
    const short = String(hand).slice(0, 7);
    await ctx.db.patch(hand, { short_id: short } as any);
    return { hand: String(hand), short };
  });
  const alone = await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "sess-pin-hand", text: "Building", status: "working" } as any);
  expect(alone.short_id).toBe(short);
  await t.run(async (ctx) => {
    const ana = (await ctx.db.query("users").first())!._id;
    const twin = await ctx.db.insert("conversations", { user_id: ana, agent_type: "claude_code", session_id: "sess-pin-twin", title: "twin", started_at: now, updated_at: now, message_count: 1, is_private: true, status: "active", project_path: "/repo" } as any);
    await ctx.db.patch(twin, { short_id: short } as any);
  });
  const shared = await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "sess-pin-hand", text: "Building", status: "working" } as any);
  expect(shared.short_id.length).toBeGreaterThan(short.length);
  expect(hand.startsWith(shared.short_id)).toBe(true);
});

// Other people's sessions that share the prefix are never named: a caller who owns none is refused as before, and one
// who owns one of them asks from it.
test("a shared short id names no stranger's session: owning none is Unauthorized, owning one lands the card there", async () => {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const short = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    const bob = await ctx.db.insert("users", { name: "Bob" } as any);
    const carol = await ctx.db.insert("users", { name: "Carol" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const row = (user_id: any, session_id: string, title: string) => ({
      user_id, agent_type: "claude_code", session_id, title,
      started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", project_path: "/repo",
    });
    const bobs = await ctx.db.insert("conversations", row(bob, "sess-bob", "Bob secret plan") as any);
    const carols = await ctx.db.insert("conversations", row(carol, "sess-carol", "Carol private notes") as any);
    const short = String(bobs).slice(0, 7);
    for (const id of [bobs, carols]) await ctx.db.patch(id, { short_id: short } as any);
    return short;
  });
  const options = [{ label: "Ship", description: "x" }, { label: "No", description: "y" }];
  const strangers = await t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: short, question: "Ship it?", options });
  expect(strangers.error).toBe("Unauthorized: not your session");
  const stack = await t.mutation(api.decisionStacks.createStack, { api_token: TOKEN, title: "Launch", session_id: short } as any);
  expect(JSON.stringify(stack)).not.toContain("Bob secret plan");
  expect(JSON.stringify(stack)).not.toContain("Carol private notes");
  const own = await t.run(async (ctx) => {
    const ana = (await ctx.db.query("users").first())!._id;
    const id = await ctx.db.insert("conversations", { user_id: ana, agent_type: "claude_code", session_id: "sess-ana", title: "Ana's", started_at: now, updated_at: now, message_count: 1, is_private: true, status: "active", project_path: "/repo" } as any);
    await ctx.db.patch(id, { short_id: short } as any);
    return String(id);
  });
  const asked = await t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: short, question: "Ship it?", options });
  expect(asked.error).toBeUndefined();
  expect(String(((await t.run(async (ctx) => ctx.db.get(asked.id))) as any).conversation_id)).toBe(own);
});
