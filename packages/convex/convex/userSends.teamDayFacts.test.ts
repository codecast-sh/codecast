// userSends.teamDay: each prompt row names its session's folder, branch and
// pull request, and the priority and task it serves only when the viewer may
// read them (a priority as priorities.show decides it, lib/priorityAccess).
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";

setDefaultTimeout(60_000);

const NOW = Date.parse("2026-10-29T15:00:00Z");

test("a teammate's prompt names the facts the viewer may read, and none they may not", async () => {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Me" } as any);
    const mate = await ctx.db.insert("users", { name: "Mate" } as any);
    const team = await ctx.db.insert("teams", { name: "T", created_at: 1, features: { priorities: true } } as any);
    for (const u of [me, mate]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1 } as any);
    const priority = (short_id: string, workspace: string, fields: Record<string, unknown> = {}) => ctx.db.insert("priorities", {
      user_id: mate, workspace, short_id, title: short_id, summary: "", status: "active", steps: [],
      first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, ...fields,
    } as any);
    const task = (short_id: string, workspace: string) => ctx.db.insert("tasks", {
      short_id, title: short_id, status: "open", task_type: "task", priority: "medium", source: "human", user_id: mate, team_id: team, workspace, created_at: 1, updated_at: 1,
    } as any);
    const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
      user_id: mate, team_id: team, agent_type: "claude_code", session_id: short_id, short_id, title: short_id,
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active", ...fields,
    } as any);
    const linked = await conv("jx7lnk1", {
      git_root: "/Users/mate/code/codecast", git_branch: "fix-sync",
      priority_id: await priority("pri-4", `team:${team}`), active_task_id: await task("ct-7", `team:${team}`),
      pr_status: { pr_id: "pull_requests_1", repository: "codecast-sh/codecast", number: 42, state: "open", at: 1, team_id: team },
    });
    const personal = await conv("jx7own1", { project_path: "/tmp/scratch/", priority_id: await priority("pri-9", `user:${mate}`), active_task_id: await task("ct-8", `user:${mate}`) });
    // In the team, but its title may tell of a session gone from it: only its owner reads it.
    const stale = await conv("jx7stl1", { priority_id: await priority("pri-5", `team:${team}`, { needs_rewrite: true }) });
    for (const [n, c] of [[1, linked], [2, linked], [3, personal], [4, stale]] as const) {
      const message = await ctx.db.insert("messages", { conversation_id: c, role: "user", content: `p${n}`, timestamp: NOW + n } as any);
      await ctx.db.insert("user_sends", { user_id: mate, team_id: team, conversation_id: c, message_id: message, timestamp: NOW + n, words: 1, text: `p${n}`, clipped: false } as any);
    }
    return { me, mate, team };
  });

  const day = (user: unknown) => t.withIdentity({ subject: `${user}|session` }).query((api as any).userSends.teamDay, { team_id: ids.team, date: "2026-10-29", timezone: "UTC" });
  const byText = Object.fromEntries((await day(ids.me)).rows.map((r: any) => [r.text, r]));
  for (const p of ["p1", "p2"]) expect(byText[p]).toMatchObject({ project: "codecast", branch: "fix-sync", priority: "pri-4", task: "ct-7", pr: "codecast-sh/codecast#42" });
  expect(byText.p3.project).toBe("scratch");
  expect(byText.p3.priority).toBeUndefined();
  expect(byText.p3.task).toBeUndefined();
  expect(byText.p4.priority).toBeUndefined();

  // The owner reads every one of their own.
  const own = Object.fromEntries((await day(ids.mate)).rows.map((r: any) => [r.text, r]));
  expect([own.p3.priority, own.p3.task, own.p4.priority]).toEqual(["pri-9", "ct-8", "pri-5"]);
});
