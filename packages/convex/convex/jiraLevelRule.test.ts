// The rule of a security level (issue-sync.md S15): nothing written while a level is on is ever sent, and the lift is an ordinary first read. These are the
// cases a review found at the old, longer rule, each as it reads under this one, and the rules of the refused write and of a deletion that came with them.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { adf } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { LEVEL, SECRET, deliver, edit, everywhere, held, jira, open, push, secret, tick } from "./jiraLift.testkit";
import { sweepRestricted } from "./lib/issueRestricted";
import { patchTask } from "./lib/taskWrite";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); setSystemTime(NOW); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const JIRA = { summary: SECRET, description: adf("The details"), labels: ["hr"] };
const TODO = { id: "1", name: "To Do", statusCategory: { key: "new" } };
type World = Awaited<ReturnType<typeof held>>["w"];

/** An edit as the task mutations make it: the write and the push it schedules, in one transaction. */
const typed = async (w: World, task: any, updates: Record<string, unknown>) => { await w.t.run(async (ctx: any) => { await patchTask(ctx, await ctx.db.get(task._id), updates); }); await settle(); };
const lvl = async (w: World, a: any, j: any) => { tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); };
const lift = async (w: World, a: any, j: any) => { tick(); delete j.f.security; j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); tick(); await deliver(w, a); await settle(); };
const kept = async (w: World, field?: string) => (await w.history()).filter((h: any) => h.action === "text_replaced_by_sync" && (!field || h.field === field)).map((h: any) => [h.field, h.old_value]);
/** Wait for a push the scheduler runs on a real timer, which may still be at its requests when `settle` returns. */
const until = async (done: () => Promise<boolean>) => { for (let i = 0; i < 80 && !(await done()); i++) { await new Promise((r) => setTimeout(r, 25)); await settle(); } };
const pending = async (w: World, name: string) => (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((x: any) => x.name.includes(name) && x.state.kind === "pending");

/** The action with a hook that runs between its look at the task and its next write. */
async function racing(w: World, handler: any, args: any, hook: () => Promise<void>) {
  let done = false;
  const ctx = {
    runQuery: (r: any, a: any) => w.t.query(r, a),
    runAction: (r: any, a: any) => w.t.action(r, a),
    runMutation: async (r: any, a: any) => { if (!done) { done = true; await hook(); } return await w.t.mutation(r, a); },
  };
  return await handler._handler(ctx, args);
}

/** What goes out to Jira as a comment. */
function comments() {
  const inner = globalThis.fetch;
  const out: unknown[] = [];
  globalThis.fetch = (async (input: any, init: any) => {
    if ((init?.method ?? "GET") === "GET") return inner(input, init);
    if (init.method === "POST" && String(input).endsWith("/comment")) { out.push(init.body); await new Promise((r) => setTimeout(r, 5)); return new Response(JSON.stringify({ id: String(70 + out.length) }), { status: 201 }); }
    return inner(input, init);
  }) as typeof fetch;
  return out;
}

/* ---------------- what is written under a level is never sent, and the lift brings Jira's ---------------- */

test("a description written and cleared under a level: nothing is sent and Jira's own text is back", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA); await lvl(w, a, j);
  await typed(w, task, { description: "Draft" }); await typed(w, task, { description: "" });
  await lift(w, a, j);
  expect({ jira: j.f.description, here: (await row()).description, puts: j.puts.length }).toEqual({ jira: JIRA.description, here: "The details", puts: 0 });
});

test("a title written and put back to the placeholder under a level: nothing is sent and Jira's own title is back", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA); await lvl(w, a, j);
  const placeholder = (await row()).title;
  await typed(w, task, { title: "Draft" }); await typed(w, task, { title: placeholder });
  await lift(w, a, j);
  expect({ jira: j.f.summary, here: (await row()).title, puts: j.puts.length }).toEqual({ jira: SECRET, here: SECRET, puts: 0 });
  expect(await kept(w)).toEqual([]);
});

test("a description of the person's own, cleared under a level, is not cleared in Jira: the lift brings back what Jira holds", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA);
  await typed(w, task, { description: "Mine" }); expect(j.puts.length).toBe(1);
  await lvl(w, a, j); expect((await row()).description).toBe("Mine");
  await typed(w, task, { description: "" }); await lift(w, a, j);
  expect(j.puts.length).toBe(1);
  expect((await row()).description).toBe("Mine");
});

