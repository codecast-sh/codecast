// The small rules of a security level and of the pushes around it (issue-sync.md S5, S15), each held by a case of its own: which comment is marked, when a level that is
// old news is asked for again, which texts a read counts as Jira's, what the history says of what waited, and what a deletion keeps.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { adf } from "./lib/issueProviders/jira.testkit";
import { textHash } from "./lib/issueProviders/jiraMapping";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { LEVEL, SECRET, deliver, edit, held, jira, push, tick } from "./jiraLift.testkit";
import { commentMayGo, restrictionAfter } from "./lib/issueRestricted";
import { patchWithDigests, withDigests } from "./lib/issueDigests";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); setSystemTime(NOW); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const J = { summary: SECRET, description: adf("The details"), labels: ["hr"] };
type World = Awaited<ReturnType<typeof held>>["w"];
const lvl = async (w: World, a: any, j: any) => { tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); };
const lift = async (w: World, a: any, j: any, o: any = {}) => { tick(); delete j.f.security; Object.assign(j.f, o); j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); };
const web = async (w: World, a: any, row: any, args: any) => { await w.t.withIdentity({ subject: `${a.user}|s` }).mutation(api.tasks.webUpdate, { short_id: (await row()).short_id, ...args }); await settle(); };
const kept = async (w: World, field?: string) => (await w.history()).filter((h: any) => h.action === "text_replaced_by_sync" && (!field || h.field === field)).map((h: any) => [h.field, h.old_value]);
const pending = async (w: World, name: string) => (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((x: any) => x.name.includes(name) && x.state.kind === "pending");
const external = (w: World, id: any, over: Record<string, unknown>) => w.t.run(async (ctx: any) => { const t = await withDigests(ctx, await ctx.db.get(id)); await patchWithDigests(ctx, id, { external: { ...t.external, ...over } }); });
const aComment = (w: World, id: any) => w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: id, author: "Ana", text: "A word", comment_type: "note", created_at: Date.now() }));
const marked = async (w: World, id: any) => (await w.t.run(async (ctx: any) => await ctx.db.get(id))).external;

test("a comment on a task of another provider may always go, whatever its record says", async () => {
  const { w, task } = await held();
  const may = await w.t.run(async (ctx: any) => commentMayGo(ctx, { ...(await ctx.db.get(task._id)), external: { provider: "kaneo", id: "k1", restricted: true } }));
  expect(may).toBe(true);
});

test("a comment is marked not sent for a Jira task that is restricted or that a level took out since the comment was written, and for no other", async () => {
  const { w, task } = await held();
  const mark = async (id: any, level_n?: number) => { await w.t.mutation(internal.issuePush.markNotSent, { comment_id: id, level_n }); return await marked(w, id); };
  // A free task at the level the comment began at: nothing.
  expect(await mark(await aComment(w, task._id), 0)).toBeUndefined();
  // Another provider's task is no concern of the level, whatever number the comment carries.
  await external(w, task._id, { provider: "kaneo", level_n: 1 });
  expect(await mark(await aComment(w, task._id), 0)).toBeUndefined();
  // A task a level has taken out since, then lifted: the comment that began before it was never sent.
  await external(w, task._id, { provider: "jira", level_n: 1 });
  expect(await mark(await aComment(w, task._id), 0)).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "restricted" });
  // A restricted task: the comment stays whatever number it carries.
  await external(w, task._id, { level_n: 0, restricted: true });
  expect(await mark(await aComment(w, task._id), 0)).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "restricted" });
});

test("a level older than the newest read that found none is asked for again, a bounded number of times, carrying the number of the push", async () => {
  const { w, task, row } = await held(); tick(); jira(J);
  const at = (await row()).external.clear_at - 1000;
  const found = (attempt: number, over: Record<string, unknown> = { fields: ["title"] }) => w.t.mutation(internal.issuePush.levelFound, { task_id: task._id, restricted_at: at, attempt, level_n: 0, ...over });
  expect(await found(0)).toBe(false);
  const jobs = (await pending(w, "issueSync:pushTask")).map((x: any) => x.args[0]);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({ fields: ["title"], attempt: 1, level_n: 0 });
  expect(typeof jobs[0].since).toBe("number");
  // The retries are bounded.
  expect(await found(3)).toBe(false);
  expect(await pending(w, "issueSync:pushTask")).toHaveLength(1);
  // A comment is asked for again the same way.
  const comment = await aComment(w, task._id);
  expect(await found(1, { comment_id: comment })).toBe(false);
  expect((await pending(w, "issueSync:pushComment")).map((x: any) => x.args[0])).toMatchObject([{ comment_id: comment, attempt: 2, level_n: 0 }]);
});

