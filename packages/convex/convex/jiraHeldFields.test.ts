// A Jira task follows the task's workspace like every linked task (issue-sync.md S5): while it is filed elsewhere its edits wait in
// `external.held_fields`, nothing reads them out earlier and nothing drops them, and one that is back sends each field once with
// its newest value. Every send to Jira asks `taskMaySync` where it reads the task's content, and a task that is restricted keeps
// its edits in the same list until the level is lifted.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf, alive, fakeJira } from "./lib/issueProviders/jira.testkit";
import { KEY, jt } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";
import { SECRET, deliver, edit, held, jira, open, push, secret, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const JIRA = { summary: SECRET, description: adf("The details"), labels: ["hr"] };

/** What goes out to Jira that is not a read: a write, a transition, a comment, a new issue. */
function sends() {
  const inner = globalThis.fetch;
  const out: { method: string; url: string; body: any }[] = [];
  globalThis.fetch = ((input: any, init: any) => {
    const method = init?.method ?? "GET";
    if (method === "GET") return inner(input, init);
    out.push({ method, url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === "POST" && String(input).endsWith("/comment")) return Promise.resolve(new Response(JSON.stringify({ id: "77" }), { status: 201 }));
    return inner(input, init);
  }) as typeof fetch;
  return out;
}
const written = (out: ReturnType<typeof sends>) => out.filter((c) => c.method === "PUT");

async function home() {
  const h = await held();
  const j = jira(JIRA);
  const out = sends();
  const filed = (workspace: string) => h.w.patch(h.task._id, { workspace });
  const away = () => filed(`user:${h.a.user}`);
  const back = async () => {
    await filed(`team:${h.a.team}`);
    await h.w.t.mutation(internal.issuePush.resume, { task_ids: [h.task._id] });
    await settle();
  };
  return { ...h, j, out, away, back, filed };
}

test("a Jira task filed elsewhere holds its edits, keeps them through reads, and sends each field once, newest value, when it is back", async () => {
  const { w, a, task, row, j, out, away, back } = await home();
  await away();
  await edit(w, a, task._id, "title", "First edit");
  expect(await push(w, task._id, ["title"])).toEqual({ skipped: "held" });
  await edit(w, a, task._id, "title", "Newest edit");
  expect(await push(w, task._id, ["title"])).toEqual({ skipped: "held" });
  await edit(w, a, task._id, "priority", "high");
  await push(w, task._id, ["priority"]);
  expect(out).toEqual([]);
  expect((await row()).external.held_fields).toEqual(["title", "priority"]);

  // Jira goes on: what was not edited here follows it, and the held title stays ours.
  tick();
  await w.apply(a.source, open({ description: adf("Their new words") }));
  expect(await row()).toMatchObject({ title: "Newest edit", description: "Their new words", external: { held_fields: ["title", "priority"] } });
  expect(out).toEqual([]);

  await back();
  expect(written(out)).toHaveLength(1);
  expect(j.f.summary).toBe("Newest edit");
  expect((await row()).external.held_fields).toBeUndefined();
  // Once sent it is the same as any other field: Jira's next word on it is taken.
  tick(5000);
  await w.apply(a.source, open({ summary: "Theirs again", description: adf("Their new words") }));
  expect((await row()).title).toBe("Theirs again");
});

test("nothing reads a held edit out before the task is back: a retry, a resume, a webhook read, a read of the pull and the next edit away", async () => {
  const { w, a, task, row, out, away } = await home();
  await away();
  await edit(w, a, task._id, "title", "Held title");
  await push(w, task._id, ["title"]);
  const still = async () => {
    expect(written(out)).toEqual([]);
    expect((await row()).external.held_fields).toEqual(["title"]);
    expect((await row()).title).toBe("Held title");
  };
  // a retry of the failed push, carrying the time it gave up
  expect(await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"], attempt: 1, since: Date.now() - 1000 })).toMatchObject({ skipped: "held" });
  await still();
  // a resume while the task is still elsewhere
  await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] });
  await settle();
  await still();
  // a webhook read of the issue, and a read of the pull
  tick();
  await deliver(w, a);
  await settle();
  await still();
  tick();
  await w.apply(a.source, open({ summary: "Theirs", description: adf("The details") }));
  await still();
  // a later edit of another field carries the held one only when it can be sent
  await edit(w, a, task._id, "description", "Typed away");
  await push(w, task._id, ["description"]);
  expect(written(out)).toEqual([]);
  expect((await row()).external.held_fields).toEqual(["title", "description"]);
});

