// The cleaning of a restricted task's copies, in steps (issue-sync.md S14): a transaction reads at most SWEEP_ROWS rows, so a task with a
// long history is cleaned over several, each safe to run again, and one that finds the level lifted leaves what the lift read in.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { restrictedTitle, sweepRestricted, SWEEP_ROWS } from "./lib/issueRestricted";
import { KEY, NOW } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";
import { SECRET, held, open, secret, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

/** Rows of every table a step cleans, made as a read of Jira writes them. */
const dirty = (w: any, a: any, id: any, n: number) => w.t.run(async (ctx: any) => {
  for (let i = 0; i < n; i++) {
    await ctx.db.insert("task_comments", { task_id: id, author: "Bob", text: `${SECRET} remark ${i}`, comment_type: "note", created_at: NOW + i, external: { provider: "jira", id: `c${i}`, ours: false } });
    await ctx.db.insert("task_history", { task_id: id, actor_type: "system", action: "updated", field: "title", old_value: SECRET, new_value: `${SECRET} ${i}`, created_at: NOW + i });
    await ctx.db.insert("external_events", { team_id: a.team, source: "jira", kind: "issue_edited", title: `${SECRET} ${i}`, task_id: id, task_ids: [id], dedupe_key: `d${i}`, created_at: NOW + i });
    await ctx.db.insert("notifications", { recipient_user_id: a.user, type: "task_assigned", entity_type: "task", entity_id: String(id), message: `${SECRET} ${i}`, read: false, created_at: NOW + i });
  }
});
const left = async (w: any, id: any) => {
  const all = await w.t.run(async (ctx: any) => JSON.stringify({ c: await ctx.db.query("task_comments").collect(), h: await ctx.db.query("task_history").collect(), e: await ctx.db.query("external_events").collect(), n: await ctx.db.query("notifications").collect() }));
  return all.split(SECRET).length - 1;
};

test("a task with more rows than a step reads is cleaned over several steps, each of which reads no more than its share", async () => {
  const { w, a, task } = await held();
  tick();
  await w.apply(a.source, secret());
  await dirty(w, a, task._id, 7);
  expect(await left(w, task._id)).toBeGreaterThan(20);
  let state: any = { stage: "comments", title: true, before: {} };
  let steps = 0;
  while (state && steps < 50) {
    state = await w.t.run(async (ctx: any) => await sweepRestricted(ctx, await ctx.db.get(task._id), state, 5));
    steps++;
  }
  expect(state).toBeNull();
  expect(steps).toBeGreaterThan(4);
  expect(await left(w, task._id)).toBe(0);
  expect((await w.comments()).filter((c: any) => c.external && !c.external.ours)).toHaveLength(0);
});

test("a step that runs again over rows already cleaned changes nothing", async () => {
  const { w, a, task } = await held();
  tick();
  await w.apply(a.source, secret());
  await dirty(w, a, task._id, 3);
  const run = () => w.t.run(async (ctx: any) => { let s: any = { stage: "comments", title: true, before: {} }; while (s) s = await sweepRestricted(ctx, await ctx.db.get(task._id), s, 4); });
  await run();
  const once = JSON.stringify(await w.history());
  await run();
  expect(JSON.stringify(await w.history())).toBe(once);
});

test("a step that finds the level lifted takes nothing out: what the lift read in is for the task to keep", async () => {
  const { w, a, task } = await held();
  tick();
  await w.apply(a.source, secret());
  tick();
  await w.apply(a.source, open());
  await dirty(w, a, task._id, 2);
  const next = await w.t.run(async (ctx: any) => await sweepRestricted(ctx, await ctx.db.get(task._id), { stage: "comments", title: true, before: {} }, 5));
  expect(next).toBeNull();
  expect(await left(w, task._id)).toBeGreaterThan(5);
});

test("a task with 300 more comments than a step reads is clean after the steps the restriction schedules", async () => {
  const { w, a, task } = await held();
  await w.t.run(async (ctx: any) => {
    for (let i = 0; i < SWEEP_ROWS + 300; i++) await ctx.db.insert("task_comments", { task_id: task._id, author: "Bob", text: `${SECRET} ${i}`, comment_type: "note", created_at: NOW + i, external: { provider: "jira", id: `c${i}`, ours: false } });
  });
  tick();
  await w.applyBare(a.source, secret());
  // The restriction's own transaction marks and redacts the task alone: every copy is cleaned by the scheduled steps that follow.
  expect(await w.comments()).toHaveLength(SWEEP_ROWS + 300);
  expect((await w.task(task._id)).title).toBe(restrictedTitle("ENG-7"));
  await w.sweep();
  expect(await w.comments()).toHaveLength(0);
  expect((await w.task(task._id)).title).toBe(restrictedTitle("ENG-7"));
}, 60_000);

test("the notifications of more people than one step goes through are all replaced", async () => {
  const { w, a, task } = await held();
  const people: any[] = [];
  for (let i = 0; i < 13; i++) people.push(await w.person(a, `P${i}`, `p${i}@example.com`));
  tick();
  await w.apply(a.source, secret());
  await w.t.run(async (ctx: any) => {
    for (const who of people) await ctx.db.insert("notifications", { recipient_user_id: who, type: "task_assigned", entity_type: "task", entity_id: String(task._id), message: `assigned you to ct-1: ${SECRET}`, read: false, created_at: NOW });
  });
  let state: any = { stage: "notifications", title: true };
  let steps = 0;
  while (state && steps < 10) { state = await w.t.run(async (ctx: any) => await sweepRestricted(ctx, await ctx.db.get(task._id), state)); steps++; }
  expect(steps).toBe(2);
  expect(await left(w, task._id)).toBe(0);
});

test("a step stops when the rows it has read weigh more than the bytes it is allowed, whatever their number", async () => {
  const { w, a, task } = await held();
  tick();
  await w.apply(a.source, secret());
  const big = "x".repeat(400_000);
  await w.t.run(async (ctx: any) => {
    for (let i = 0; i < 12; i++) await ctx.db.insert("task_comments", { task_id: task._id, author: "Bob", text: `${SECRET} ${big}`, comment_type: "note", created_at: NOW + i, external: { provider: "jira", id: `c${i}`, ours: false } });
  });
  const next = await w.t.run(async (ctx: any) => await sweepRestricted(ctx, await ctx.db.get(task._id), { stage: "comments", title: true, before: {} }));
  // Twelve rows are far below the row budget, and the one step that read them has gone no further than the comments.
  expect(next).not.toBeNull();
  expect(next?.stage).toBe("history");
  expect(await w.comments()).toHaveLength(0);
}, 60_000);

test("more rows of one time than a page holds are all cleaned: the page grows instead of going past them", async () => {
  const { w, a, task } = await held();
  tick();
  await w.apply(a.source, secret());
  // Events are changed, not deleted, so a page that ended inside one time reads the same rows again unless it is longer.
  await w.t.run(async (ctx: any) => {
    for (let i = 0; i < 130; i++) await ctx.db.insert("external_events", { team_id: a.team, source: "jira", kind: "issue_edited", title: `${SECRET} ${i}`, task_id: task._id, task_ids: [task._id], dedupe_key: `d${i}`, created_at: NOW });
  });
  let state: any = { stage: "events", title: true, before: {} };
  for (let i = 0; i < 20 && state; i++) state = await w.t.run(async (ctx: any) => await sweepRestricted(ctx, await ctx.db.get(task._id), state));
  expect(state).toBeNull();
  expect(await left(w, task._id)).toBe(0);
});