test("a description of Jira's that a held description of ours stands over is still a text Jira said: it is on record when a level comes", async () => {
  const { w, a, task, row } = await held(); tick();
  jira({ ...J, description: adf("Jira changed these words") });
  await external(w, task._id, { held_fields: ["description"] });
  tick(); await deliver(w, a); await settle();
  expect((await row()).description).toBe("The details");
  expect((await row()).external.from_jira.descriptions_ever.split(" ")).toContain(textHash("Jira changed these words"));
});

/** The first write of a title lands and its answer is a 502. */
async function unanswered(w: World, a: any, task: any, text: string) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => { if (init?.method !== "PUT") return real(i, init); await real(i, init); return new Response("x", { status: 502 }); }) as any;
  await edit(w, a, task._id, "title", text);
  await holding(async () => { await push(w, task._id, ["title"]); });
  globalThis.fetch = real;
}

test("a push refused for good forgets the digests it added and keeps the ones an earlier unanswered write left", async () => {
  const { w, a, task, row } = await held(); tick(); jira(J);
  await unanswered(w, a, task, "Same text");
  expect((await row()).external.sent.title).toHaveLength(1);
  const real = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => (init?.method === "PUT" ? new Response("{}", { status: 400 }) : real(i, init))) as any;
  await edit(w, a, task._id, "description", "New words");
  await holding(async () => { await push(w, task._id, ["title", "description"]); });
  const sent = (await row()).external.sent;
  expect(sent.title).toHaveLength(1);
  expect(sent.description).toBeUndefined();
});

/** 400 for a PUT carrying `needle`. */
const refuse = (needle: string) => { const inner = globalThis.fetch; globalThis.fetch = (async (i: any, init: any) => init?.method === "PUT" && String(init.body).includes(needle) ? new Response(JSON.stringify({ errorMessages: [`no ${needle}`] }), { status: 400 }) : inner(i, init)) as any; };
const quiet = async (row: any) => { for (let i = 0; i < 80 && (await row()).external.push_lease !== undefined; i++) { await new Promise((r) => setTimeout(r, 25)); await settle(); } };

test("a held field that Jira refuses goes apart from the new one: the new one first, the refused one leaves the list unstamped", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); refuse('"add":"bad"');
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await edit(w, a, task._id, "labels", ["hr", "bad"]); await push(w, task._id, ["labels"]);
  await w.patch(task._id, { workspace: `team:${a.team}` });
  const tried: string[] = [];
  const refusing = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => { if (init?.method === "PUT") tried.push(String(init.body)); return refusing(i, init); }) as any;
  await edit(w, a, task._id, "title", "New title"); await push(w, task._id, ["title"]); await settle(); await quiet(row);
  // The first request carried both and was refused. Then the title went alone, and the label alone.
  expect(tried).toHaveLength(3);
  expect(tried[0]).toContain("New title"); expect(tried[0]).toContain("bad");
  expect(tried[1]).toContain("New title"); expect(tried[1]).not.toContain("bad");
  expect(tried[2]).toContain("bad"); expect(tried[2]).not.toContain("New title");
  expect(j.f.summary).toBe("New title");
  expect(j.f.labels).not.toContain("bad");
  const e = (await row()).external;
  expect(e.held_fields).toBeUndefined();
  expect(e.field_ts?.labels).toBeUndefined();
  expect(e.last_error).toContain("no \"add\":\"bad\"");
});

test("a held field refused apart is not pushed when the task has left the workspace meanwhile: it waits there", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); refuse('"add":"bad"');
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await edit(w, a, task._id, "labels", ["hr", "bad"]); await push(w, task._id, ["labels"]);
  await w.patch(task._id, { workspace: `team:${a.team}` });
  // The title goes first, and the task leaves the workspace as it lands.
  const inner = globalThis.fetch;
  let gone = false;
  globalThis.fetch = (async (i: any, init: any) => { const res = await inner(i, init); if (!gone && init?.method === "PUT" && String(init.body).includes("New title") && !String(init.body).includes("bad")) { gone = true; await w.patch(task._id, { workspace: `user:${a.user}` }); } return res; }) as any;
  await edit(w, a, task._id, "title", "New title"); await push(w, task._id, ["title"]); await settle(); await quiet(row);
  expect(gone).toBe(true);
  expect(j.f.summary).toBe("New title");
  expect((await row()).external.held_fields).toEqual(["labels"]);
});

