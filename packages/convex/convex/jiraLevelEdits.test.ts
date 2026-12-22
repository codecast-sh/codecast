// A person's own edit, comment or label removal around a security level (issue-sync.md S5, S14): none of them is lost whichever order the
// level, the lift and the task's move to another workspace come in. "away" is the task filed in another workspace, "level" a security
// level on the issue, "lift" the level going.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { SECRET, deliver, edit, held, jira, open, push, secret, tick } from "./jiraLift.testkit";
import { patchTask } from "./lib/taskWrite";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); setSystemTime(NOW); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const JIRA = { summary: SECRET, description: adf("The details"), labels: ["hr"] };

/** What goes out to Jira that is not a read. A comment is answered. */
function sends() {
  const inner = globalThis.fetch;
  const out: { method: string; url: string }[] = [];
  globalThis.fetch = ((input: any, init: any) => {
    const method = init?.method ?? "GET";
    if (method === "GET") return inner(input, init);
    out.push({ method, url: String(input) });
    if (method === "POST" && String(input).endsWith("/comment")) return Promise.resolve(new Response(JSON.stringify({ id: "77" }), { status: 201 }));
    return inner(input, init);
  }) as typeof fetch;
  return out;
}
const comments = (out: ReturnType<typeof sends>) => out.filter((c) => c.url.endsWith("/comment"));
const addComment = (w: any, task: any, text: string) => w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text, comment_type: "note", created_at: Date.now() }));

/** The action with a hook that runs between its look at the task and its next write: the lift lands there. */
async function racing(w: any, handler: any, args: any, hook: () => Promise<void>) {
  let done = false;
  const ctx = {
    runQuery: (r: any, a: any) => w.t.query(r, a),
    runAction: (r: any, a: any) => w.t.action(r, a),
    runMutation: async (r: any, a: any) => { if (!done) { done = true; await hook(); } return await w.t.mutation(r, a); },
  };
  return await handler._handler(ctx, args);
}

/** An edit as the task mutations make it: the write and the push it schedules, in one transaction. */
const typed = (w: any, task: any, updates: Record<string, unknown>) => w.t.run(async (ctx: any) => { await patchTask(ctx, await ctx.db.get(task._id), updates); });

/** The jobs held by `holding` that are still pending, run by hand. */
const runPending = async (w: any, name: string) => {
  const jobs = (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((x: any) => x.name.includes(name) && x.state.kind === "pending");
  for (const job of jobs) await w.t.action((internal as any)[name.split(":")[0]][name.split(":")[1]], job.args[0]);
};

const away = (w: any, a: any, task: any) => w.patch(task._id, { workspace: `user:${a.user}` });
const back = async (w: any, a: any, task: any) => {
  await w.patch(task._id, { workspace: `team:${a.team}` });
  await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] });
  await settle();
};

/* ---------------- a write that landed without an answer, then a level ---------------- */

test("a write that landed and was not answered, a level, a newer edit and the lift: the newer edit is the one Jira ends with", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira(JIRA);
  const real = globalThis.fetch;
  let bad = true;
  globalThis.fetch = (async (i: any, init: any) => { const r = await real(i, init); if (init?.method === "PUT" && bad) { bad = false; return new Response("x", { status: 502 }); } return r; }) as any;
  await edit(w, a, task._id, "title", "First edit");
  await holding(async () => { await push(w, task._id, ["title"]); });
  expect(j.f.summary).toBe("First edit");
  tick();
  await w.apply(a.source, secret({ summary: "First edit" }));
  // The memory of the write stays as digests, and holds no text of a field that went.
  expect((await row()).external.sent?.title).toHaveLength(1);
  await edit(w, a, task._id, "title", "Second edit");
  await push(w, task._id, ["title"]);
  expect((await row()).external.held_fields).toContain("title");
  tick();
  j.f.updated = jt(Date.now());
  await deliver(w, a);
  await settle();
  tick(15 * 60_000);
  await deliver(w, a);
  expect({ here: (await row()).title, jira: j.f.summary }).toEqual({ here: "Second edit", jira: "Second edit" });
});

