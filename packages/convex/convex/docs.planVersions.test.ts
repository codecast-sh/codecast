// Every ExitPlanMode of a session is one version of one plan: the CLI saves each
// under the same source_file and docs.create finds the doc again. The doc's access
// is stamped from the linked conversation, the folder's rule is only the fallback,
// so a private session in a folder mapped to a team must keep updating its own doc.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

setDefaultTimeout(30_000);

const TOKEN = "t".repeat(64);
const FOLDER = "/code/union-mobile";
const KEY = "exitplan/conv-1/";
const plan = (n: string) => `# Plan ${n}\n\nGoal: ${n}.\n\n- step one\n- step two\n`;

async function world(conv: Record<string, unknown>) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Riley", email: "riley@example.com" } as any);
    const other = await ctx.db.insert("users", { name: "Sam", email: "sam@example.com" } as any);
    const team = await ctx.db.insert("teams", { name: "Union", created_at: 0, invite_code: "union" } as any);
    for (const u of [owner, other]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 0 } as any);
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken(TOKEN), name: "cli", created_at: 0, last_used_at: 0 } as any);
    await ctx.db.insert("directory_team_mappings", { user_id: owner, path_prefix: FOLDER, team_id: team, auto_share: true } as any);
    return { owner, other, team };
  });
  let n = 0;
  const mkConv = (extra: Record<string, unknown> = {}) => t.run(async (ctx) => {
    const now = Date.now();
    const session_id = `conv-${++n}`;
    return { session_id, id: await ctx.db.insert("conversations", {
      user_id: ids.owner, agent_type: "claude_code", session_id, short_id: `rl0000${n}`, title: "Plan work",
      started_at: now, updated_at: now, message_count: 3, status: "active", project_path: FOLDER, git_root: FOLDER,
      team_id: ids.team, ...extra,
    } as any) };
  });
  const first = await mkConv(conv);
  /** What the CLI sends for a version: docs:create with the conversation's key. */
  const save = (text: string, over: Record<string, unknown> = {}) => t.mutation(api.docs.create, {
    api_token: TOKEN, title: "", content: plan(text), source: "plan_mode", conversation_id: first.session_id,
    project_path: FOLDER, source_file: KEY, ...over,
  } as any);
  const rows = (table: string) => t.run(async (ctx) => await ctx.db.query(table as any).collect() as any[]);
  const setPrivacy = (id: any, is_private: boolean) => t.mutation(api.conversations.setPrivacy, { api_token: TOKEN, conversation_id: id, is_private });
  return { t, ids, first, mkConv, save, rows, setPrivacy };
}

const access = (r: any) => ({ workspace: r.workspace, team_id: r.team_id });

describe("a second version of a plan from a session in a folder mapped to a team", () => {
  test("a private session keeps updating its own doc and plan, under its own access key", async () => {
    const w = await world({ is_private: true, auto_shared: undefined, team_id: undefined });
    const one = await w.save("One");
    expect(one.updated).toBe(false);
    const [doc1] = await w.rows("docs");
    const [plan1] = await w.rows("plans");
    expect(doc1.workspace).toBe(`user:${w.ids.owner}`);
    const two = await w.save("Two");
    expect(two).toMatchObject({ updated: true, id: one.id });
    const docs = await w.rows("docs");
    const plans = await w.rows("plans");
    expect(docs).toHaveLength(1);
    expect(plans).toHaveLength(1);
    expect(docs[0].content).toContain("Plan Two");
    expect(plans[0].title).toBe("Plan Two");
    expect(access(docs[0])).toEqual(access(doc1));
    expect(access(plans[0])).toEqual(access(plan1));
  });

  test("a plan made for a doc that lost its plan routes to the doc's team, not to where the folder points now", async () => {
    const w = await world({ is_private: true, auto_shared: undefined, team_id: undefined });
    await w.save("One");
    await w.t.run(async (ctx) => {
      const [doc] = await ctx.db.query("docs").collect();
      for (const p of await ctx.db.query("plans").collect()) await ctx.db.delete(p._id);
      for (const m of await ctx.db.query("directory_team_mappings").collect()) await ctx.db.delete(m._id);
      await ctx.db.patch(doc._id, { plan_id: undefined } as any);
    });
    await w.save("Two");
    const plans = await w.rows("plans");
    expect(plans).toHaveLength(1);
    expect(plans[0].team_id).toBe((await w.rows("docs"))[0].team_id);
    expect(plans[0].team_id).toBe(w.ids.team);
    expect(plans[0].workspace).toBe(`user:${w.ids.owner}`);
  });

  test("a session made private after its first version keeps updating the same doc and plan", async () => {
    const w = await world({ is_private: false, auto_shared: true });
    const one = await w.save("One");
    const before = (await w.rows("docs"))[0];
    expect(before.workspace).toBe(`team:${w.ids.team}`);
    await w.setPrivacy(w.first.id, true);
    const hidden = (await w.rows("docs"))[0];
    expect(hidden.workspace).toBe(`user:${w.ids.owner}`);
    const two = await w.save("Two");
    expect(two).toMatchObject({ updated: true, id: one.id });
    const docs = await w.rows("docs");
    expect(docs).toHaveLength(1);
    expect(await w.rows("plans")).toHaveLength(1);
    expect(docs[0].content).toContain("Plan Two");
    expect(access(docs[0])).toEqual(access(hidden));
    expect((await w.rows("plans"))[0].workspace).toBe(`user:${w.ids.owner}`);
  });

  test("a doc of another conversation under the same key is still refused from the other workspace", async () => {
    const w = await world({ is_private: true, auto_shared: undefined, team_id: undefined });
    await w.save("One");
    const sibling = await w.mkConv({ is_private: false, auto_shared: true });
    await expect(w.save("Two", { conversation_id: sibling.session_id })).rejects.toThrow(/another workspace/);
    expect((await w.rows("docs"))[0].content).toContain("Plan One");
  });

  test("a call with no conversation is refused too", async () => {
    const w = await world({ is_private: true, auto_shared: undefined, team_id: undefined });
    await w.save("One");
    await expect(w.save("Two", { conversation_id: undefined })).rejects.toThrow(/another workspace/);
    expect((await w.rows("docs"))[0].content).toContain("Plan One");
  });

  test("an explicit workspace is refused too", async () => {
    const w = await world({ is_private: true, auto_shared: undefined, team_id: undefined });
    await w.save("One");
    await expect(w.save("Two", { workspace: "team", team_id: w.ids.team })).rejects.toThrow(/another workspace/);
  });
});
