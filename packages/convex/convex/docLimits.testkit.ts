// A made-up team for the limit tests (docLimits.*.test.ts): the document's
// owner, another member, a team admin, and a role with a standing session,
// a brief and a charter. SECRET stands in every text that must not be read.
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { presentToken } from "@platform/auth/convex";

export const SECRET = "zephyrine";
export const BRIEF = [
  `Harbor: ${SECRET} is on course`,
  "Status: working on the pier",
  `Next: paint the ${SECRET}`,
  "",
  "## Where it stands",
  `- Pier: the ${SECRET} planks are dry. (2026-11-15)`,
  "",
  "## Goals: Max",
  `- (high) Finish the ${SECRET} boat`,
].join("\n");
export const CHARTER = `Harbor keeps the ${SECRET} afloat.`;

const TOKENS = { owner: "agent_owner_clisecret", member: "agent_member_clisecret", admin: "agent_admin_clisecret" };
export type Who = keyof typeof TOKENS;

const open: any[] = [];
export async function settleWorlds() {
  for (const t of open.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
}

export async function world(opts: { sessionRunsAs?: Who; linked?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  open.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const db = ctx.db as any;
    const team = await db.insert("teams", { name: "Harbor crew", created_at: now, invite_code: "harbor", features: { org: true } });
    const users = {} as Record<Who, Id<"users">>;
    for (const [who, name] of [["owner", "Ona"], ["member", "Max"], ["admin", "Ada"]] as Array<[Who, string]>) {
      users[who] = await db.insert("users", { name, email: `${name.toLowerCase()}@example.com`, team_id: team, active_team_id: team });
      await db.insert("team_memberships", { user_id: users[who], team_id: team, role: who === "admin" ? "admin" : "member", joined_at: now, visibility: "full" });
      await db.insert("api_tokens", { user_id: users[who], token_hash: await hashToken(TOKENS[who]), name: who, created_at: now, last_used_at: now });
    }
    const runner = users[opts.sessionRunsAs ?? "owner"];
    const doc = (over: Record<string, unknown>) => db.insert("docs", { user_id: users.owner, team_id: team, workspace: `team:${team}`, source: "human", created_at: now, updated_at: now, ...over });
    const conv = opts.linked
      ? await db.insert("conversations", { user_id: users.owner, team_id: team, session_id: "sess-linked", agent_type: "claude_code", status: "active", is_private: false, auto_shared: true, team_visibility: "full", message_count: 1, started_at: now, updated_at: now })
      : undefined;
    const project = await db.insert("projects", { user_id: users.owner, team_id: team, workspace: `team:${team}`, title: "Pier", status: "active", created_at: now, updated_at: now });
    const note = await doc({ project_id: project, title: "Harbor note", content: `The ${SECRET} note`, doc_type: "note", ...(conv ? { conversation_id: conv } : {}) });
    const brief = await doc({ title: "Brief: Harbor", content: BRIEF, doc_type: "brief", source: "agent" });
    const charter = await doc({ title: "Charter: Harbor", content: CHARTER, doc_type: "charter" });
    const role = await db.insert("org_roles", {
      short_id: "or-1", name: "Harbor", handle: "harbor", scope_type: "team", team_id: team, host_user_id: users.owner, scope: { project_ids: [], plan_ids: [] },
      reports_to: { kind: "user", user_id: users.owner }, status: "active", brief_doc_id: brief, charter_doc_id: charter, trust: "decide", created_by: users.owner, created_at: now, updated_at: now,
    });
    const standing = await db.insert("conversations", {
      user_id: runner, team_id: team, session_id: "sess-harbor", short_id: "jxharbo", agent_type: "claude_code", status: "active", title: "Harbor", standing_role_id: role,
      is_private: false, auto_shared: true, team_visibility: "full", message_count: 1, started_at: now, updated_at: now,
      thread_state: `Harbor: ${SECRET} is on course\nNext: paint the ${SECRET}`, thread_state_status: "working", thread_state_at: now,
    });
    const bot = await db.insert("users", { name: "Harbor", is_bot: true });
    const anchor = await db.insert("anchors", { scope_type: "team", team_id: team, host_user_id: users.owner, bot_user_id: bot, conversation_id: standing, org_role_id: role, name: "Harbor", status: "active", created_at: now, updated_at: now });
    await db.patch(role, { anchor_id: anchor, goal_first_seen: { [`${users.member}:abc`]: now } });
    return { team, ...users, project, note, brief, charter, role, standing, anchor, conv: conv as Id<"conversations"> };
  });
  const as = (who: Who) => t.withIdentity({ subject: `${ids[who]}|session` });
  const token = (who: Who) => presentToken(TOKENS[who], "dev-1");
  const post = async (who: Who, path: string, body: Record<string, unknown>) => {
    const res = await t.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: token(who), ...body }) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const get = <T extends "docs" | "org_roles" | "conversations" | "plans" | "users">(id: Id<T>) => t.run(async (ctx) => (await ctx.db.get(id)) as any);
  const patch = (id: any, fields: any) => t.run(async (ctx) => { await (ctx.db as any).patch(id, fields); });
  const limit = (who: Who, id: Id<"docs">, args: { off?: boolean; confirm?: boolean } = {}) => as(who).mutation(api.docLimits.limit, { id, ...args });
  return { t, ids, as, token, post, get, patch, limit };
}
export type World = Awaited<ReturnType<typeof world>>;
