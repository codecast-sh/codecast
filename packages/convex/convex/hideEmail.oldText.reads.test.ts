// What it costs to name the authors of old text: the documents read for a task with 100 comments by 5 people, a project with
// 40 updates by 5 people and a plan with 200 lines. Printed, and bounded by the number of people, not of rows.
import { expect, setDefaultTimeout, test } from "bun:test";
import { hideWorld } from "./hideEmail.testkit";
import { countingDb } from "./docReads.testkit";
import { taskCommentsWithSessionInfo } from "./lib/commentSessionInfo";
import { updatesWithComments } from "./projectUpdates";
import { namedPlanLines } from "./lib/storedAuthors";

setDefaultTimeout(60_000);

async function crowd() {
  const w = await hideWorld(true);
  const people = await w.t.run(async (ctx: any) => {
    const out: any[] = [w.mia, w.cat, w.ada, w.max];
    out.push(await ctx.db.insert("users", { name: "Eve", email: "eve@example.dev", team_id: w.team }));
    await ctx.db.insert("team_memberships", { user_id: out[4], team_id: w.team, role: "member", joined_at: 1, visibility: "full" });
    return out;
  });
  return { ...w, people };
}

test("a task with 100 comments by 5 people, a project with 40 updates by 5 people", async () => {
  const w = await crowd();
  const { task, project } = await w.t.run(async (ctx: any) => {
    const task = await ctx.db.insert("tasks", { team_id: w.team, workspace: `team:${w.team}`, user_id: w.ada, creator_user_id: w.ada, title: "T", short_id: "ta-1", task_type: "task", priority: "medium", source: "human", status: "open", created_at: 1, updated_at: 1 });
    const project = await ctx.db.insert("projects", { team_id: w.team, workspace: `team:${w.team}`, user_id: w.ada, title: "P", short_id: "pr-1", status: "active", created_at: 1, updated_at: 1 } as any);
    for (let i = 0; i < 100; i++) await ctx.db.insert("task_comments", { task_id: task, author: i % 5 ? "Ada" : "mia.cole@example.dev", author_user_id: w.people[i % 5], text: `c${i}`, comment_type: "note", created_at: i + 1 });
    for (let i = 0; i < 40; i++) await ctx.db.insert("project_updates", { project_id: project, user_id: w.people[i % 5], author: "x", author_user_id: w.people[i % 5], author_kind: "user", kind: "update", body: `u${i}`, created_at: i + 1, updated_at: i + 1 });
    return { task, project };
  });
  const counts = await w.t.run(async (ctx: any) => {
    const a = countingDb(ctx.db);
    await taskCommentsWithSessionInfo({ db: a.db }, task, w.max);
    const b = countingDb(ctx.db);
    await updatesWithComments({ db: b.db }, project, w.max);
    return { task: a.reads, updates: b.reads };
  });
  console.log(`reads: task ${JSON.stringify(counts.task)} updates ${JSON.stringify(counts.updates)}`);
  // Before: 100 comment rows and 40 update rows. After: the same rows, one read per person whose stored name could be an address
  // (one of the comments' five, all of the updates'), and the two memberships that prove the reader shares a team with her.
  expect(counts.task.count).toBeLessThanOrEqual(100 + 1 + 2);
  expect(counts.updates.count).toBeLessThanOrEqual(40 + 5 + 2);
});

test("a plan with 200 lines: nothing is read when every author is a name, one roster once when some are addresses", async () => {
  const w = await crowd();
  const plan = await w.t.run((ctx: any) => ctx.db.insert("plans", { team_id: w.team, workspace: `team:${w.team}`, user_id: w.ada, short_id: "pl-1", title: "P", status: "active", source: "human", task_ids: [], created_at: 1, updated_at: 1 }));
  const row = await w.t.run((ctx: any) => ctx.db.get(plan));
  const lines = (author: (i: number) => string) => Array.from({ length: 200 }, (_, i) => ({ type: "note", timestamp: i + 1, content: `l${i}`, author: author(i) }));
  const counts = await w.t.run(async (ctx: any) => {
    const names = countingDb(ctx.db);
    const named = await namedPlanLines({ db: names.db }, w.max, row, lines((i) => ["Ada", "Max", "Eve", "role-planner"][i % 4] === "role-planner" ? "Role Planner" : ["Ada", "Max", "Eve"][i % 3]));
    const addresses = countingDb(ctx.db);
    const read = await namedPlanLines({ db: addresses.db }, w.max, row, lines((i) => (i % 4 ? "mia.cole@example.dev" : "mia.cole")));
    return { names: names.reads, addresses: addresses.reads, authors: [...new Set(read.map((l: any) => l.author))] };
  });
  console.log(`reads: plan of names ${JSON.stringify(counts.names)} plan of addresses ${JSON.stringify(counts.addresses)}`);
  expect(counts.names.count).toBe(0);
  // The team's memberships (5) and its people (5, the plan's owner among them), once, for 200 lines.
  expect(counts.addresses.count).toBeLessThanOrEqual(5 + 5 + 4);
  expect(counts.authors).toEqual(["Teammate"]);
});
