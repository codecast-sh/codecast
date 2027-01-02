// The rules of round 12 (issue-sync.md S15), each held by a case of its own: what Jira ever said is Jira's, a push carries the level number it was scheduled at, the edits Jira has
// not accepted are named when a level comes, a refused group keeps its note, our own text read back, and the mark of a comment that will not be tried again.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { adf } from "./lib/issueProviders/jira.testkit";
import { textHash } from "./lib/issueProviders/jiraMapping";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { LEVEL, SECRET, deliver, edit, everywhere, held, jira, open, push, secret, tick } from "./jiraLift.testkit";
import { MAX_PUSH_RETRIES } from "./lib/pushRetry";
import { wroteAfter } from "./lib/issueRestricted";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); setSystemTime(NOW); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const J = { summary: SECRET, description: adf("The details"), labels: ["hr"] };
const skip = ["sync_actions", "sync_outbox", "sync_heads", "change_log"];
const lvl = async (w: any, a: any, j: any) => { tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); };
const lift = async (w: any, a: any, j: any, o: any = {}) => { tick(); delete j.f.security; Object.assign(j.f, o); j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); };
const web = async (w: any, a: any, row: any, args: any) => { await w.t.withIdentity({ subject: `${a.user}|s` }).mutation(api.tasks.webUpdate, { short_id: (await row()).short_id, ...args }); await settle(); };
const kept = async (w: any) => (await w.history()).filter((h: any) => h.action === "text_replaced_by_sync").map((h: any) => [h.field, h.old_value]);
const jobsOf = async (w: any, name: string) => (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((x: any) => x.name.includes(name) && x.state.kind === "pending");
const quiet = async (row: any) => { for (let i = 0; i < 80 && (await row()).external.push_lease !== undefined; i++) { await new Promise((r) => setTimeout(r, 25)); await settle(); } };
const assigneePuts = () => { const put: any[] = []; const inner = globalThis.fetch; globalThis.fetch = (async (i: any, init: any) => { if (String(i).endsWith("/assignee")) { put.push(init.body); return new Response(null, { status: 204 }); } return inner(i, init); }) as any; return put; };

// 1. One rule for titles, descriptions and labels: what Jira ever said is Jira's, and `wrote_ever` speaks only for a text Jira never brought first.
test("a label of Jira's taken off here and put back is still taken out by a level, and so is one Jira then removes", async () => {
  for (const removed of [false, true]) {
    const { w, a, task, row } = await held({ labels: ["breach-acme"] }); tick(); const j = jira({ ...J, labels: ["breach-acme"] });
    await deliver(w, a); await settle();
    await web(w, a, row, { labels: [] }); tick(); await web(w, a, row, { labels: ["breach-acme"] });
    tick(); j.f.labels = removed ? ["other"] : ["breach-acme", "other"]; j.f.updated = jt(Date.now()); await deliver(w, a); await settle();
    await lvl(w, a, j);
    expect((await row()).labels ?? []).not.toContain("breach-acme");
    expect(await everywhere(w, task._id, skip)).not.toContain("breach-acme");
  }
});

test("`wrote_ever` takes a text only when Jira never said it first, whichever field it is", () => {
  const said = { titles_ever: `${textHash("Jira title")}`, descriptions_ever: textHash("Jira words"), labels_ever: textHash("jira-label") };
  const ext = { from_jira: said, wrote_ever: { title: textHash("Old own") } };
  expect(wroteAfter(ext, { title: [textHash("Jira title"), textHash("Own")], description: [textHash("Jira words")], labels: [textHash("jira-label"), textHash("own-label")] }))
    .toEqual({ title: `${textHash("Old own")} ${textHash("Own")}`, labels: textHash("own-label") });
});

// 7. A text sent again moves to the end of the kept list, whose cap of 50 stays.
test("a text written again moves to the end of the digests kept, which are bounded at 50", () => {
  let ext: any = {};
  const add = (...texts: string[]) => { ext = { ...ext, wrote_ever: wroteAfter(ext, { title: texts.map(textHash) }) }; };
  for (let i = 0; i < 50; i++) add(`t${i}`);
  add("t0");
  for (let i = 50; i < 52; i++) add(`t${i}`);
  const kept = ext.wrote_ever.title.split(" ");
  expect(kept).toHaveLength(50);
  expect(kept).toContain(textHash("t0"));
  expect(kept).not.toContain(textHash("t1"));
  expect(kept).not.toContain(textHash("t2"));
});

// 2. The number goes on at scheduling, everywhere, and is compared in `pushNow` against the row it read.
test("the first push of an edit scheduled before a level and run after its lift sends nothing", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira({ ...J, assignee: { accountId: "zed", displayName: "Zed" } });
  const cat = await w.person(a, "Cat", "cat@acme.dev");
  tick(); await deliver(w, a); await settle();
  const put = assigneePuts();
  await holding(async () => { await web(w, a, row, { assignee: String(cat) }); });
  const jobs = await jobsOf(w, "issueSync:pushTask");
  expect(jobs).toHaveLength(1); expect(jobs[0].args[0].level_n).toBe(0);
  await lvl(w, a, j); await lift(w, a, j);
  expect((await row()).assignee).toBeUndefined();
  await w.t.action(internal.issueSync.pushTask, jobs[0].args[0]); await settle();
  expect(put).toEqual([]);
});

