// A world for the plan version tests: a team of two, an owner's CLI token, a folder mapped to the team, and the call the CLI makes.
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

export const TOKEN = "t".repeat(64);
export const OTHER_TOKEN = "o".repeat(64);
export const FOLDER = "/code/union-mobile";
export const KEY = "exitplan/conv-1/";
export const plan = (n: string) => `# Plan ${n}\n\nGoal: ${n}.\n\n- step one\n- step two\n`;

export async function world(conv: Record<string, unknown>) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Riley", email: "riley@example.com" } as any);
    const other = await ctx.db.insert("users", { name: "Sam", email: "sam@example.com" } as any);
    const team = await ctx.db.insert("teams", { name: "Union", created_at: 0, invite_code: "union" } as any);
    for (const u of [owner, other]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 0 } as any);
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken(TOKEN), name: "cli", created_at: 0, last_used_at: 0 } as any);
    await ctx.db.insert("api_tokens", { user_id: other, token_hash: await hashToken(OTHER_TOKEN), name: "cli", created_at: 0, last_used_at: 0 } as any);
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

