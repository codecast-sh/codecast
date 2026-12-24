// Reads that say nothing new: the first read of a created issue and a read fetched before the one already held (issue-sync.md S3, S14).
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf, alive, fakeJira, issue } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";
import { LEVEL, SECRET, deliver, edit, held, jira, open, push, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });


test("an open task whose issue starts in a backlog status, and that nobody moved, stays open", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  setSystemTime(NOW);
  const id = await w.local(a, { status: "open" });
  const fake = fakeJira(alive((c) => {
    if (c.path === "/rest/api/3/project/10000") return { body: { id: "10000", key: "ENG", issueTypes: [{ id: "1", name: "Task", subtask: false, hierarchyLevel: 0 }] } };
    if (c.method === "POST" && c.path === "/rest/api/3/issue") return { status: 201, body: { id: "10001", key: "ENG-7" } };
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") return { body: { id: "10001", key: "ENG-7", fields: { status: { id: "10", name: "Backlog", statusCategory: { key: "new" } }, updated: jt(Date.now()) } } };
    return undefined;
  }));
  globalThis.fetch = fake.fetch;
  await w.t.action(internal.issueSync.pushNewTask, { task_id: id });
  tick();
  // Somebody comments in Jira; nobody moved the issue.
  await w.apply(a.source, issue({}, { description: null, status: { id: "10", name: "Backlog", statusCategory: { key: "new" } }, updated: jt(Date.now()) }));
  expect((await w.task(id)).status).toBe("open");
});

test("a read fetched before the last one read does not bring the older title back", async () => {
  const { w, a, row } = await held();
  const old = open({ updated: jt(Date.now()) });
  tick();
  await w.apply(a.source, open({ summary: "Newer", updated: jt(Date.now()) }));
  await w.apply(a.source, old);
  expect((await row()).title).toBe("Newer");
});

test("a read of the same time as the one held is applied", async () => {
  const { w, a, row } = await held();
  const same = Date.now();
  tick();
  await w.apply(a.source, open({ summary: "First", updated: jt(same) }));
  await w.apply(a.source, open({ summary: "Second", updated: jt(same) }));
  expect((await row()).title).toBe("Second");
});

const C = (body: string, o: any = {}) => ({ id: "c1", author: { displayName: "Bob" }, body: adf(body), created: jt(NOW), ...o });

test("an older read brings nothing: the comment that was limited since is not put back", async () => {
  const { w, a } = await held();
  const old = open({ updated: jt(Date.now()) });
  tick();
  await w.apply(a.source, open({ updated: jt(Date.now()) }), [C("salary of Ann", { visibility: { type: "role", value: "Admins" } })]);
  expect(await w.comments()).toHaveLength(0);
  await w.apply(a.source, old, [C("salary of Ann")]);
  expect((await w.comments()).map((c: any) => c.text)).toEqual([]);
});

test("an older read does not put an older text of a comment back", async () => {
  const { w, a } = await held();
  const old = open({ updated: jt(Date.now()) });
  tick();
  await w.apply(a.source, open({ updated: jt(Date.now()) }), [C("new text")]);
  await w.apply(a.source, old, [C("old text")]);
  expect((await w.comments()).map((c: any) => c.text)).toEqual(["new text"]);
});

test("an older read of a comment delivery brings nothing either", async () => {
  const { w, a } = await held();
  const old = open({ updated: jt(Date.now()) });
  tick();
  await w.apply(a.source, open({ updated: jt(Date.now()) }), [C("salary of Ann", { visibility: { type: "role", value: "Admins" } })]);
  await w.apply(a.source, old, [C("salary of Ann")]);
  expect(await w.comments()).toHaveLength(0);
});

test("the clock moves with every newer read, also one that changed nothing, so an older read after it is known for one", async () => {
  const { w, a, row } = await held();
  tick();
  const between = open({ summary: "For a minute", updated: jt(Date.now()) });
  tick();
  await w.apply(a.source, open({ updated: jt(Date.now()) }));
  expect((await row()).external.remote_updated_at).toBe(Date.now());
  await w.apply(a.source, between);
  expect((await row()).title).toBe(SECRET);
});

