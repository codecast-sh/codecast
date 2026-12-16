// A start from a session the workspace rule keeps off the task (a session
// private to its owner, on a team's task) still moves the task, so the answer
// says it bound nothing: otherwise `cast task start` reads as a claim while
// the board shows the task in progress with no session on it.
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { update } from "./tasks";
import { hashToken } from "./apiTokens";

const id = (name: string) => name.padEnd(32, "0");
const OWNER = id("userowner");
const TEAM = id("teamunion");
const TOKEN = "unbound-start-token";

async function makeCtx() {
  const tables: Record<string, any[]> = {
    users: [{ _id: OWNER, name: "Ashot", github_username: "ashot", active_team_id: TEAM, team_id: TEAM }],
    teams: [{ _id: TEAM, name: "Union" }],
    team_memberships: [{ _id: "tm_1", user_id: OWNER, team_id: TEAM, role: "admin" }],
    api_tokens: [{ _id: "token_1", user_id: OWNER, token_hash: await hashToken(TOKEN) }],
    tasks: [
      { _id: "tasks_1", short_id: "ct-1", title: "Team task", user_id: OWNER, team_id: TEAM, workspace: `team:${TEAM}`, status: "open", source: "human", updated_at: 1, created_at: 1 },
      { _id: "tasks_2", short_id: "ct-2", title: "Team task", user_id: OWNER, team_id: TEAM, workspace: `team:${TEAM}`, status: "open", source: "human", updated_at: 1, created_at: 1 },
      { _id: "tasks_3", short_id: "ct-3", title: "Personal task", user_id: OWNER, workspace: `user:${OWNER}`, status: "open", source: "human", updated_at: 1, created_at: 1 },
    ],
    task_history: [],
    entity_subscriptions: [],
    pending_messages: [],
    conversations: [
      { _id: "conversations_private", session_id: "private-session", user_id: OWNER, team_id: TEAM, is_private: true, status: "active" },
      { _id: "conversations_shared", session_id: "shared-session", user_id: OWNER, team_id: TEAM, is_private: false, team_visibility: "full", status: "active" },
    ],
  };
  const ctx = {
    auth: { async getUserIdentity() { return { subject: `${OWNER}|session` }; } },
    db: makeFakeDb(tables),
    scheduler: { runAfter: async () => null },
    async runMutation() { return null; },
  } as any;
  return { ctx, tables };
}

const start = (ctx: any, shortId: string, session: string) =>
  (update as any)._handler(ctx, { api_token: TOKEN, short_id: shortId, status: "in_progress", conversation_id: session });

describe("a start the workspace rule keeps from binding", () => {
  test("moves the task, binds nothing, and says so", async () => {
    const { ctx, tables } = await makeCtx();
    const result = await start(ctx, "ct-1", "private-session");
    expect(tables.tasks[0].status).toBe("in_progress");
    expect(tables.tasks[0].conversation_ids ?? []).toEqual([]);
    expect(result.unbound).toBe("workspace");
  });

  test("any workspace mismatch is flagged, not only a private session: a team-visible session on a personal task", async () => {
    const { ctx, tables } = await makeCtx();
    const result = await start(ctx, "ct-3", "shared-session");
    expect(tables.tasks[2].status).toBe("in_progress");
    expect(tables.tasks[2].conversation_ids ?? []).toEqual([]);
    expect(result.unbound).toBe("workspace");
  });

  test("a team-visible session binds and the answer carries no unbound note", async () => {
    const { ctx, tables } = await makeCtx();
    const result = await start(ctx, "ct-2", "shared-session");
    expect(tables.tasks[1].conversation_ids).toEqual(["conversations_shared"]);
    expect(result.unbound).toBeUndefined();
  });
});