test("a title Jira changed while ours waited is not written over when the task is back: the read gives Jira the win", async () => {
  const { w, a, task, row, j, out, away, back } = await home();
  await away();
  await edit(w, a, task._id, "title", "Ours");
  await push(w, task._id, ["title"]);
  tick();
  j.f.summary = "Theirs";
  j.f.updated = jt(Date.now());
  await w.apply(a.source, open({ summary: "Theirs" }));
  expect((await row()).title).toBe("Ours");
  await back();
  expect(written(out)).toEqual([]);
  expect(j.f.summary).toBe("Theirs");
  expect((await row()).external.held_fields).toBeUndefined();
  tick();
  await w.apply(a.source, open({ summary: "Theirs" }));
  expect((await row()).title).toBe("Theirs");
});

test("a held field that a refused send could not write stays held, and a send that was in flight when the task left again keeps it", async () => {
  const { w, a, task, row, j, out, away, back } = await home();
  await away();
  await edit(w, a, task._id, "title", "Held title");
  await push(w, task._id, ["title"]);
  j.fail = true;
  await back();
  expect((await row()).external.held_fields).toEqual(["title"]);
  expect((await row()).external.last_error).toBeTruthy();
  expect(j.f.summary).toBe(SECRET);
  // the next edit carries it
  j.fail = false;
  tick(5000);
  await edit(w, a, task._id, "description", "Typed");
  await push(w, task._id, ["description"]);
  await settle();
  expect(j.f.summary).toBe("Held title");
  expect((await row()).external.held_fields).toBeUndefined();
  expect(written(out).length).toBeGreaterThan(1);
});

test("a hold asked for as the task comes back is a push instead, and a held field Jira has no place for is let go", async () => {
  const { w, a, task, row, j } = await home();
  await edit(w, a, task._id, "title", "Direct");
  await w.t.mutation(internal.issuePush.hold, { task_id: task._id, fields: ["title"] });
  await settle();
  expect(j.f.summary).toBe("Direct");
  expect((await row()).external.held_fields).toBeUndefined();
});

test("a restricted task keeps its edits in the one list, sends none until the level is lifted, and then sends each once with its newest value", async () => {
  const { w, a, task, row, j, out } = await home();
  tick();
  await w.apply(a.source, secret());
  await edit(w, a, task._id, "title", "Typed one");
  await push(w, task._id, ["title"]);
  await edit(w, a, task._id, "title", "Typed two");
  await push(w, task._id, ["title"]);
  await edit(w, a, task._id, "description", "Typed words");
  await push(w, task._id, ["description"]);
  expect((await row()).external.held_fields).toEqual(["title", "description"]);
  expect(out).toEqual([]);
  tick();
  await w.apply(a.source, open());
  await settle();
  expect(written(out)).toHaveLength(1);
  expect(j.f.summary).toBe("Typed two");
  expect(JSON.stringify(j.f.description)).toContain("Typed words");
  expect((await row()).external.held_fields).toBeUndefined();
});

test("a restricted task that is also filed elsewhere sends nothing at the lift, and sends its held edits when it is back", async () => {
  const { w, a, task, row, j, out, away, back } = await home();
  tick();
  await w.apply(a.source, secret());
  await edit(w, a, task._id, "title", "Typed while restricted");
  await push(w, task._id, ["title"]);
  await away();
  // the move is a resume too: a restricted task is not sent before its level is lifted
  await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] });
  await settle();
  expect(out).toEqual([]);
  tick();
  await w.apply(a.source, open());
  await settle();
  expect(out).toEqual([]);
  expect((await row()).external.held_fields).toEqual(["title"]);
  await back();
  expect(written(out)).toHaveLength(1);
  expect(j.f.summary).toBe("Typed while restricted");
  expect((await row()).external.held_fields).toBeUndefined();
});

test("a title or description Jira said while the task held its own is still Jira's text when a person types it back, and goes with a level", async () => {
  const { w, a, task, row, away } = await home();
  await away();
  await edit(w, a, task._id, "title", "Mine");
  await push(w, task._id, ["title"]);
  tick();
  await w.apply(a.source, open({ summary: "Jira said this", description: adf("The details") }));
  expect((await row()).title).toBe("Mine");
  await edit(w, a, task._id, "title", "Jira said this");
  tick();
  await w.apply(a.source, secret({ summary: "Jira said this" }));
  expect((await row()).title).toBe("ENG-7 (restricted in Jira)");
});

test("a title that Jira holds only because we wrote it is the person's: a level later leaves it", async () => {
  const { w, a, task, row, away } = await home();
  await away();
  await edit(w, a, task._id, "title", "Mine");
  await push(w, task._id, ["title"]);
  tick();
  await w.apply(a.source, open({ summary: "Mine" }));
  expect((await row()).title).toBe("Mine");
  tick();
  await w.apply(a.source, secret({ summary: "Mine" }));
  expect((await row()).title).toBe("Mine");
});