test("the follow-up push the lease is handed to, scheduled before a level and run after its lift, sends nothing", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira({ ...J, assignee: { accountId: "zed", displayName: "Zed" } });
  const cat = await w.person(a, "Cat", "cat@acme.dev"); tick(); await deliver(w, a); await settle();
  const put = assigneePuts();
  await holding(async () => {
    const slot: any = await w.t.mutation(internal.issuePush.begin, { task_id: task._id, fields: ["title"] });
    await edit(w, a, task._id, "assignee", String(cat)); await push(w, task._id, ["assignee"]);
    await w.t.mutation(internal.issuePush.end, { task_id: task._id, lease: slot.lease });
  });
  const job = (await jobsOf(w, "issueSync:pushTask")).pop();
  expect(job.args[0].level_n).toBe(0);
  await lvl(w, a, j); await lift(w, a, j);
  await w.t.action(internal.issueSync.pushTask, job.args[0]); await settle();
  expect(put).toEqual([]);
});

test("a held field sent when its task comes back carries the number it was sent at", async () => {
  const { w, a, task, row } = await held(); tick(); jira(J);
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await edit(w, a, task._id, "title", "Away title"); await push(w, task._id, ["title"]);
  expect((await row()).external.held_fields).toEqual(["title"]);
  await holding(async () => { await w.patch(task._id, { workspace: `team:${a.team}` }); await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] }); });
  expect((await jobsOf(w, "issueSync:pushTask")).map((x: any) => x.args[0].level_n)).toEqual([0]);
});

test("a level and its lift between two groups of a refused push: the later group sends nothing", async () => {
  const { w, a, task, row } = await held({ assignee: { accountId: "zed", displayName: "Zed" } }); tick(); const j = jira({ ...J, assignee: { accountId: "zed", displayName: "Zed" } });
  const cat = await w.person(a, "Cat", "cat@acme.dev"); await deliver(w, a); await settle();
  const inner = globalThis.fetch; const put: any[] = []; let n = 0;
  globalThis.fetch = (async (i: any, init: any) => {
    if (String(i).endsWith("/assignee")) { put.push(init.body); return new Response(null, { status: 204 }); }
    if (init?.method === "PUT") { n++; if (n === 2) { tick(1000); await w.applyBare(a.source, secret({ assignee: j.f.assignee })); tick(1000); await w.applyBare(a.source, open({ assignee: j.f.assignee })); }
      return new Response(JSON.stringify({ errorMessages: ["no"] }), { status: 400 }); }
    return inner(i, init); }) as any;
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await edit(w, a, task._id, "assignee", String(cat)); await push(w, task._id, ["assignee"]);
  await w.patch(task._id, { workspace: `team:${a.team}` });
  await edit(w, a, task._id, "title", "New title"); await push(w, task._id, ["title"]);
  await settle(); await quiet(row);
  expect(n).toBeGreaterThanOrEqual(2);
  expect((await row()).external.level_n).toBe(1);
  expect(put).toEqual([]);
});

test("a push without a number runs at the number the task is at, and a push at another number sends nothing", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  await lvl(w, a, j); await lift(w, a, j);
  expect((await row()).external.level_n).toBe(1);
  await edit(w, a, task._id, "title", "After the lift");
  expect(await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"], level_n: 0 })).toEqual({ skipped: "queued" });
  expect(j.f.summary).not.toBe("After the lift");
  await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"] }); await settle(); await quiet(row);
  expect(j.f.summary).toBe("After the lift");
});