test("a label added under a level is not sent and not kept: Jira's labels are the task's, and the label is in the history", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA); await lvl(w, a, j);
  expect((await row()).labels).toEqual([]);
  await typed(w, task, { labels: ["mine"] }); await lift(w, a, j);
  expect({ jira: [...j.f.labels], here: (await row()).labels, puts: j.puts.length }).toEqual({ jira: ["hr"], here: ["hr"], puts: 0 });
  expect(await kept(w, "labels")).toEqual([["labels", "mine"]]);
});

test("a description typed and cleared in one go under a level schedules no push", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA); await lvl(w, a, j);
  await holding(async () => { await w.t.run(async (ctx: any) => { await patchTask(ctx, await ctx.db.get(task._id), { description: "D" }); await patchTask(ctx, await ctx.db.get(task._id), { description: "" }); }); });
  expect(await pending(w, "pushTask")).toEqual([]);
  await lift(w, a, j);
  expect(j.f.description).toEqual(JIRA.description);
  expect((await row()).description).toBe("The details");
});

test("a label removal that waited for its retry (429) when the level came is dropped with the rest: the retry sends nothing", async () => {
  const { w, a, task, row } = await held({ labels: ["hr", "pay"] }); tick(); const j = jira({ ...JIRA, labels: ["hr", "pay"] });
  await typed(w, task, { labels: ["hr", "pay", "own"] }); expect([...j.f.labels].sort()).toEqual(["hr", "own", "pay"]);
  tick(); await deliver(w, a); j.fail = true;
  await w.t.run(async (ctx: any) => { await ctx.db.patch(task._id, { labels: ["hr", "own"] }); });
  await holding(async () => { await push(w, task._id, ["labels"]); });
  const jobs = (await pending(w, "issueSync:pushTask")).filter((x: any) => x.args[0].attempt);
  expect(jobs.length).toBe(1);
  j.fail = false; const before = [...j.f.labels].sort(); await lvl(w, a, j);
  await w.t.action(internal.issueSync.pushTask, jobs[0].args[0]);
  await lift(w, a, j);
  expect({ jira: [...j.f.labels].sort(), here: [...(await row()).labels].sort() }).toEqual({ jira: before, here: before });
});

test("an issue Jira unassigned while the task was restricted leaves nobody on the task at the lift, and an assignee a person chose meanwhile is not sent", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira({ ...JIRA, assignee: { accountId: "ana", displayName: "Ana", emailAddress: "alpha-ana@acme.dev" } });
  await deliver(w, a);
  expect((await row()).assignee).toBeDefined();
  await lvl(w, a, j);
  j.f.assignee = null;
  await lift(w, a, j);
  expect((await row()).assignee).toBeUndefined();
  expect(j.puts).toEqual([]);
  void task;
});

/* ---------------- what is dropped is kept in the history ---------------- */

test("a status and an assignee changed here under a level, and a status that waited when it came, are in the history when the lift replaces them", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira({ ...JIRA, status: TODO });
  await deliver(w, a);
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await typed(w, task, { status: "in_progress" });
  expect((await row()).external.held_fields).toEqual(["status"]);
  await lvl(w, a, j);
  expect((await row()).external.held_fields).toBeUndefined();
  expect((await row()).external.dropped?.fields).toEqual(["status"]);
  await edit(w, a, task._id, "assignee", String(a.user));
  await w.patch(task._id, { workspace: `team:${a.team}` });
  await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] });
  await lift(w, a, j);
  expect(j.puts).toEqual([]);
  expect((await row()).status).toBe("open");
  expect((await row()).assignee).toBeUndefined();
  expect(await kept(w)).toEqual([["status", "in_progress"], ["assignee", String(a.user)]]);
});