test("a comment only the older read saw arrives with the next read of the issue", async () => {
  const { w, a } = await held();
  const old = open({ updated: jt(Date.now()) });
  tick();
  const now = open({ updated: jt(Date.now()) });
  await w.apply(a.source, now, [C("kept")]);
  await w.apply(a.source, old, [C("kept"), C("only the old one saw this", { id: "c2" })]);
  expect((await w.comments()).map((c: any) => c.text)).toEqual(["kept"]);
  tick();
  await w.apply(a.source, open({ updated: jt(Date.now()) }), [C("kept"), C("only the old one saw this", { id: "c2" })]);
  expect((await w.comments()).map((c: any) => c.text).sort()).toEqual(["kept", "only the old one saw this"]);
});

test("a comment delivery applies the whole issue it read: a title changed with the comment lands", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  await w.apply(a.source, open());
  tick();
  const j = jira({ summary: "Renamed in Jira", description: adf("The details"), labels: ["hr"] }, {});
  globalThis.fetch = fakeJira(alive((c) => {
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") return { body: issue({}, j.f) };
    if (c.path.endsWith("/comment")) return { body: { comments: [], total: 0, isLast: true } };
    return undefined;
  })).fetch;
  expect(await deliver(w, a, "comment_created", { comment_id: "9001" })).toEqual({ applied: true });
  expect((await w.tasks())[0].title).toBe("Renamed in Jira");
});

test("a label added in Jira that nobody read, when a push of the labels went out that sent none, comes in with the next read of the issue", async () => {
  const { w, a, task, row } = await held({ labels: ["hr"] });
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  tick();
  // Jira gains a label before any read of it, and a push of the labels (nothing of ours to add or remove) looks at the issue after.
  j.f.labels = ["hr", "later"];
  j.f.updated = jt(Date.now());
  await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["labels"] });
  expect(j.puts).toHaveLength(0);
  // The read of that same state: the push replaced nothing, so it is news.
  await w.apply(a.source, open({ labels: ["hr", "later"], updated: j.f.updated }));
  expect([...((await row()).labels ?? [])].sort()).toEqual(["hr", "later"]);
});

/** A task made here, open, whose issue Jira creates in `first` status and with `lead` as its assignee; the read right after the create answers or fails. */
async function made(first: { id: string; name: string; key: string }, o: { lead?: any; readFails?: boolean } = {}) {
  const w = await world();
  const a = await w.mk("alpha");
  setSystemTime(NOW);
  const id = await w.local(a, { status: "open" });
  if (o.lead) await w.person(a, "Lead", "lead@example.com");
  const status = { id: first.id, name: first.name, statusCategory: { key: first.key } };
  let reads = 0;
  const fake = fakeJira(alive((c) => {
    if (c.path === "/rest/api/3/project/10000") return { body: { id: "10000", key: "ENG", issueTypes: [{ id: "1", name: "Task", subtask: false, hierarchyLevel: 0 }] } };
    // The issue is made at NOW, and the link comes half a second later.
    if (c.method === "POST" && c.path === "/rest/api/3/issue") { setSystemTime(NOW + 500); return { status: 201, body: { id: "10001", key: "ENG-7" } }; }
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") {
      if (o.readFails && reads++ === 0) return { status: 500, body: {} };
      return { body: { id: "10001", key: "ENG-7", fields: { status, assignee: o.lead ?? null, updated: jt(NOW) } } };
    }
    if (c.method === "GET" && c.path.endsWith("/transitions")) return { body: { transitions: [] } };
    return undefined;
  }));
  globalThis.fetch = fake.fetch;
  await w.t.action(internal.issueSync.pushNewTask, { task_id: id });
  await settle();
  tick();
  // The first read is the issue as it was made (a reconcile or a delivery that came before anything changed).
  const read = (fields: any = {}) => w.apply(a.source, issue({}, { description: null, status, assignee: o.lead ?? null, updated: jt(NOW), ...fields }));
  return { w, a, id, read };
}
const START = { first: { id: "1", name: "Backlog", key: "new" }, going: { id: "3", name: "In Progress", key: "indeterminate" } };
const DONE = { id: "20", name: "Done", statusCategory: { key: "done" } };
const LEAD = { accountId: "lead-1", displayName: "Project Lead", emailAddress: "lead@example.com" };