test("the level's read lands between a push's write and its stamp, a newer edit and the lift: the newer edit is the one Jira ends with", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira(JIRA);
  const real = globalThis.fetch;
  let once = true;
  await edit(w, a, task._id, "title", "First edit");
  globalThis.fetch = (async (i: any, init: any) => {
    const r = await real(i, init);
    if (init?.method === "PUT" && once) { once = false; tick(); await w.applyBare(a.source, secret({ summary: "First edit" })); }
    return r;
  }) as any;
  await push(w, task._id, ["title"]);
  expect((await row()).external.restricted).toBe(true);
  await edit(w, a, task._id, "title", "Second edit");
  await push(w, task._id, ["title"]);
  tick();
  j.f.updated = jt(Date.now());
  await deliver(w, a);
  await settle();
  tick(15 * 60_000);
  await deliver(w, a);
  expect({ here: (await row()).title, jira: j.f.summary }).toEqual({ here: "Second edit", jira: "Second edit" });
});

test("the memory of an unanswered write of a field that went with a level holds no digest of it", async () => {
  const { w, a, task, row } = await held();
  tick();
  jira(JIRA);
  const real = globalThis.fetch;
  let bad = true;
  globalThis.fetch = (async (i: any, init: any) => { const r = await real(i, init); if (init?.method === "PUT" && bad) { bad = false; return new Response("x", { status: 502 }); } return r; }) as any;
  // A title that is Jira's own text goes with the level, and so does what is remembered of writing it.
  await edit(w, a, task._id, "title", SECRET);
  await holding(async () => { await push(w, task._id, ["title"]); });
  tick();
  await w.apply(a.source, secret());
  expect((await row()).title).not.toBe(SECRET);
  expect((await row()).external.sent?.title).toBeUndefined();
});

/* ---------------- the lift lands before the push recorded its hold ---------------- */

test("an edit made under a level whose push looked before the lift and held after it is sent", async () => {
  const mod = await import("./issueSync");
  const { w, a, task, row } = await held();
  tick();
  const j = jira(JIRA);
  await w.apply(a.source, secret());
  await typed(w, task, { description: "Typed while restricted" });
  tick();
  await racing(w, mod.pushTask, { task_id: task._id, fields: ["description"] }, async () => { j.f.updated = jt(Date.now()); await w.apply(a.source, open()); });
  await settle();
  expect(j.puts).toHaveLength(1);
  expect(JSON.stringify(j.f.description)).toContain("Typed while restricted");
  expect((await row()).external.held_fields).toBeUndefined();
});

test("a status moved under a level whose push looked before the lift is sent after it", async () => {
  const mod = await import("./issueSync");
  const { w, a, task, row } = await held();
  tick();
  const j = jira({ ...JIRA, status: { id: "1", name: "To Do", statusCategory: { key: "new" } } });
  await w.apply(a.source, secret());
  await typed(w, task, { status: "in_progress" });
  tick();
  await racing(w, mod.pushTask, { task_id: task._id, fields: ["status"] }, async () => { j.f.updated = jt(Date.now()); await w.apply(a.source, open()); });
  await settle();
  tick();
  j.f.updated = jt(Date.now());
  await deliver(w, a);
  expect({ here: (await row()).status, held: (await row()).external.held_fields, jira: (j.f.status as any).name }).toEqual({ here: "in_progress", held: undefined, jira: "In Progress" });
});

test("a push that finds the level and meets the lift before it holds is sent again by the hold", async () => {
  const mod = await import("./issueSync");
  const { w, a, task } = await held();
  tick();
  const j = jira(JIRA);
  // The edit was made before the level, so no list of the task names it: only the push that carries it.
  await w.patch(task._id, { description: "Typed" });
  await w.apply(a.source, secret());
  tick();
  await racing(w, mod.pushTask, { task_id: task._id, fields: ["description"] }, async () => { j.f.updated = jt(Date.now()); await w.apply(a.source, open()); });
  await settle();
  expect(JSON.stringify(j.f.description)).toContain("Typed");
});