test("a label added and a label taken off here under a level are both in the history, the removal without a name", async () => {
  const { w, a, task, row } = await held({ labels: ["hr", "pay"] }); tick(); const j = jira({ ...JIRA, labels: ["hr", "pay"] });
  await typed(w, task, { labels: ["hr", "pay", "own"] });
  await lvl(w, a, j);
  await edit(w, a, task._id, "labels", []);
  await edit(w, a, task._id, "labels", ["mine"]);
  await lift(w, a, j);
  expect(j.puts).toHaveLength(1);
  expect((await row()).labels?.slice().sort()).toEqual(["hr", "own", "pay"]);
  const rows = await kept(w, "labels");
  expect(rows).toContainEqual(["labels", "mine"]);
  expect(rows).toContainEqual(["labels", "a label change made here was not sent"]);
  expect(JSON.stringify(rows)).not.toContain("hr");
});

/* ---------------- a comment that is not sent says so ---------------- */

test("a comment written under a level, or while the task is filed elsewhere, or whose push found either, carries the mark for good", async () => {
  const mod = await import("./issueSync");
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA); comments();
  const person = w.t.withIdentity({ subject: `${a.user}|s` });
  const add = async (text: string) => { await person.mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text }); await settle(); return (await w.comments()).find((c: any) => c.text === text); };
  await w.patch(task._id, { workspace: `user:${a.user}` });
  expect((await add("away"))?.external).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "elsewhere" });
  await w.patch(task._id, { workspace: `team:${a.team}` });
  expect((await add("fine"))?.external?.not_sent).toBeUndefined();
  await lvl(w, a, j);
  expect((await add("under"))?.external).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "restricted" });
  const late = await w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: "late", comment_type: "note", created_at: Date.now() }));
  await w.t.action(internal.issueSync.pushComment, { comment_id: late });
  expect((await w.comments()).find((c: any) => c.text === "late")?.external).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "restricted" });
  await lift(w, a, j);
  expect((await w.comments()).filter((c: any) => c.external?.not_sent).map((c: any) => c.text).sort()).toEqual(["away", "late", "under"]);
  void mod;
});

test("a comment on a task whose project no longer syncs says so, not that the task moved, and a moved task still says elsewhere", async () => {
  const { w, a, task, row } = await held(); tick(); jira(JIRA); comments();
  const person = w.t.withIdentity({ subject: `${a.user}|s` });
  const add = async (text: string) => { await person.mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text }); await settle(); return (await w.comments()).find((c: any) => c.text === text); };
  await person.mutation(api.issueSync.removeSource, { id: a.source });
  expect((await row()).external.source_id).toBeUndefined();
  expect((await add("gone"))?.external).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "unsynced" });
  // The push that finds it so later says the same, and the workspace being the task's own changes nothing.
  const late = await w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: "late", comment_type: "note", created_at: Date.now() }));
  await w.t.mutation(internal.issuePush.markNotSent, { comment_id: late, level_n: 0 });
  expect((await w.comments()).find((c: any) => c.text === "late")?.external?.not_sent_why).toBe("unsynced");
});

test("a note codecast writes for itself under a level gets no mark", async () => {
  const { w, a, task } = await held(); tick(); jira(JIRA);
  await w.apply(a.source, secret());
  const { insertTaskComment } = await import("./tasks");
  await w.t.run(async (ctx: any) => { await insertTaskComment(ctx, task._id, { author: "codecast", text: "Unblocked", comment_type: "note" }); });
  expect((await w.comments()).find((c: any) => c.text === "Unblocked")?.external).toBeUndefined();
});

/* ---------------- when a level counts ---------------- */

test("a level set just after the read that found the issue moved, with Jira's clock behind ours, still takes the text out", async () => {
  const { w, a, row } = await held(); tick(); const j = jira(JIRA);
  Object.assign(j.f, { project: { id: "20000", key: "X", name: "X" }, updated: jt(Date.now() - 2000) });
  await deliver(w, a); expect((await row()).external.gone).toBe(true);
  Object.assign(j.f, { security: LEVEL, updated: jt(Date.now() - 1000) });
  tick(5000); await deliver(w, a); await settle();
  for (let i = 0; i < 3; i++) { tick(15 * 60_000); await deliver(w, a); await settle(); }
  expect({ r: (await row()).external.restricted, t: (await row()).title }).toEqual({ r: true, t: expect.stringContaining("restricted") });
});

