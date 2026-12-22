// What the lift sends of the comments written while a task was restricted: only the ones a person asked to push (issue-sync.md S14).
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf } from "./lib/issueProviders/jira.testkit";
import { KEY, jt } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { LEVEL, SECRET, deliver, held, jira, open, push, secret, tick } from "./jiraLift.testkit";
import { insertTaskComment } from "./tasks";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });


test("an internal note that nothing asked to push is not sent to Jira by the lift", async () => {
  const { w, a, task } = await held();
  // Unrestricted: the note schedules nothing.
  await w.t.run(async (ctx: any) => { await insertTaskComment(ctx, task._id, { author: "codecast", text: "Unblocked: ct-9 Secret other task is done", comment_type: "note" }); });
  expect((await w.scheduled()).filter((x) => x.name.includes("pushComment"))).toHaveLength(0);
  tick();
  await w.apply(a.source, secret());
  tick();
  await w.t.run(async (ctx: any) => { await insertTaskComment(ctx, task._id, { author: "codecast", text: "Unblocked: ct-9 Secret other task is done", comment_type: "note" }); });
  tick();
  await holding(async () => { await w.apply(a.source, open()); });
  expect((await w.scheduled()).filter((x) => x.name.includes("pushComment"))).toHaveLength(0);
});

test("a comment marked under one level is still sent when a second level comes before it went", async () => {
  const { w, a, task } = await held();
  tick();
  await w.apply(a.source, secret());
  tick();
  const c = await w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: "mine", comment_type: "note", created_at: Date.now() }));
  tick();
  await holding(async () => { await w.apply(a.source, open()); });
  tick(100);
  await w.apply(a.source, secret());
  expect(await w.t.action(internal.issueSync.pushComment, { comment_id: c })).toEqual({ skipped: "no_external" });
  tick();
  const before = (await w.scheduled()).filter((x) => x.name.includes("pushComment")).length;
  await holding(async () => { await w.apply(a.source, open()); });
  expect((await w.scheduled()).filter((x) => x.name.includes("pushComment")).length).toBe(before + 1);
});

test("a comment written just before the level, whose push ran just after it, is sent by the lift", async () => {
  const { w, a, task } = await held();
  tick();
  const c = await w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: "mine", comment_type: "note", created_at: Date.now() }));
  tick(5);
  await w.apply(a.source, secret());
  expect(await w.t.action(internal.issueSync.pushComment, { comment_id: c })).toEqual({ skipped: "no_external" });
  tick();
  await holding(async () => { await w.apply(a.source, open()); });
  expect((await w.scheduled()).filter((x) => x.name.includes("pushComment"))).toHaveLength(1);
});

test("an internal note written under a level never reaches Jira, end to end", async () => {
  const { w, a, task } = await held();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"], security: LEVEL });
  const real = globalThis.fetch;
  const posted: string[] = [];
  globalThis.fetch = ((i: any, init: any) => {
    if (init?.method === "POST" && String(i).endsWith("/comment")) { posted.push(String(init.body)); return Promise.resolve(new Response(JSON.stringify({ id: "77" }), { status: 201 })); }
    return real(i, init);
  }) as any;
  tick(); j.f.updated = jt(Date.now());
  await deliver(w, a);
  await w.t.run(async (ctx: any) => { await insertTaskComment(ctx, task._id, { author: "codecast", text: "Internal: moved past sd-1", comment_type: "note" }); });
  tick(); delete j.f.security; j.f.updated = jt(Date.now());
  await deliver(w, a);
  await settle();
  expect(posted.join()).not.toContain("moved past sd-1");
});

test("a comment's mark goes when the comment is sent, and the comment is on Jira once", async () => {
  const { w, a, task, row } = await held();
  jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  tick();
  await w.apply(a.source, secret());
  const c = await w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: "mine", comment_type: "note", created_at: Date.now() }));
  await w.t.action(internal.issueSync.pushComment, { comment_id: c });
  expect((await row()).external.comments_waiting).toEqual([c]);
  // Asked again, it is marked once.
  await w.t.action(internal.issueSync.pushComment, { comment_id: c });
  expect((await row()).external.comments_waiting).toEqual([c]);
  const posted: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = ((i: any, init: any) => {
    if (init?.method === "POST" && String(i).endsWith("/comment")) { posted.push(String(init.body)); return Promise.resolve(new Response(JSON.stringify({ id: "77" }), { status: 201 })); }
    return real(i, init);
  }) as any;
  tick();
  await holding(async () => { await w.apply(a.source, open()); });
  await w.t.action(internal.issueSync.pushComment, { comment_id: c });
  expect(posted).toHaveLength(1);
  expect((await row()).external.comments_waiting).toBeUndefined();
  expect((await w.comments())[0].external).toMatchObject({ provider: "jira", ours: true });
});

test("a mark stays for the next lift when a new level comes before the comment went", async () => {
  const { w, a, task, row } = await held();
  tick();
  await w.apply(a.source, secret());
  const c = await w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: "mine", comment_type: "note", created_at: Date.now() }));
  await w.t.action(internal.issueSync.pushComment, { comment_id: c });
  tick();
  await holding(async () => { await w.apply(a.source, open()); });
  tick();
  await w.apply(a.source, secret());
  expect((await row()).external.comments_waiting).toEqual([c]);
});

test("a comment deleted before the lift loses its mark and nothing is sent for it", async () => {
  const { w, a, task, row } = await held();
  tick();
  await w.apply(a.source, secret());
  const c = await w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: "mine", comment_type: "note", created_at: Date.now() }));
  await w.t.action(internal.issueSync.pushComment, { comment_id: c });
  await w.t.run(async (ctx: any) => { await ctx.db.delete(c); });
  tick();
  await holding(async () => { await w.apply(a.source, open()); });
  expect((await w.scheduled()).filter((x) => x.name.includes("pushComment"))).toHaveLength(0);
  expect((await row()).external.comments_waiting).toBeUndefined();
});

test("a task keeps the marks of the last 200 comments asked for under a level, and no more", async () => {
  const { w, a, task, row } = await held();
  tick();
  await w.apply(a.source, secret());
  const ids: any[] = await w.t.run(async (ctx: any) => {
    const out: any[] = [];
    for (let i = 0; i < 205; i++) out.push(await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: `mine ${i}`, comment_type: "note", created_at: Date.now() + i }));
    return out;
  });
  for (const id of ids) await w.t.mutation(internal.issuePush.holdComment, { comment_id: id });
  expect((await row()).external.comments_waiting).toEqual(ids.slice(5));
});

test("the lift sends the marked comments the oldest first, one a second", async () => {
  const { w, a, task } = await held();
  tick();
  await w.apply(a.source, secret());
  const ids: any[] = await w.t.run(async (ctx: any) => {
    const out: any[] = [];
    for (let i = 0; i < 3; i++) out.push(await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: `mine ${i}`, comment_type: "note", created_at: Date.now() + i }));
    return out;
  });
  for (const id of ids) await w.t.mutation(internal.issuePush.holdComment, { comment_id: id });
  tick();
  await holding(async () => { await w.apply(a.source, open()); });
  const jobs = (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((x: any) => x.name.includes("pushComment")).sort((x: any, y: any) => x.scheduledTime - y.scheduledTime);
  expect(jobs.map((j: any) => j.args[0].comment_id)).toEqual(ids);
  expect(jobs.map((j: any) => j.scheduledTime - jobs[0].scheduledTime)).toEqual([0, 1000, 2000]);
});
