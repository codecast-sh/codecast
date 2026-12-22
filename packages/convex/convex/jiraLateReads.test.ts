// Reads that say nothing new: the first read of a created issue and a read fetched before the one already held (issue-sync.md S3, S14).
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf, alive, fakeJira, issue } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";
import { held, open, tick } from "./jiraLift.testkit";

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

test("an older read brings its comments and nothing else", async () => {
  const { w, a, row } = await held();
  const old = open({ updated: jt(Date.now()) });
  tick();
  await w.apply(a.source, open({ summary: "Newer", updated: jt(Date.now()) }));
  await w.apply(a.source, old, [{ id: "c1", author: { displayName: "Bob" }, body: adf("A remark"), created: jt(Date.now()) }]);
  expect((await row()).title).toBe("Newer");
  expect((await w.comments()).map((c: any) => c.text)).toEqual(["A remark"]);
});