for (const [name, first] of [["backlog", START.first], ["in progress", START.going]] as const) for (const readFails of [false, true]) {
  test(`an open task whose issue starts in ${name}${readFails ? ", the read after the create failing," : ""} stays open at the first read, and a move in Jira after it moves the task`, async () => {
    const { w, id, read } = await made(first, { readFails });
    await read();
    expect((await w.task(id)).status).toBe("open");
    tick();
    await read({ status: DONE, updated: jt(Date.now()) });
    expect((await w.task(id)).status).toBe("done");
  });
}

for (const readFails of [false, true]) test(`a project that gives a new issue its lead as assignee${readFails ? ", the read after the create failing," : ""} leaves the task unassigned at the first read`, async () => {
  const { w, id, read } = await made(START.first, { lead: LEAD, readFails });
  // The first read comes after the link (a reconcile a minute later), and Jira has changed nothing.
  await read({ updated: jt(Date.now()) });
  expect((await w.task(id)).assignee).toBeUndefined();
});

test("a push that finds the level before any read keeps Jira's time for it, so the read that lifts the level a little later is not taken for an older one", async () => {
  const { w, a, task, row } = await held();
  const level = Date.now() + 60_000;
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"], security: LEVEL, updated: jt(level) });
  await edit(w, a, task._id, "title", "Mine");
  // Our clock runs well past the time Jira gave the issue's last change.
  tick(600_000);
  await push(w, task._id, ["title"]);
  expect((await row()).external.restricted).toBe(true);
  expect((await row()).external.restricted_at).toBe(level);
  expect(j.puts).toHaveLength(0);
  // Jira lifts the level at a time after the one it found and before our clock.
  await w.apply(a.source, open({ updated: jt(level + 120_000) }));
  expect((await row()).external.restricted).toBeUndefined();
});

test("a read of the same time as one fetched before the push ended, that still shows what the push replaced, is not news: the record of it stays through reads", async () => {
  const { w, a, task, row } = await held();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  await edit(w, a, task._id, "title", "New title");
  tick();
  await push(w, task._id, ["title"]);
  expect(j.f.summary).toBe("New title");
  // A read of the issue after the push, of the same time as a read fetched before the push ended that still shows what it replaced.
  await w.apply(a.source, open({ summary: "New title", updated: j.f.updated }));
  await w.apply(a.source, open({ summary: SECRET, updated: j.f.updated }));
  expect((await row()).title).toBe("New title");
});

test("an older text of a comment does not replace the newer one, and a newer time alone keeps it", async () => {
  const { w, a } = await held();
  const say = async (body: string, updated: number) => { await w.apply(a.source, open({ updated: jt(Date.now()) }), [C(body, { updated: jt(updated) })]); return (await w.comments())[0]; };
  const t = Date.now();
  expect((await say("first", t)).text).toBe("first");
  expect((await say("second", t + 60_000)).text).toBe("second");
  expect((await say("first", t)).text).toBe("second");
  const kept = await say("second", t + 120_000);
  expect(kept.text).toBe("second");
  expect(kept.external.updated_at).toBe(t + 120_000);
});

test("a comment of ours stays ours while Jira shows it back unchanged, and is Jira's once its text was edited there", async () => {
  const { w, a, row } = await held(); tick(); jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  const task_id = (await row())._id;
  await w.t.run(async (ctx: any) => { await ctx.db.insert("task_comments", { task_id, author: "me", text: "Hello", comment_type: "note", created_at: Date.now() }); });
  const say = async (body: string, updated: number) => { await w.apply(a.source, open({ updated: jt(Date.now()) }), [C(body, { created: jt(Date.now()), updated: jt(updated) })]); const all = await w.comments(); expect(all).toHaveLength(1); return all[0]; };
  const t = Date.now();
  expect((await say("Hello", t)).external.ours).toBe(true);
  expect((await say("Hello", t + 60_000)).external).toMatchObject({ ours: true, updated_at: t + 60_000 });
  const theirs = await say("Hello there", t + 120_000);
  expect(theirs.text).toBe("Hello there");
  expect(theirs.external.ours).toBeUndefined();
});
