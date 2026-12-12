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