test("the fields edited here that Jira has not accepted when the level came are named in the note the lift reads, and nothing else waits", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  await external(w, task._id, { unconfirmed: ["status", "labels", "description", "title"], held_fields: ["status"], push_queued: ["labels"], push_fields: ["description"] });
  await lvl(w, a, j);
  const e = (await row()).external;
  expect([...e.dropped.fields].sort()).toEqual(["description", "labels", "status", "title"]);
  // Only the names stay: nothing waits to be sent under the level.
  for (const key of ["unconfirmed", "held_fields", "push_queued", "push_fields"]) expect(e[key]).toBeUndefined();
});

test("a field edited here is unconfirmed from the moment its push is scheduled, stays so through a push that fails or is refused, and leaves when a push of it is accepted", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  const real = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => (init?.method === "PUT" ? new Response("x", { status: 503 }) : real(i, init))) as any;
  await holding(async () => { await web(w, a, row, { title: "Second" }); });
  expect((await row()).external.unconfirmed).toEqual(["title"]);
  // The push met a 503 and waits for its retry: still unconfirmed. A refusal for good leaves it so too.
  await quiet(row);
  expect((await row()).external.unconfirmed).toEqual(["title"]);
  globalThis.fetch = (async (i: any, init: any) => (init?.method === "PUT" ? new Response(JSON.stringify({ errorMessages: ["no"] }), { status: 400 }) : real(i, init))) as any;
  await push(w, task._id, ["title"]); await settle(); await quiet(row);
  expect((await row()).external.unconfirmed).toEqual(["title"]);
  globalThis.fetch = real;
  await push(w, task._id, ["title"]); await settle(); await quiet(row);
  expect(j.f.summary).toBe("Second");
  expect((await row()).external.unconfirmed).toBeUndefined();
});

test("a field a read takes Jira's value over is no longer unconfirmed", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  await external(w, task._id, { unconfirmed: ["title", "status"] });
  tick(); j.f.summary = "Said in Jira"; j.f.updated = jt(Date.now()); await deliver(w, a); await settle();
  expect((await row()).title).toBe("Said in Jira");
  expect((await row()).external.unconfirmed).toEqual(["status"]);
});

test("a title of ours that Jira kept without answering us is still ours when a level comes and the lift shows it", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  await unanswered(w, a, task, "Said and unanswered");
  expect((await row()).external.sent.title).toHaveLength(1);
  // Only the unanswered write is on record: no push of ours has been answered since.
  await external(w, task._id, { wrote_ever: undefined });
  // A person retitles the task since, and a level comes: the lift's read shows the text that was ours.
  await edit(w, a, task._id, "title", "Typed since");
  await lvl(w, a, j);
  await lift(w, a, j, { summary: "Said and unanswered" });
  expect((await row()).title).toBe("Said and unanswered");
  expect((await row()).external.from_jira.titles_ever.split(" ")).not.toContain(textHash("Said and unanswered"));
});

test("an assignee cleared here that waited when the level came says so in words when the lift replaces it", async () => {
  const { w, a, task, row } = await held(); tick();
  const cat = await w.person(a, "Cat", "cat@acme.dev");
  const j = jira({ ...J, assignee: { accountId: "acc-cat", displayName: "Cat", emailAddress: "cat@acme.dev" } });
  tick(); await deliver(w, a); await settle();
  expect((await row()).assignee).toBe(String(cat));
  await external(w, task._id, { unconfirmed: ["assignee"] });
  await w.patch(task._id, { assignee: undefined });
  await lvl(w, a, j);
  await lift(w, a, j);
  expect((await row()).assignee).toBe(String(cat));
  expect(await kept(w, "assignee")).toEqual([["assignee", "the assignee cleared here was not sent"]]);
});

test("an edit made before the level, and sent, leaves no row when the lift replaces the value: only what was made since, or waited, does", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  await web(w, a, row, { status: "in_progress" });
  tick(); await deliver(w, a); await settle();
  await lvl(w, a, j);
  await lift(w, a, j, { status: { id: "s-41", name: "Done", statusCategory: { key: "done" } } });
  expect((await row()).status).toBe("done");
  expect(await kept(w, "status")).toEqual([]);
});