test("a level set between Jira's answer that the issue moved and the mark takes the text out when its own delivery comes", async () => {
  const { w, a, row } = await held(); tick(); const j = jira(JIRA);
  Object.assign(j.f, { project: { id: "20000", key: "X", name: "X" }, updated: jt(Date.now()) });
  const inner = globalThis.fetch; let once = true;
  globalThis.fetch = (async (i: any, init: any) => { const r = await inner(i, init); if (once && String(i).includes("/issue/10001")) { once = false; tick(200); Object.assign(j.f, { security: LEVEL, updated: jt(Date.now()) }); tick(200); } return r; }) as any;
  await deliver(w, a); expect((await row()).external.gone).toBe(true);
  tick(2000); await deliver(w, a); await settle();
  expect({ r: (await row()).external.restricted, t: (await row()).title }).toEqual({ r: true, t: "ENG-7 (restricted in Jira)" });
});

test("a deletion or an issue marked gone never moves the time of the newest read that found no level", async () => {
  const { w, a, row } = await held(); tick(); const j = jira(JIRA);
  const clear = (await row()).external.clear_at;
  expect(clear).toBeDefined();
  tick(10 * 60_000);
  Object.assign(j.f, { project: { id: "20000", key: "X", name: "X" }, updated: jt(Date.now()) });
  await deliver(w, a);
  expect((await row()).external.gone).toBe(true);
  expect((await row()).external.clear_at).toBe(clear);
  tick(60_000); await deliver(w, a, "jira:issue_deleted");
  expect((await row()).external.clear_at).toBe(clear);
});

test("a push that finds a level a newer read has lifted does not take the task out, and its fields go through the ordinary retry", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira({ ...JIRA, security: LEVEL });
  await edit(w, a, task._id, "title", "Typed");
  const inner = globalThis.fetch; let once = true;
  globalThis.fetch = (async (i: any, init: any) => {
    const r = await inner(i, init);
    if (once && String(i).includes("/issue/10001")) { once = false; tick(); delete j.f.security; j.f.updated = jt(Date.now()); await w.apply(a.source, open()); }
    return r;
  }) as any;
  await holding(async () => { await push(w, task._id, ["title"]); });
  expect((await row()).external.restricted).toBeUndefined();
  const retry = (await pending(w, "issueSync:pushTask")).filter((x: any) => x.args[0].attempt);
  expect(retry).toHaveLength(1);
  await w.t.action(internal.issueSync.pushTask, retry[0].args[0]);
  expect({ here: (await row()).title, jira: j.f.summary }).toEqual({ here: "Typed", jira: "Typed" });
});

/* ---------------- what a push records ---------------- */

test("a write that landed unanswered, then a 400 for another field of a later push, then a newer title: the newer title is Jira's end", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA);
  const real = globalThis.fetch; let mode = "502";
  globalThis.fetch = (async (i: any, init: any) => {
    if (init?.method !== "PUT") return real(i, init);
    if (mode === "502") { await real(i, init); return new Response("x", { status: 502 }); }
    if (mode === "400") return new Response("{}", { status: 400 });
    return real(i, init);
  }) as any;
  await edit(w, a, task._id, "title", "X edit");
  await holding(async () => { await push(w, task._id, ["title"]); });
  expect(j.f.summary).toBe("X edit"); mode = "400"; tick();
  await edit(w, a, task._id, "labels", ["hr", "bad"]);
  await holding(async () => { await push(w, task._id, ["title", "labels"]); });
  mode = "ok"; tick(); await edit(w, a, task._id, "title", "Y edit"); await push(w, task._id, ["title"]); await settle();
  tick(); await deliver(w, a); await settle();
  expect({ here: (await row()).title, jira: j.f.summary }).toEqual({ here: "Y edit", jira: "Y edit" });
});

test("our own earlier title shown by Jira while a push holds the lease is not taken for Jira's at a level", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA);
  await typed(w, task, { title: "Person X" }); expect(j.f.summary).toBe("Person X"); tick();
  j.fail = true; await edit(w, a, task._id, "title", "Person Y");
  const lease = await w.t.mutation(internal.issuePush.begin, { task_id: task._id, fields: ["title"] }) as any;
  await deliver(w, a); await w.t.mutation(internal.issuePush.end, { task_id: task._id, lease: lease.lease });
  await edit(w, a, task._id, "title", "Person X");
  await lvl(w, a, j);
  expect((await row()).title).toBe("Person X");
});

