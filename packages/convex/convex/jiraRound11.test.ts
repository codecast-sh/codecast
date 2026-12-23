// What a security level (issue-sync.md S14) must not do to a person's own words, and what it must not let through to Jira: our own text is never taken for Jira's, a push,
// a retry, a late stamp or a comment that began before a level takes the task out sends and records nothing, and what waited leaves a trace in the history.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { adf, alive, fakeJira, issue } from "./lib/issueProviders/jira.testkit";
import { textHash } from "./lib/issueProviders/jiraMapping";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { LEVEL, SECRET, deliver, edit, everywhere, held, jira, open, push, secret, tick } from "./jiraLift.testkit";
import { patchTask } from "./lib/taskWrite";
import { keepReplaced } from "./lib/issueRestricted";
const realFetch = globalThis.fetch;
let log: any;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); setSystemTime(NOW); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });
const J = { summary: SECRET, description: adf("The details"), labels: ["hr"] };
const lvl = async (w: any, a: any, j: any) => { tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); };
const lift = async (w: any, a: any, j: any, o: any = {}) => { tick(); delete j.f.security; Object.assign(j.f, o); j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); };
/** The real web mutation (history row, patch and push as the app makes them). */
const web = async (w: any, a: any, row: any, args: any) => { await w.t.withIdentity({ subject: `${a.user}|s` }).mutation(api.tasks.webUpdate, { short_id: (await row()).short_id, ...args }); await settle(); };
const kept = async (w: any) => (await w.history()).filter((h: any) => h.action === "text_replaced_by_sync").map((h: any) => [h.field, h.old_value]);
const skip = ["sync_actions", "sync_outbox", "sync_heads", "change_log"];

for (const field of ["title", "description"] as const) test(`a ${field} we sent, written over under a level and brought back by the lift, is the person's own words when a second level comes`, async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  await web(w, a, row, { [field]: "Person first words" });
  await settle(); expect(JSON.stringify(j.f)).toContain("Person first words");
  tick(); await deliver(w, a); await settle();
  await lvl(w, a, j); expect((await row())[field]).toBe("Person first words");
  await web(w, a, row, { [field]: "Person second words" });
  await lift(w, a, j); expect((await row())[field]).toBe("Person first words");
  await lvl(w, a, j);
  const second = await everywhere(w, task._id, skip);
  await lift(w, a, j, { summary: "Jira new", description: adf("Jira new") });
  const end = await everywhere(w, task._id, skip);
  expect(end.includes("Person first words")).toBe(true);
});

test("a description that Jira gives back reformatted is the person's own words too when a second level comes", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  const inner = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => { const r = await inner(i, init); if (init?.method === "PUT") j.f.description = adf("Person first words, as Jira spells them"); return r; }) as any;
  await web(w, a, row, { description: "Person first words" }); await settle();
  tick(); await deliver(w, a); await settle();
  expect((await row()).description).toBe("Person first words, as Jira spells them");
  await lvl(w, a, j); await web(w, a, row, { description: "Person second words" });
  await lift(w, a, j); expect((await row()).description).toBe("Person first words, as Jira spells them");
  await lvl(w, a, j);
  await lift(w, a, j, { summary: "Jira new", description: adf("Jira new") });
  expect(await everywhere(w, task._id, skip)).toContain("Person first words, as Jira spells them");
});

test("a task made here and pushed as a new issue keeps what it made as its own words", async () => {
  const w = await world(); const a = await w.mk("alpha");
  const made = { description: null, labels: [], status: { id: "5", name: "Backlog", statusCategory: { key: "new" } } };
  globalThis.fetch = fakeJira(alive((c) => c.path === "/rest/api/3/project/10000" ? { body: { id: "10000", key: "ENG", issueTypes: [{ id: "1", name: "Task", hierarchyLevel: 0 }] } }
    : c.method === "POST" && c.path === "/rest/api/3/issue" ? { status: 201, body: { id: "10001", key: "ENG-7" } }
    : c.path === "/rest/api/3/issue/10001" ? { body: issue({}, { ...made, summary: "Made here", updated: jt(Date.now()) }) } : undefined)).fetch;
  const id = await w.local(a);
  await w.t.run(async (ctx: any) => await ctx.db.patch(id, { title: "Made here" }));
  await w.t.action(internal.issueSync.pushNewTask, { task_id: id });
  expect((await w.task(id)).external.wrote_ever).toEqual({ title: textHash("Made here") });
});