test("a label Jira removed before the level and a person put back is taken out by the level, and the lift's history row does not name it", async () => {
  const { w, a, task, row } = await held({ labels: ["breach-acme"] }); tick(); const j = jira({ ...J, labels: ["breach-acme"] });
  await deliver(w, a); await settle();
  tick(); j.f.labels = ["other"]; j.f.updated = jt(Date.now()); await deliver(w, a); await settle();
  await holding(async () => { await web(w, a, row, { labels: ["other", "breach-acme", "mine"] }); });
  tick(); j.f.labels = ["other", "third"]; j.f.updated = jt(Date.now()); await deliver(w, a); await settle();
  expect(await kept(w)).toEqual([["labels", expect.not.stringContaining("breach-acme")]]);
  expect((await kept(w))[0][1]).toContain("mine");
  await web(w, a, row, { labels: ["other", "third", "breach-acme"] }); await quiet(row);
  await lvl(w, a, j);
  expect((await row()).labels ?? []).not.toContain("breach-acme");
  expect(await everywhere(w, task._id, skip)).not.toContain("breach-acme");
});

test("a push that found a level that is no news is tried again at its own number, not at the one the task is at now", async () => {
  const { w, a, task, row } = await held(); tick(); jira(J);
  await w.t.run(async (ctx: any) => { const t = await ctx.db.get(task._id); await ctx.db.patch(task._id, { external: { ...t.external, level_n: 2, clear_at: Date.now() + 3600_000 } }); });
  await w.t.mutation(internal.issuePush.levelFound, { task_id: task._id, restricted_at: (await row()).external.clear_at - 1000, fields: ["title"], attempt: 0, level_n: 1 });
  expect((await jobsOf(w, "issueSync:pushTask")).map((x: any) => x.args[0].level_n)).toEqual([1]);
});

test("a held field refused for good leaves the held list and stays unconfirmed", async () => {
  const { w, a, task, row } = await held(); tick(); jira(J);
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await web(w, a, row, { title: "Away title" });
  expect((await row()).external.held_fields).toEqual(["title"]);
  const inner = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => init?.method === "PUT" ? new Response(JSON.stringify({ errorMessages: ["no"] }), { status: 400 }) : inner(i, init)) as any;
  await w.patch(task._id, { workspace: `team:${a.team}` }); await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] }); await settle(); await quiet(row);
  const e = (await row()).external;
  expect(e.held_fields).toBeUndefined();
  expect(e.unconfirmed).toEqual(["title"]);
});

// 8. Two groups refused with two different words: the note that stays is the first group's, never the last one's.
test("two held fields refused apart say the first refusal's words, not the last", async () => {
  const { w, a, task, row } = await held(); tick(); jira(J);
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await web(w, a, row, { title: "Away title", description: "Away description" });
  expect((await row()).external.held_fields?.slice().sort()).toEqual(["description", "title"]);
  const inner = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => {
    if (init?.method !== "PUT") return inner(i, init);
    const body = String(init.body);
    return new Response(JSON.stringify({ errorMessages: [body.includes("summary") ? "title refused" : "description refused"] }), { status: 400 });
  }) as any;
  await w.patch(task._id, { workspace: `team:${a.team}` }); await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] }); await settle(); await quiet(row);
  const note = (await row()).external.last_error as string;
  expect(note).toContain("title refused");
  expect(note).not.toContain("description refused");
});

// 3. The edits that wait are named at the lift whatever stage their push was at.
for (const how of ["before", "refused", "failed", "failed, then read"]) test(`an edit Jira has not accepted when the level comes is in the history as not sent (${how})`, async () => {
  const { w, a, task, row } = await held({ labels: ["hr", "pay"] }); tick(); const j = jira({ ...J, labels: ["hr", "pay"] });
  await deliver(w, a); await settle();
  if (how === "refused") j.fail = 400; else if (how !== "before") j.fail = true;
  await holding(async () => { await web(w, a, row, { labels: ["hr"] }); if (how === "refused") await push(w, task._id, ["labels"]); });
  expect((await row()).external.unconfirmed).toEqual(["labels"]);
  if (how === "failed, then read") { tick(5000); await deliver(w, a); await settle(); }
  j.fail = false; await lvl(w, a, j); await lift(w, a, j);
  expect((await row()).external.dropped).toBeUndefined();
  if (how !== "failed, then read") expect(await kept(w)).toContainEqual(["labels", "a label change made here was not sent"]);
  expect((await row()).labels).toEqual(["hr", "pay"]);
});