test("a comment asked for under a level whose push looked before the lift is sent after it", async () => {
  const mod = await import("./issueSync");
  const { w, a, task } = await held();
  tick();
  jira(JIRA);
  const out = sends();
  await w.apply(a.source, secret());
  const c = await addComment(w, task, "Mine");
  tick();
  await racing(w, mod.pushComment, { comment_id: c }, async () => { await w.apply(a.source, open()); });
  await settle();
  expect(comments(out)).toHaveLength(1);
});

test("an edit written under a level whose push has not run when the lift lands is kept and sent", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira(JIRA);
  await w.apply(a.source, secret());
  tick();
  await holding(async () => {
    await w.t.run(async (ctx: any) => { await patchTask(ctx, await ctx.db.get(task._id), { title: "Typed" }); });
    await w.apply(a.source, open());
  });
  expect((await row()).title).toBe("Typed");
  await runPending(w, "issueSync:pushTask");
  await settle();
  expect(j.puts).toHaveLength(1);
  expect(j.f.summary).toBe("Typed");
});

test("an edit written under a level is on the task's list in the transaction that wrote it", async () => {
  const { w, a, task, row } = await held();
  tick();
  jira(JIRA);
  await w.apply(a.source, secret());
  await holding(async () => { await w.t.run(async (ctx: any) => { await patchTask(ctx, await ctx.db.get(task._id), { description: "Typed" }); }); });
  expect((await row()).external.held_fields).toEqual(["description"]);
});

/* ---------------- comments and the second reason to hold ---------------- */

test("a comment written while the task is filed elsewhere and restricted is never sent, whichever comes first, the move back or the lift", async () => {
  const { w, a, task } = await held();
  tick();
  jira(JIRA);
  const out = sends();
  await w.apply(a.source, secret());
  await away(w, a, task);
  const c = await addComment(w, task, "Private note, written in my own workspace");
  await w.t.action(internal.issueSync.pushComment, { comment_id: c });
  await back(w, a, task);
  tick();
  await w.apply(a.source, open());
  await settle();
  expect(comments(out)).toHaveLength(0);
});

test("a comment asked for in the team's workspace under a level, lifted while the task is elsewhere, is sent when the task is back", async () => {
  const { w, a, task, row } = await held();
  tick();
  jira(JIRA);
  const out = sends();
  await w.apply(a.source, secret());
  const c = await addComment(w, task, "Mine");
  await w.t.action(internal.issueSync.pushComment, { comment_id: c });
  await away(w, a, task);
  tick();
  await w.apply(a.source, open());
  await settle();
  expect(out).toHaveLength(0);
  expect((await row()).external.comments_waiting).toEqual([c]);
  await back(w, a, task);
  expect(comments(out)).toHaveLength(1);
  expect((await row()).external.comments_waiting).toBeUndefined();
});

test("a comment asked for while the task is elsewhere and restricted is not marked", async () => {
  const { w, a, task, row } = await held();
  tick();
  jira(JIRA);
  await w.apply(a.source, secret());
  await away(w, a, task);
  const c = await addComment(w, task, "Mine");
  await w.t.action(internal.issueSync.pushComment, { comment_id: c });
  expect((await row()).external.comments_waiting).toBeUndefined();
});

/* ---------------- a label taken off here ---------------- */

test("a Jira label removed here while the task is elsewhere, then a level and a lift: the removal is not lost", async () => {
  const { w, a, task, row } = await held({ labels: ["hr", "pay"] });
  tick();
  const j = jira({ ...JIRA, labels: ["hr", "pay"] });
  await away(w, a, task);
  await edit(w, a, task._id, "labels", ["hr"]);
  await push(w, task._id, ["labels"]);
  expect((await row()).external.held_fields).toEqual(["labels"]);
  await w.apply(a.source, secret({ labels: ["hr", "pay"] }));
  await back(w, a, task);
  tick();
  j.f.updated = jt(Date.now());
  await deliver(w, a);
  await settle();
  // The lifting read left the held labels alone and the push took "pay" off in Jira: the next read brings Jira's own labels home.
  expect(j.f.labels).toEqual(["hr"]);
  tick();
  j.f.updated = jt(Date.now());
  await deliver(w, a);
  await settle();
  expect({ here: (await row()).labels, jira: j.f.labels }).toEqual({ here: ["hr"], jira: ["hr"] });
});
