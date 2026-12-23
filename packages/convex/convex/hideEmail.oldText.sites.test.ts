// The other places old text is read for a person or an agent: a task's resume note, the plan snippet and context an agent is
// handed, the grounding input of a cause, the tools a connected app reads a task with and the decisions a goal is proposed from.
import { expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { groundInput } from "./lineGround";
import { readGoalCandidates } from "./orgSaid";

setDefaultTimeout(60_000);
const TOKEN = "s".repeat(64);

async function world() {
  const w = await hideWorld(false);
  const ids = await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.mia, { name: "Mia" });
    await ctx.db.insert("api_tokens", { user_id: w.max, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 } as any);
    const scope = { team_id: w.team, workspace: `team:${w.team}` };
    const task = await ctx.db.insert("tasks", { ...scope, user_id: w.ada, creator_user_id: w.ada, title: "T", short_id: "ta-s", task_type: "task", priority: "medium", source: "human", status: "in_progress", created_at: 1, updated_at: 1 });
    await ctx.db.insert("task_comments", { task_id: task, author: MIA, author_user_id: w.mia, text: "halfway", comment_type: "progress", created_at: 10 });
    await ctx.db.insert("task_comments", { task_id: task, author: "mia.cole", author_user_id: w.mia, text: "later", comment_type: "note", created_at: 20 });
    const plan = await ctx.db.insert("plans", { ...scope, user_id: w.ada, short_id: "pl-s", title: "Pl", status: "active", source: "human", task_ids: [task], created_at: 1, updated_at: 1,
      entries: [{ type: "progress", timestamp: Date.now() - 5, content: "wrote the parser", author: MIA }, { type: "decision", timestamp: Date.now() - 4, content: "ship it", author: "mia.cole", rationale: "why not" }] });
    return { task, plan };
  });
  await w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
  return { ...w, ...ids };
}

test("the resume note and the newest comment name their author without the address", async () => {
  const w = await world();
  const r: any = await w.t.query(api.taskResume.context, { api_token: TOKEN, short_id: "ta-s" });
  expect(r.progress.author).toBe("Mia");
  expect(r.newer.latest.author).toBe("Mia");
});

test("the plan an agent is handed and the plan's context name their authors without the address", async () => {
  const w = await world();
  const snippet: any = await w.t.query(api.plans.snippet, { api_token: TOKEN, plan_short_id: "pl-s" });
  expect(JSON.stringify(snippet)).not.toMatch(/mia\.cole/i);
  const context: any = await w.as(w.max).query(api.plans.webPlanContext, { plan_id: w.plan });
  expect(context.recent_log.map((e: any) => e.author)).toEqual(["Mia"]);
});

test("the grounding input of a cause carries the name, not the address", async () => {
  const w = await world();
  const input = await w.t.run(async (ctx: any) => groundInput(ctx, await ctx.db.get(w.task)));
  expect(input.comments.map((c: any) => c.author)).toEqual(["Mia", "Mia"]);
});

test("a connected app reads the task's comments under the name", async () => {
  const w = await world();
  const r: any = await w.t.query(internal.mcpTools.run, { user_id: w.max, tool: "read_task", args: { id: "ta-s" }, auth: "grant" });
  expect(r.result.comments.map((c: any) => c.author)).toEqual(["Mia", "Mia"]);
});

test("a goal is proposed from a decision under the name, not the address", async () => {
  const w = await world();
  const read = await w.t.run(async (ctx: any) => readGoalCandidates(ctx, w.max, w.team, Date.now()));
  const planned = read.candidates.filter((c: any) => c.kind === "plan");
  expect(planned.map((c: any) => c.by)).toEqual(["Mia"]);
});