test("a label we sent, taken off under a level and brought back by the lift, is the person's own label when a second level comes", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  await web(w, a, row, { labels: ["hr", "own-label"] }); await settle(); expect(j.f.labels).toContain("own-label");
  tick(); await deliver(w, a); await settle();
  await lvl(w, a, j); expect((await row()).labels).toEqual(["own-label"]);
  await web(w, a, row, { labels: [] });
  await lift(w, a, j); expect((await row()).labels).toContain("own-label");
  await lvl(w, a, j);
  const all = await everywhere(w, task._id, skip);
  expect(all.includes("own-label")).toBe(true);
});

test("a comment written after Jira set a level, before any read of it, is not posted: the push looks for the level, as a push of fields does", async () => {
  const { w, a, row } = await held(); tick(); const j = jira(J); const inner = globalThis.fetch; const out: any[] = [];
  globalThis.fetch = (async (i: any, init: any) => { if (init?.method === "POST" && String(i).endsWith("/comment")) { out.push(init.body); return new Response(JSON.stringify({ id: "77" }), { status: 201 }); } return inner(i, init); }) as any;
  tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); tick();
  await w.t.withIdentity({ subject: `${a.user}|s` }).mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text: "Written under the level" }); await settle();
  const [c] = (await w.comments()).filter((x: any) => x.text === "Written under the level");
  expect(out).toHaveLength(0);
  expect((await row()).external.restricted).toBe(true);
  expect(c.external).toEqual({ provider: "jira", ours: true, not_sent: true });
  // The same for an edit: its push asks for the level first.
  await web(w, a, row, { title: "Edited under the level" });
  expect(j.puts).toHaveLength(0);
});

/** 400 for a PUT carrying `needle`. */
const refuse = (needle: string) => { const inner = globalThis.fetch; globalThis.fetch = (async (i: any, init: any) => init?.method === "PUT" && String(init.body).includes(needle) ? new Response(JSON.stringify({ errorMessages: [`no ${needle}`] }), { status: 400 }) : inner(i, init)) as any; };
const quiet = async (row: any) => { for (let i = 0; i < 80 && (await row()).external.push_lease !== undefined; i++) { await new Promise((r) => setTimeout(r, 25)); await settle(); } };

test("of two held fields the first is refused, and the second that goes through leaves its note", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); refuse('"add":"bad"');
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await edit(w, a, task._id, "labels", ["hr", "bad"]); await push(w, task._id, ["labels"]);
  await edit(w, a, task._id, "description", "Words"); await push(w, task._id, ["description"]);
  await w.patch(task._id, { workspace: `team:${a.team}` });
  await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] }); await settle(); await quiet(row); await settle();
  const e = (await row()).external;
  expect(j.f.labels).not.toContain("bad");
  expect(e.last_error).toBeTruthy();
});

test("a new edit that Jira refuses, pushed apart from a held field that is fine, keeps its note", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); refuse("TOO LONG");
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await edit(w, a, task._id, "labels", ["hr", "good"]); await push(w, task._id, ["labels"]);
  await w.patch(task._id, { workspace: `team:${a.team}` });
  await edit(w, a, task._id, "title", "TOO LONG"); await push(w, task._id, ["title"]); await settle(); await quiet(row);
  const e = (await row()).external;
  expect(j.f.summary).toBe(SECRET);
  expect(e.last_error).toBeTruthy();
});

for (const skew of [0, 90_000]) test(`an assignee retry that waited across a level and its lift sends nothing, whatever Jira's clock says (${skew} ms behind)`, async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira({ ...J, assignee: { accountId: "zed", displayName: "Zed" } });
  const bob = await w.person(a, "Bob", "bob@acme.dev"); const cat = await w.person(a, "Cat", "cat@acme.dev");
  tick(); await deliver(w, a); await settle();
  const inner = globalThis.fetch; let fail = true; const put: any[] = [];
  globalThis.fetch = (async (i: any, init: any) => {
    if (String(i).includes("/user/assignable/search")) return new Response(JSON.stringify([{ accountId: "acc-bob", emailAddress: "bob@acme.dev" }, { accountId: "acc-cat", emailAddress: "cat@acme.dev" }]), { status: 200 });
    if (String(i).endsWith("/assignee")) { if (fail) return new Response("{}", { status: 429, headers: { "Retry-After": "110" } }); put.push(init.body); return new Response(null, { status: 204 }); }
    return inner(i, init);
  }) as any;
  await edit(w, a, task._id, "assignee", String(bob));
  tick();
  await holding(async () => { await push(w, task._id, ["assignee"]); });
  const jobs = (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((x: any) => x.name.includes("issueSync:pushTask") && x.state.kind === "pending" && x.args[0].attempt);
  fail = false;
  tick(20_000); j.f.security = LEVEL; j.f.updated = jt(Date.now() - skew); await deliver(w, a); await settle();
  expect((await row()).external.restricted).toBe(true);
  await edit(w, a, task._id, "assignee", String(cat));
  tick(20_000); delete j.f.security; j.f.updated = jt(Date.now() - skew); await deliver(w, a); await settle();
  expect((await row()).external.restricted).toBeUndefined();
  tick(70_000); expect(jobs).toHaveLength(1); await w.t.action(internal.issueSync.pushTask, jobs[0].args[0]); await settle();
  expect(put).toEqual([]);
});