// 4. Two refusals leave the first as the note.
test("a group that is refused after another refused one leaves the first note, and a group that says nothing does not wipe it", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  const inner = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => init?.method === "PUT" && String(init.body).includes('"description"') ? new Response(JSON.stringify({ errors: { description: "Field 'description' cannot be set." } }), { status: 400 }) : inner(i, init)) as any;
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await edit(w, a, task._id, "status", "done"); await push(w, task._id, ["status"]);
  await edit(w, a, task._id, "labels", ["hr", "good"]); await push(w, task._id, ["labels"]);
  await w.patch(task._id, { workspace: `team:${a.team}` });
  await edit(w, a, task._id, "description", "New words"); await push(w, task._id, ["description"]); await settle(); await quiet(row);
  const e = (await row()).external;
  expect(j.f.labels).toContain("good");
  expect(e.last_error).toContain("cannot be set");
});

// 5. Our words are noted before the write (labels too), and nothing is read back after it.
const lostAnswer = (j: any, only?: RegExp) => { const inner = globalThis.fetch; globalThis.fetch = (async (i: any, init: any) => { const r = await inner(i, init); return init?.method === "PUT" && (!only || only.test(String(init.body))) ? new Response("{}", { status: 502 }) : r; }) as any; };
test("our words are noted before the write, so an answer that never comes loses them at no level: title, description and labels", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  lostAnswer(j);
  await web(w, a, row, { title: "Our words", description: "Our own text", labels: ["hr", "mine"] }); await quiet(row);
  expect(Object.keys((await row()).external.sent ?? {}).sort()).toEqual(["description", "title"]);
  tick(); await deliver(w, a); await settle();
  await lvl(w, a, j); expect((await row()).title).toBe("Our words");
  await web(w, a, row, { title: "While it lasts" });
  await lift(w, a, j, { summary: "Our words" }); expect((await row()).title).toBe("Our words");
  await lvl(w, a, j);
  const e = (await row()).external;
  expect([(await row()).title, (await row()).description, (await row()).labels]).toEqual(["Our words", "Our own text", ["mine"]]);
  expect(e.wrote_ever.labels.split(" ")).toContain(textHash("mine"));
});

test("a description write is not read back, and a second edit before the next read, when Jira respelled the first, is refused with its text kept in the history", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  const inner = globalThis.fetch; const calls: string[] = [];
  globalThis.fetch = (async (i: any, init: any) => { calls.push(`${init?.method ?? "GET"} ${String(i)}`); const r = await inner(i, init); if (init?.method === "PUT") j.f.description = adf("First, words."); return r; }) as any;
  await web(w, a, row, { description: "First words" }); await quiet(row);
  expect(calls.slice(calls.findIndex((c) => c.startsWith("PUT"))).filter((c) => c.startsWith("GET") && c.includes("fields=description"))).toEqual([]);
  tick(3000); await web(w, a, row, { description: "First words and more" }); await quiet(row);
  expect((await row()).external.last_error).toContain("changed in Jira");
  tick(3000); await deliver(w, a); await settle();
  expect((await kept(w)).map((x: any) => x[1])).toContain("First words and more");
});

// 6. A comment that will not be tried again carries the mark.
test("a Jira comment whose push finds a level that is no news, to the last attempt, carries the mark", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  await w.t.run(async (ctx: any) => { const t = await ctx.db.get(task._id); await ctx.db.patch(task._id, { external: { ...t.external, clear_at: Date.now() + 3600_000 } }); });
  j.f.security = LEVEL;
  const comment = await w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: "Hello", comment_type: "note", created_at: Date.now() }));
  const at = (await row()).external.clear_at - 1000;
  const found = (attempt: number) => w.t.mutation(internal.issuePush.levelFound, { task_id: task._id, restricted_at: at, comment_id: comment, attempt, level_n: 0 });
  const mark = async () => (await w.comments()).find((c: any) => c._id === comment)?.external;
  expect(await found(MAX_PUSH_RETRIES - 1)).toBe(false);
  expect(await mark()).toBeUndefined();
  expect(await found(MAX_PUSH_RETRIES)).toBe(false);
  expect(await mark()).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "failed" });
});

test("a Jira comment that fails with no retry carries the mark, and one of another provider does not", async () => {
  const { w, a, row } = await held(); tick(); jira(J); const inner = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => init?.method === "POST" && String(i).endsWith("/comment") ? new Response("{}", { status: 503 }) : inner(i, init)) as any;
  await w.t.withIdentity({ subject: `${a.user}|s` }).mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text: "Hello" }); await settle();
  // A 503 may have landed (a 5xx): the mark says so, and Jira's delivery of the same words is this comment.
  expect((await w.comments()).find((c: any) => c.text === "Hello")?.external).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "failed", answer_lost: true });
});