test("a person's title held while the task is filed elsewhere, that Jira still shows as we wrote it, is the person's words after the level", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA);
  await typed(w, task, { title: "First title" }); expect(j.f.summary).toBe("First title");
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await typed(w, task, { title: "Second title" });
  tick(); j.f.updated = jt(Date.now()); await deliver(w, a);
  await edit(w, a, task._id, "title", "First title");
  await w.patch(task._id, { workspace: `team:${a.team}` });
  await lvl(w, a, j);
  expect((await row()).external.restricted).toBe(true);
  expect((await row()).title).toBe("First title");
});

/* ---------------- comments are decided when they are written ---------------- */

test("a comment written under a level is not sent, whether the lift lands before its push looked or after", async () => {
  const mod = await import("./issueSync");
  const { w, a, row } = await held(); tick(); jira(JIRA); const out = comments(); await w.apply(a.source, secret());
  const person = w.t.withIdentity({ subject: `${a.user}|s` });
  const short_id = (await row()).short_id;
  await holding(async () => { await person.mutation(api.tasks.webAddComment, { short_id, text: "Mine" }); });
  expect(await pending(w, "pushComment")).toEqual([]);
  const [c] = (await w.comments()).filter((x: any) => x.text === "Mine");
  tick();
  await racing(w, mod.pushComment, { comment_id: c._id }, async () => { await w.applyBare(a.source, open()); });
  await settle();
  await w.t.action(internal.issueSync.pushComment, { comment_id: c._id });
  await settle();
  expect(out).toHaveLength(0);
});

test("a comment written just before the level, whose push meets the level, is not sent then or after the lift", async () => {
  const { w, a, row } = await held(); tick(); const j = jira(JIRA); const out = comments();
  const person = w.t.withIdentity({ subject: `${a.user}|s` });
  const short_id = (await row()).short_id;
  await holding(async () => { await person.mutation(api.tasks.webAddComment, { short_id, text: "Mine" }); });
  const jobs = await pending(w, "pushComment");
  expect(jobs).toHaveLength(1);
  await lvl(w, a, j);
  await w.t.action(internal.issueSync.pushComment, jobs[0].args[0]);
  await lift(w, a, j);
  expect(out).toHaveLength(0);
});

for (const restricted of [false, true]) test(`a comment written while the task is filed elsewhere is never sent, though the task is back before its push holds (restricted: ${restricted})`, async () => {
  const mod = await import("./issueSync");
  const { w, a, task } = await held(); tick(); jira(JIRA); const out = comments(); if (restricted) await w.apply(a.source, secret());
  await w.patch(task._id, { workspace: `user:${a.user}` });
  const c = await w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: "Private", comment_type: "note", created_at: Date.now() }));
  await racing(w, mod.pushComment, { comment_id: c }, async () => { await w.patch(task._id, { workspace: `team:${a.team}` }); await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] }); });
  await settle(); if (restricted) { tick(); await w.apply(a.source, open()); await settle(); }
  expect(out).toHaveLength(0);
});

/* ---------------- a task that leaves the project and comes back ---------------- */

test("a task a person dropped, which Jira could not take, stays dropped when the issue leaves and comes back", async () => {
  const { w, a, task, row } = await held({ status: TODO }); tick(); const j = jira({ ...JIRA, status: TODO });
  await typed(w, task, { status: "dropped" }); expect((j.f.status as any).name).toBe("To Do");
  tick(); await deliver(w, a); expect((await row()).status).toBe("dropped");
  tick(); Object.assign(j.f, { project: { id: "20000", key: "X", name: "X" }, updated: jt(Date.now()) }); await deliver(w, a);
  expect((await row()).external.gone).toBe(true);
  tick(); Object.assign(j.f, { project: { id: "10000", key: "ENG", name: "Engineering" }, updated: jt(Date.now()) }); await deliver(w, a);
  expect((await row()).status).toBe("dropped");
});