test("the lift is a first read for the assignee: a person with no account here leaves ours no more than Jira's, and the history says so", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira({ ...J, assignee: { accountId: "zed", displayName: "Zed" } });
  const cat = await w.person(a, "Cat", "cat@acme.dev");
  tick(); await deliver(w, a); await settle();
  await lvl(w, a, j); await edit(w, a, task._id, "assignee", String(cat));
  expect((await row()).assignee).toBe(String(cat));
  await lift(w, a, j);
  expect((await row()).assignee).toBeUndefined();
  expect((await row()).external.assignee_label).toBe("Zed");
  expect(await kept(w)).toContainEqual(["assignee", String(cat)]);
});

test("a push in flight across a level and its lift records and queues nothing when it ends: what was written under the level is not sent", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira({ ...J, assignee: { accountId: "zed", displayName: "Zed" } });
  const bob = await w.person(a, "Bob", "bob@acme.dev"); const cat = await w.person(a, "Cat", "cat@acme.dev");
  tick(); await deliver(w, a); await settle();
  const inner = globalThis.fetch; const put: any[] = []; let once = true;
  globalThis.fetch = (async (i: any, init: any) => {
    if (String(i).includes("/user/assignable/search")) return new Response(JSON.stringify([{ accountId: "acc-bob", emailAddress: "bob@acme.dev" }, { accountId: "acc-cat", emailAddress: "cat@acme.dev" }]), { status: 200 });
    if (String(i).endsWith("/assignee")) {
      put.push(init.body);
      if (once) { once = false;
        tick(1000); await w.applyBare(a.source, secret({ assignee: j.f.assignee }));
        await edit(w, a, task._id, "assignee", String(cat));
        tick(1000); await w.applyBare(a.source, open({ assignee: j.f.assignee })); }
      return new Response(null, { status: 204 });
    }
    return inner(i, init);
  }) as any;
  await edit(w, a, task._id, "assignee", String(bob)); tick(1000);
  await push(w, task._id, ["assignee"]); await settle(); await quiet(row); await settle();
  expect(put.filter((b) => String(b).includes("acc-cat"))).toEqual([]);
  // Its late answer stamps nothing over the lift's read: what Jira said stays on record, with no write of ours over it.
  const e = (await row()).external;
  expect(e.pushed_over).toBeUndefined(); expect(e.field_ts).toBeUndefined(); expect(e.seen.assignee).toBe("zed");
});

test("a comment that waited when a level came is not posted when its push runs after the lift, and carries the mark", async () => {
  const { w, a, row } = await held(); tick(); const j = jira(J); const inner = globalThis.fetch; const out: any[] = [];
  globalThis.fetch = (async (i: any, init: any) => { if (init?.method === "POST" && String(i).endsWith("/comment")) { out.push(init.body); return new Response(JSON.stringify({ id: "77" }), { status: 201 }); } return inner(i, init); }) as any;
  await holding(async () => { await w.t.withIdentity({ subject: `${a.user}|s` }).mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text: "Waiting" }); });
  const [c] = (await w.comments()).filter((x: any) => x.text === "Waiting");
  await lvl(w, a, j); await lift(w, a, j);
  await w.t.action(internal.issueSync.pushComment, { comment_id: c._id, level_n: 0 });
  expect(out).toHaveLength(0);
  expect((await w.comments()).find((x: any) => x._id === c._id)?.external).toEqual({ provider: "jira", ours: true, not_sent: true });
});