test("a status or an assignee edited under the level and replaced by the lift is in the history, and one nobody edited is not", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira({ ...J, assignee: { accountId: "zed", displayName: "Zed" } });
  const cat = await w.person(a, "Cat", "cat@acme.dev");
  tick(); await deliver(w, a); await settle();
  await lvl(w, a, j);
  await web(w, a, row, { status: "in_progress", assignee: String(cat) });
  await lift(w, a, j, { status: { id: "s-41", name: "Done", statusCategory: { key: "done" } } });
  expect(await kept(w, "status")).toEqual([["status", "in_progress"]]);
  expect(await kept(w, "assignee")).toEqual([["assignee", String(cat)]]);
  expect(await kept(w, "title")).toEqual([]);
});

test("a label taken off here that waited when the level came, and one taken off under it, are in the history in words and no blank row is made", async () => {
  const { w, a, task, row } = await held({ labels: ["hr", "pay"] }); tick(); const j = jira({ ...J, labels: ["hr", "pay"] });
  tick(); await deliver(w, a); await settle();
  await external(w, task._id, { unconfirmed: ["labels"] });
  await lvl(w, a, j);
  await lift(w, a, j);
  expect(await kept(w, "labels")).toEqual([["labels", "a label change made here was not sent"]]);
});

test("a description cleared here that waited when the level came says so in words when the lift replaces it, and a blank row is never written", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  await web(w, a, row, { description: "" });
  await external(w, task._id, { unconfirmed: ["description"] });
  await lvl(w, a, j);
  await lift(w, a, j, { description: adf("Jira words") });
  expect((await row()).description).toBe("Jira words");
  expect(await kept(w, "description")).toEqual([["description", "a description cleared here was not sent"]]);
});

/** The issue is gone from Jira: a read of it answers 404. */
const gone = () => { const inner = globalThis.fetch; globalThis.fetch = (async (i: any, init: any) => (init?.method ?? "GET") === "GET" && String(i).split("?")[0].endsWith("/rest/api/3/issue/10001") ? new Response("{}", { status: 404 }) : inner(i, init)) as any; };

test("the note of what waited stays through a deletion of the issue during the level", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  await external(w, task._id, { unconfirmed: ["labels"] });
  await lvl(w, a, j);
  const before = (await row()).external.dropped;
  expect(before.fields).toEqual(["labels"]);
  gone();
  tick(); await deliver(w, a, "jira:issue_deleted"); await settle();
  expect((await row()).external.gone).toBe(true);
  expect((await row()).external.restricted).toBe(true);
  expect((await row()).external.dropped).toEqual(before);
});

test("the newest read that found no level is kept when an older one comes later, and the time of a lift and of a clear read stay through the deletion of a restricted issue", () => {
  expect(restrictionAfter({ provider: "jira", remote_updated_at: 100 }, { clear_at: 500 })).toEqual({ clear_at: 500 });
  expect(restrictionAfter({ provider: "jira", deleted: true, remote_updated_at: 900 }, { restricted: true, restricted_at: 600, lifted_at: 300, clear_at: 500 })).toEqual({ restricted: true, restricted_at: 600, lifted_at: 300, clear_at: 500 });
  expect(restrictionAfter({ provider: "jira", deleted: true, remote_updated_at: 900 }, { lifted_at: 300, clear_at: 500 })).toEqual({ lifted_at: 300, clear_at: 500 });
});

test("a level takes away the mark of what a push stamped and the time of the lift before it: the lift that follows reads the issue as a first read", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  await lvl(w, a, j); await lift(w, a, j);
  expect((await row()).external.lifted_at).toBeDefined();
  await external(w, task._id, { pushed_over: { title: { at: 1, was: "x" } } });
  await lvl(w, a, j);
  const e = (await row()).external;
  expect(e.pushed_over).toBeUndefined();
  expect(e.lifted_at).toBeUndefined();
});

test("the seat of an agent is no assignee of Jira's: a lift that shows nobody leaves it", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira({ ...J, assignee: { accountId: "zed", displayName: "Zed" } });
  await w.patch(task._id, { assignee: "agent:claude_code" });
  tick(); await deliver(w, a); await settle();
  await lvl(w, a, j);
  await lift(w, a, j, { assignee: null });
  expect((await row()).assignee).toBe("agent:claude_code");
});

test("a deletion marks the task as dropped by it, and a second delivery for the issue changes nothing (it is skipped as gone)", async () => {
  const { w, a, row } = await held(); tick(); jira(J);
  gone();
  tick(); await deliver(w, a, "jira:issue_deleted"); await settle();
  expect((await row()).external.gone_dropped).toBe(true);
  tick(); expect(await deliver(w, a, "jira:issue_deleted")).toEqual({ skipped: "changed" }); await settle();
  expect((await row()).status).toBe("dropped");
  expect((await row()).external.gone_dropped).toBe(true);
});
