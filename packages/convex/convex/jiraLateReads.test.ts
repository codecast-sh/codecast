// Reads that say nothing new: the first read of a created issue and a read fetched before the one already held (issue-sync.md S3, S14).
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf, alive, fakeJira, issue } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";
import { SECRET, deliver, held, jira, open, tick } from "./jiraLift.testkit";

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