test("the note Codecast writes when a session picks the task up carries no mark under a level, and is not posted", async () => {
  const { w, a, task } = await held(); tick(); const j = jira(J); await lvl(w, a, j);
  const { notePickupOnIssue } = await import("./tasks");
  await w.t.run(async (ctx: any) => { const c = await ctx.db.insert("conversations", { user_id: a.user, session_id: "s", agent_type: "claude_code", status: "active", started_at: NOW, updated_at: NOW, message_count: 0 }); await notePickupOnIssue(ctx, await ctx.db.get(task._id), c); });
  await settle();
  const notes = (await w.comments()).filter((c: any) => c.author === "codecast");
  expect(notes).toHaveLength(1);
  expect(notes[0].external).toBeUndefined();
});

test("a label taken off here that waited for its retry when the level came says in the history that it was not sent", async () => {
  const { w, a, task, row } = await held({ labels: ["hr", "pay"] }); tick(); const j = jira({ ...J, labels: ["hr", "pay"] });
  await deliver(w, a); await settle(); j.fail = true;
  await edit(w, a, task._id, "labels", ["hr"]);
  await holding(async () => { await push(w, task._id, ["labels"]); });
  j.fail = false; await lvl(w, a, j); await lift(w, a, j);
  expect(await kept(w)).toContainEqual(["labels", "a label change made here was not sent"]);
});
test("an edit made after the lift and refused with a 429 is retried, whatever Jira's clock says", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); await lvl(w, a, j);
  tick(); delete j.f.security; j.f.updated = jt(Date.now() + 30_000); await deliver(w, a); await settle();
  expect((await row()).external.restricted).toBeUndefined();
  tick(5000); j.fail = true; await edit(w, a, task._id, "title", "After the lift");
  await holding(async () => { await push(w, task._id, ["title"]); });
  const jobs = (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((x: any) => x.name.includes("issueSync:pushTask") && x.state.kind === "pending" && x.args[0].attempt);
  j.fail = false; tick(60_000);
  expect(jobs).toHaveLength(1);
  await w.t.action(internal.issueSync.pushTask, jobs[0].args[0]);
  expect(j.f.summary).toBe("After the lift");
});

/** A database handle that counts the bytes the reads of the history return. */
const counting = (ctx: any) => {
  const read = { bytes: 0 };
  const db = new Proxy(ctx.db, { get: (t: any, k: string) => (k !== "query" ? t[k].bind(t) : (table: string) => ({ withIndex: (...args: any[]) => ({ take: async (n: number) => { const rows = await t.query(table).withIndex(...args).take(n); read.bytes += new TextEncoder().encode(JSON.stringify(rows)).length; return rows; } }) })) });
  return { ctx: { ...ctx, db }, read };
};

test("the lift reads a long history of edits in pages: 300 edits of the longest description stay far below the 16 MiB a transaction may read", async () => {
  const { w, a, task } = await held(); tick(); const j = jira(J);
  await lvl(w, a, j);
  const text = "\u3042".repeat(32_000);   // the longest description Jira allows, in a script that takes three bytes a character
  await w.t.run(async (ctx: any) => { for (let i = 0; i < 300; i++) await ctx.db.insert("task_history", { task_id: task._id, actor_type: "user", action: "updated", field: "description", old_value: text, new_value: text, created_at: Date.now() + i }); });
  const { read, rows } = await w.t.run(async (ctx: any) => {
    const c = counting(ctx);
    const t = await ctx.db.get(task._id);
    await keepReplaced(c.ctx, t, { status: "in_progress" }, Date.now());
    return { read: c.read.bytes, rows: (await ctx.db.query("task_history").collect()).filter((h: any) => h.action === "text_replaced_by_sync" && h.field === "status") };
  });
  expect(read).toBeLessThan(6 * 1024 * 1024);
  // What the pages did not reach is counted as edited: the value the lift replaces is kept.
  expect(rows).toHaveLength(1);
});

test("a deletion during a level keeps the note of what waited, so the lift that follows says it", async () => {
  const { w, a, task, row } = await held({ labels: ["hr", "pay"] }); tick(); const j = jira({ ...J, labels: ["hr", "pay"] });
  await deliver(w, a); await settle();
  await edit(w, a, task._id, "labels", ["hr"]);
  await lvl(w, a, j);
  const before = (await row()).external.dropped;
  expect(before).toBeDefined();
  tick(); await deliver(w, a, "jira:issue_deleted"); await settle();
  expect((await row()).external.restricted).toBe(true);
  expect((await row()).external.dropped).toEqual(before);
});