/* ---------------- every send goes through taskMaySync ---------------- */

test("a push of fields is not sent from a task filed elsewhere, and is sent from one filed in the source's workspace", async () => {
  const { w, a, task, j, out, away, filed } = await home();
  await edit(w, a, task._id, "title", "Here");
  await push(w, task._id, ["title"]);
  await settle();
  expect(j.f.summary).toBe("Here");
  await away();
  await edit(w, a, task._id, "title", "Elsewhere");
  const before = out.length;
  await push(w, task._id, ["title"]);
  expect(out.length).toBe(before);
  expect(j.f.summary).toBe("Here");
  await filed(`team:${a.team}`);
});

test("a comment is not sent from a task filed elsewhere, and is not queued for later", async () => {
  const { w, a, task, row, out, away, filed } = await home();
  const at = Date.now();
  const comment = (text: string) => w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text, comment_type: "note", created_at: at }));
  const here = await comment("Here");
  expect(await w.t.action(internal.issueSync.pushComment, { comment_id: here })).not.toEqual({ skipped: "no_external" });
  expect(out.filter((c) => c.url.endsWith("/comment"))).toHaveLength(1);
  await away();
  const there = await comment("Away");
  expect(await w.t.action(internal.issueSync.pushComment, { comment_id: there })).toEqual({ skipped: "no_external" });
  expect(out.filter((c) => c.url.endsWith("/comment"))).toHaveLength(1);
  expect((await row()).external.comments_waiting).toBeUndefined();
  await filed(`team:${a.team}`);
  await settle();
  expect(out.filter((c) => c.url.endsWith("/comment"))).toHaveLength(1);
});

test("a new issue is created only from a task filed in the source's workspace", async () => {
  const { w, a } = await home();
  const create = (id: any) => w.t.action(internal.issueSync.pushNewTask, { task_id: id });
  const made = fakeJira(alive((c) => c.path === "/rest/api/3/project/10000" ? { body: { id: "10000", key: "ENG", issueTypes: [{ id: "1", name: "Task", hierarchyLevel: 0 }] } } : c.method === "POST" && c.path === "/rest/api/3/issue" ? { status: 201, body: { id: "10002", key: "ENG-8" } } : undefined));
  globalThis.fetch = made.fetch;
  const posted = () => made.calls.filter((c) => c.method === "POST" && c.path === "/rest/api/3/issue");
  const elsewhere = await w.local(a, { title: "Made elsewhere", workspace: `user:${a.user}`, short_id: "ct-5" });
  await create(elsewhere);
  expect(posted()).toHaveLength(0);
  expect((await w.task(elsewhere)).external).toBeUndefined();
  const here = await w.local(a, { title: "Made here", short_id: "ct-6" });
  await create(here);
  expect(posted()).toHaveLength(1);
});

test("what a lift sends goes through the same check: a restricted task filed elsewhere sends neither fields nor comments at the lift", async () => {
  const { w, a, task, row, out, away } = await home();
  tick();
  await w.apply(a.source, secret());
  const comment = await w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: "Mine", comment_type: "note", created_at: Date.now() }));
  await w.t.action(internal.issueSync.pushComment, { comment_id: comment });
  expect((await row()).external.comments_waiting).toEqual([comment]);
  await edit(w, a, task._id, "title", "Typed while restricted");
  await push(w, task._id, ["title"]);
  await away();
  tick();
  await w.apply(a.source, open());
  await settle();
  expect(out).toEqual([]);
  expect((await row()).external.held_fields).toEqual(["title"]);
});

test("every way out to a provider reads the task through a context that asks taskMaySync, and a new one is noticed", () => {
  const src = readFileSync(join(import.meta.dir, "issueSync.ts"), "utf8");
  const body = (name: string) => src.slice(src.indexOf(`export const ${name} = `)).split(/\nexport const /)[0];
  for (const context of ["taskPushContext", "commentPushContext", "newTaskPushContext"]) expect(body(context)).toContain("taskMaySync(ctx, task, source)");
  // The three adapter calls that write to a provider, each once, and each in the action that reads its own context first.
  const calls = [...src.matchAll(/adapterFor\([^)]*\)\.(pushTask|pushComment|createIssue)\(/g)].map((m) => m[1]).sort();
  expect(calls).toEqual(["createIssue", "pushComment", "pushTask"]);
  expect(body("pushComment")).toContain("internal.issueSync.commentPushContext");
  expect(body("pushNewTask")).toContain("internal.issueSync.newTaskPushContext");
  expect(src.slice(src.indexOf("async function pushNow"))).toContain("info.held");
});