test("a task the leaving dropped is open again when the issue comes back", async () => {
  const { w, a, row } = await held({ status: TODO }); tick(); const j = jira({ ...JIRA, status: TODO });
  const was = (await row()).status;
  tick(); Object.assign(j.f, { project: { id: "20000", key: "X", name: "X" }, updated: jt(Date.now()) }); await deliver(w, a);
  expect(await row()).toMatchObject({ status: "dropped", external: { gone: true, gone_dropped: true } });
  tick(); Object.assign(j.f, { project: { id: "10000", key: "ENG", name: "Engineering" }, updated: jt(Date.now()) }); await deliver(w, a);
  expect((await row()).status).toBe(was);
  expect((await row()).external.gone_dropped).toBeUndefined();
});

/* ---------------- a held field that Jira refuses (a task filed elsewhere) ---------------- */

/** Jira answers 400 to a write that adds the label "bad". */
function refusesLabel(label = "bad") {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => {
    if (init?.method === "PUT" && String(init.body).includes(`"add":"${label}"`)) return new Response(JSON.stringify({ errorMessages: ["labels is not on the screen"] }), { status: 400 });
    return inner(i, init);
  }) as typeof fetch;
}

test("a held field Jira refuses alone leaves the held list and keeps its error note, so the next edit is not blocked by it", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA); refusesLabel();
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await typed(w, task, { labels: ["hr", "bad"] });
  expect((await row()).external.held_fields).toEqual(["labels"]);
  await w.patch(task._id, { workspace: `team:${a.team}` });
  await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] }); await settle();
  expect((await row()).external.held_fields).toBeUndefined();
  expect((await row()).external.last_error).toBeTruthy();
  await typed(w, task, { title: "Title three" });
  await until(async () => (await row()).external.push_lease === undefined);
  expect(j.f.summary).toBe("Title three");
});

test("one 400 that covers several held fields loses none of the good ones, and the new edit goes", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA); refusesLabel();
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await typed(w, task, { labels: ["hr", "bad"], description: "Words" });
  expect((await row()).external.held_fields?.slice().sort()).toEqual(["description", "labels"]);
  // back, without the resume that would send the held ones alone: the next edit carries them
  await w.patch(task._id, { workspace: `team:${a.team}` });
  await typed(w, task, { title: "Title three" });
  await until(async () => (await row()).external.push_lease === undefined);
  expect(j.f.summary).toBe("Title three");
  expect(JSON.stringify(j.f.description)).toContain("Words");
  expect(j.f.labels).not.toContain("bad");
  expect((await row()).external.held_fields).toBeUndefined();
  await typed(w, task, { title: "Title four" });
  await until(async () => (await row()).external.push_lease === undefined);
  expect(j.f.summary).toBe("Title four");
});

/* ---------------- the cleaning of a task with many comments ---------------- */

for (const [n, len, step] of [[60, 10, 3], [300, 32000, 2], [2500, 10, 2]] as const) test(`the cleaning of ${n} comments of one time, ours among them, ${len} characters each, takes Jira's out and leaves ours`, async () => {
  const { w, a, task } = await held(); tick();
  await w.t.run(async (ctx: any) => { for (let i = 0; i < n; i++) await ctx.db.insert("task_comments", { task_id: task._id, author: "B", text: "LEAK".padEnd(len, "x"), comment_type: "note", created_at: NOW, external: { provider: "jira", id: `c${i}`, ...(i % step === 0 ? { ours: true } : {}) } }); });
  await holding(async () => {
    await w.applyBare(a.source, secret()); const [t] = await w.tasks();
    let state: any = { stage: "comments", title: true, before: {} }; let i = 0;
    for (; i < 200 && state; i++) state = await w.t.run(async (ctx: any) => await sweepRestricted(ctx, await ctx.db.get(t._id), state));
    expect(state).toBeNull();
    const left = await w.comments();
    expect({ jira: left.filter((c: any) => !c.external?.ours).length, ours: left.filter((c: any) => c.external?.ours).length }).toEqual({ jira: 0, ours: Math.ceil(n / step) });
  });
}, 60000);

