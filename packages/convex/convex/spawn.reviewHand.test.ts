// The line's review station (the-line.md L3, final product review): spawned
// with review_for_task, the new session is stamped review_of_task_id and
// filed under no role, while the role doing the task's work pays for it
// from its hand cap. Spawned with spawner_session instead, the same role's
// session would make it a hand (org_role_id).
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { createSessionFromCli } from "./spawn";

const OWNER = "users_owner";
const ROLE = "org_roles_r";

function fixture(roleExtra: Record<string, any> = {}) {
  const tables: Record<string, any[]> = {
    users: [{ _id: OWNER, name: "Owner" }],
    org_roles: [{ _id: ROLE, short_id: "or-1", name: "Infra", handle: "infra", status: "active", trust: "direct", host_user_id: OWNER, scope_type: "user", scope_user_id: OWNER, ...roleExtra }],
    tasks: [{ _id: "tasks_1", short_id: "ct-1", title: "Add the thing", user_id: OWNER, status: "in_review", conversation_ids: ["conversations_hand"] }],
    conversations: [
      { _id: "conversations_hand", user_id: OWNER, session_id: "hand-uuid", status: "active", org_role_id: ROLE, active_task_id: "tasks_1" },
    ],
    managed_sessions: [],
  };
  const db = makeFakeDb(tables);
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: `${OWNER}|session` }) } } as any;
  return { ctx, tables, db };
}

describe("cast spawn review_for_task", () => {
  test("the review hand is stamped review_of_task_id, carries no role, and counts against the role's cap", async () => {
    const { ctx, tables, db } = fixture();
    const result = await (createSessionFromCli as any)._handler(ctx, { agent_type: "codex", review_for_task: "ct-1", workflow_station: true, prompt: "review it" });
    const row = await db.get(result.conversation_id);
    expect(row.review_of_task_id).toBe("tasks_1");
    expect(row.org_role_id).toBeUndefined();
    expect(row.spawned_by_conversation_id).toBeUndefined();
    // The hand is its own row; the role row every spawn reads is never written.
    expect(((tables as any).org_role_hands ?? []).map((h: any) => h.conversation_id)).toEqual([result.conversation_id]);
    expect(tables.org_roles[0].counters).toBeUndefined();
  });

  test("the role's cap gates the review hand too, whether or not the role starts work on its own", async () => {
    for (const trust of ["direct", "understand"]) {
      const { ctx } = fixture({ trust, caps: { hands_per_day: 1, wakes_per_day: 10, tokens_per_day: 1000000 }, counters: { day: new Date().toISOString().slice(0, 10), hands: 1, wakes: 0, tokens: 0 } });
      await expect((createSessionFromCli as any)._handler(ctx, { agent_type: "codex", review_for_task: "ct-1", workflow_station: true })).rejects.toThrow(/today's limit of 1 hands/);
    }
  });

  test("a role that does not start work on its own still has its task reviewed, and the review counts against it", async () => {
    // ct-106443: a change run on a task bound to such a role failed at every Land, because its review hand was
    // refused as if the role were starting it. Whoever started the run started the work.
    const { ctx, tables, db } = fixture({ trust: "understand" });
    const result = await (createSessionFromCli as any)._handler(ctx, { agent_type: "codex", review_for_task: "ct-1", workflow_station: true });
    expect((await db.get(result.conversation_id)).review_of_task_id).toBe("tasks_1");
    expect(((tables as any).org_role_hands ?? []).map((h: any) => h.conversation_id)).toEqual([result.conversation_id]);
    // The switch still gates the role's own hands.
    await expect((createSessionFromCli as any)._handler(ctx, { agent_type: "codex", spawner_session: "hand-uuid" })).rejects.toThrow(/does not start work on its own/);
  });

  test("a paused or retired role refuses its task's review hand", async () => {
    for (const status of ["paused", "retired"]) {
      const { ctx } = fixture({ status, trust: "understand" });
      await expect((createSessionFromCli as any)._handler(ctx, { agent_type: "codex", review_for_task: "ct-1", workflow_station: true })).rejects.toThrow(`(@infra) is ${status}`);
    }
  });

  test("a task with no role behind it spawns a plain reviewer and counts nothing", async () => {
    const { ctx, tables, db } = fixture();
    delete tables.conversations[0].org_role_id;
    const result = await (createSessionFromCli as any)._handler(ctx, { agent_type: "codex", review_for_task: "ct-1", workflow_station: true });
    const row = await db.get(result.conversation_id);
    expect(row.review_of_task_id).toBe("tasks_1");
    expect(tables.org_roles[0].counters).toBeUndefined();
    expect((tables as any).org_role_hands ?? []).toHaveLength(0);
  });

  test("`cast spawn --review` marks the session and leaves the task's role out of it: its limits and status gate nothing", async () => {
    for (const extra of [{ status: "paused" }, { status: "retired" }, { caps: { hands_per_day: 0, wakes_per_day: 10, tokens_per_day: 1000000 } }]) {
      const { ctx, tables, db } = fixture(extra);
      tables.conversations.push({ _id: "conversations_driver", user_id: OWNER, session_id: "driver-uuid", status: "active" });
      const result = await (createSessionFromCli as any)._handler(ctx, { agent_type: "codex", review_for_task: "ct-1", spawner_session: "driver-uuid" });
      expect((await db.get(result.conversation_id)).review_of_task_id).toBe("tasks_1");
      expect((tables as any).org_role_hands ?? []).toHaveLength(0);
    }
  });

  test("an unknown task is refused", async () => {
    const { ctx } = fixture();
    await expect((createSessionFromCli as any)._handler(ctx, { agent_type: "codex", review_for_task: "ct-404", workflow_station: true })).rejects.toThrow(/Task not found/);
  });

  test("spawned as the role's hand instead, the same session is filed under the role", async () => {
    const { ctx, db } = fixture();
    const result = await (createSessionFromCli as any)._handler(ctx, { agent_type: "codex", spawner_session: "hand-uuid" });
    const row = await db.get(result.conversation_id);
    expect(row.org_role_id).toBe(ROLE);
    expect(row.review_of_task_id).toBeUndefined();
  });
});