test("no text of Jira's is anywhere once a level is on, whatever the task held", async () => {
  const { w, a, task } = await held(); tick();
  await typed(w, task, { title: "Mine" });
  await w.apply(a.source, secret());
  const all = await everywhere(w, task._id, ["sync_actions", "sync_outbox", "sync_heads", "change_log"]);
  expect(all).not.toContain(SECRET);
  expect(all).not.toContain("The details");
});

/* ---------------- the rules that stay ---------------- */

test("a restricted task takes no push lease and keeps no held fields, filed elsewhere or not", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA); await lvl(w, a, j);
  await w.patch(task._id, { workspace: `user:${a.user}` });
  expect(await w.t.mutation(internal.issuePush.begin, { task_id: task._id, fields: ["title"] })).toEqual({ busy: true });
  await w.t.mutation(internal.issuePush.hold, { task_id: task._id, fields: ["title"] });
  const ext = (await row()).external;
  expect({ lease: ext.push_lease, fields: ext.push_fields, queued: ext.push_queued, held: ext.held_fields }).toEqual({ lease: undefined, fields: undefined, queued: undefined, held: undefined });
});

/** A write of the title that lands and is not answered (a 502): Jira holds it and the task does not know. */
async function unanswered(w: World, a: any, task: any, text: string) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => { if (init?.method !== "PUT") return real(i, init); await real(i, init); return new Response("x", { status: 502 }); }) as any;
  await edit(w, a, task._id, "title", text);
  await holding(async () => { await push(w, task._id, ["title"]); });
  globalThis.fetch = real;
}

test("a text we wrote that Jira shows after a level is Jira's value at the lift, and the person's newer words are in the history", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA);
  await unanswered(w, a, task, "Landed edit"); expect(j.f.summary).toBe("Landed edit");
  await lvl(w, a, j);
  await typed(w, task, { title: "Typed under the level" });
  await lift(w, a, j);
  expect({ here: (await row()).title, jira: j.f.summary, kept: await kept(w, "title"), puts: j.puts.length }).toEqual({ here: "Landed edit", jira: "Landed edit", kept: [["title", "Typed under the level"]], puts: 1 });
});

test("a refused write forgets only the digest it added: an earlier unanswered write of the same text is still ours", async () => {
  const { w, a, task, row } = await held(); tick(); jira(JIRA);
  await unanswered(w, a, task, "Same text");
  expect((await row()).external.sent?.title).toHaveLength(1);
  const real = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => { if (init?.method === "PUT") void 0; return init?.method === "PUT" ? new Response("{}", { status: 400 }) : real(i, init); }) as any;
  tick(); await edit(w, a, task._id, "title", "Other"); await edit(w, a, task._id, "title", "Same text");
  await holding(async () => { await push(w, task._id, ["title"]); });
  globalThis.fetch = real;
  expect((await row()).external.sent?.title).toHaveLength(1);
});

test("a title of ours that Jira shows back while a push holds the lease is not recorded as Jira's: a level after it keeps the person's words", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(JIRA);
  await unanswered(w, a, task, "Our words");
  await edit(w, a, task._id, "title", "Newer words");
  const lease = await w.t.mutation(internal.issuePush.begin, { task_id: task._id, fields: ["title"] }) as any;
  tick(); j.f.updated = jt(Date.now()); await deliver(w, a); await settle();
  await w.t.mutation(internal.issuePush.end, { task_id: task._id, lease: lease.lease });
  await edit(w, a, task._id, "title", "Our words");
  await lvl(w, a, j);
  expect((await row()).title).toBe("Our words");
});

test("a level that follows a lift keeps the time of the newest read that found none through the deletion of the issue", async () => {
  const { w, a, row } = await held(); tick(); const j = jira(JIRA);
  await lvl(w, a, j); await lift(w, a, j);
  const before = (await row()).external;
  expect(before.clear_at).toBeDefined();
  tick(60_000);
  Object.assign(j.f, { security: LEVEL, project: { id: "20000", key: "X", name: "X" }, updated: jt(Date.now()) });
  await deliver(w, a); await settle();
  const after = (await row()).external;
  expect({ restricted: after.restricted, gone: after.gone, clear: after.clear_at }).toEqual({ restricted: true, gone: true, clear: before.clear_at });
});
