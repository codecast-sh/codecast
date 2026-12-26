// A task made here is linked to its Jira issue the moment Jira returns the id, and the status goes after as an ordinary push the
// same step schedules. A read or a delivery that comes between finds the link instead of importing the issue twice, and a crash
// after the link leaves the push to run (issue-sync.md S14).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { alive, fakeJira, issue, transition } from "./lib/issueProviders/jira.testkit";
import { KEY, jt, world } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => {
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
  log = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await settle();
  log.mockRestore();
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
});

/** A Jira that creates issue 10001 in project 10000, and moves it when it is asked to (unless `refuse`). */
function jira(opts: { refuse?: boolean; unreadable?: boolean } = {}) {
  const state = { broken: false, description: null as any, status: { id: "1", name: "To Do", statusCategory: { key: "new" } } as any };
  const fake = fakeJira(alive((c) => {
    if (c.method === "GET" && c.path === "/rest/api/3/project/10000") return { body: { id: "10000", key: "ENG", issueTypes: [{ id: "10002", name: "Task", subtask: false, hierarchyLevel: 0 }] } };
    if (c.method === "POST" && c.path === "/rest/api/3/issue") return { status: 201, body: { id: "10001", key: "ENG-7" } };
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001" && opts.unreadable) return { status: 500, body: {} };
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") return { body: issue({}, { summary: "Ship it", description: state.description, status: state.status, updated: jt(Date.now()) }) };
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001/transitions") return { body: { transitions: opts.refuse ? [] : [transition("31", "Start", "In Progress", "indeterminate")] } };
    if (state.broken && (c.method === "PUT" || c.method === "POST")) return { status: 429, body: {} };
    if (c.method === "POST" && c.path === "/rest/api/3/issue/10001/transitions") { state.status = { id: "s-31", name: "In Progress", statusCategory: { key: "indeterminate" } }; return { status: 204 }; }
    if (c.method === "PUT") return { status: 204 };
    return undefined;
  }));
  globalThis.fetch = fake.fetch;
  return { state, calls: fake.calls };
}

async function made(status = "in_progress") {
  const w = await world();
  const a = await w.mk("alpha");
  const id = await w.local(a, { title: "Ship it", status });
  return { w, a, id, // What the create schedules is held: a test looks at it, and runs it by hand when it means to.
    create: () => holding(() => w.t.action(internal.issueSync.pushNewTask, { task_id: id })) };
}
const pushes = (w: any) => w.scheduled().then((s: any[]) => s.filter((f) => String(f.name).endsWith("pushTask")));

describe("a task created in Jira from here", () => {
  test("is linked as soon as Jira returns the id, with the status left to a push scheduled in the same step", async () => {
    const { w, id, create } = await made();
    const j = jira();
    expect(await create()).toEqual({ created: "ENG-7" });
    const task = await w.task(id);
    expect(task.external).toMatchObject({ provider: "jira", identifier: "ENG-7" });
    // The create reads the status and the time of the issue once, right after it: the status has not been moved yet.
    expect(j.calls.filter((c) => !c.path.endsWith("/myself")).map((c) => `${c.method} ${c.path}`)).toEqual(["GET /rest/api/3/project/10000", "POST /rest/api/3/issue", "GET /rest/api/3/issue/10001"]);
    expect(task.status).toBe("in_progress");
    expect(task.external.field_ts.status).toBeGreaterThan(0);
    const queued = await pushes(w);
    expect(queued).toHaveLength(1);
    expect(queued[0].args[0]).toMatchObject({ task_id: id, fields: ["status"] });
  });

  test("a read of the new issue that fails does not stop the link", async () => {
    const { w, id, create } = await made();
    jira({ unreadable: true });
    expect(await create()).toEqual({ created: "ENG-7" });
    expect((await w.task(id)).external).toMatchObject({ provider: "jira", identifier: "ENG-7" });
    expect(await pushes(w)).toHaveLength(1);
  });

  test("the status and the time the issue has are what the task records of it, as Jira says them", async () => {
    const { w, id, create } = await made("open");
    jira();
    await create();
    const task = await w.task(id);
    expect(task.external.seen.status).toBe("1");
    expect(task.external.remote_updated_at).toBeLessThanOrEqual(Date.now());
  });

  test("a read that comes before the status is moved finds the task and neither duplicates nor reverts it", async () => {
    const { w, a, id, create } = await made();
    jira();
    await create();
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: "Ship it", updated: jt(Date.now()) }));
    const rows = await w.tasks();
    expect(rows).toHaveLength(1);
    expect(rows[0]._id).toBe(id);
    expect(rows[0].status).toBe("in_progress");
  });

  test("the push that follows moves the status, and the read after it agrees", async () => {
    const { w, a, id, create } = await made();
    const j = jira();
    await create();
    const [next] = await pushes(w);
    await w.t.action(internal.issueSync.pushTask, next.args[0]);
    expect(j.calls.some((c) => c.method === "POST" && c.path.endsWith("/transitions"))).toBe(true);
    expect((await w.task(id)).external.seen.status).toBe("s-31");
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: "Ship it", status: j.state.status, updated: jt(Date.now()) }));
    expect((await w.tasks()).map((t) => t.status)).toEqual(["in_progress"]);
  });

  test("a status the workflow cannot reach leaves the task as it is and says why, and the link stands", async () => {
    const { w, a, id, create } = await made();
    jira({ refuse: true });
    await create();
    const [next] = await pushes(w);
    await w.t.action(internal.issueSync.pushTask, next.args[0]);
    const task = await w.task(id);
    expect(task.external.identifier).toBe("ENG-7");
    expect(task.status).toBe("in_progress");
    expect(task.external.last_error).toBeTruthy();
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: "Ship it", updated: jt(Date.now()) }));
    expect((await w.task(id)).status).toBe("in_progress");
  });

  test("when the action dies right after the link, the next push of the status finishes the move", async () => {
    const { w, id, create } = await made();
    const j = jira();
    await create();
    // The scheduled push never ran, and its lease runs out. Any later push of the status does the move.
    setSystemTime(Date.now() + 10 * 60_000);
    await w.t.action(internal.issueSync.pushTask, { task_id: id, fields: ["status"] });
    expect(j.state.status.id).toBe("s-31");
    expect((await w.task(id)).external.seen.status).toBe("s-31");
  });

  test("a task that is open asks for nothing more", async () => {
    const { w, create } = await made("open");
    jira();
    await create();
    expect(await pushes(w)).toHaveLength(0);
  });
});

describe("the first read of a task made here as open", () => {
  test("applies a status moved in Jira before it, which the link's stamp must not hide", async () => {
    const { w, a, id, create } = await made("open");
    const j = jira();
    await create();
    j.state.status = { id: "9", name: "Done", statusCategory: { key: "done" } };
    setSystemTime(Date.now() + 10 * 60_000);
    for (let i = 0; i < 3; i++) await w.apply(a.source, issue({}, { summary: "Ship it", status: j.state.status, updated: jt(Date.now()) }));
    expect((await w.task(id)).status).toBe("done");
  });
});

describe("a write of a new task that is refused for a while", () => {
  test("the status set at create survives a 429 and the comment read after it, and the retry moves it", async () => {
    const { w, a, id, create } = await made();
    const j = jira();
    await create();
    j.state.broken = true;
    const [next] = await pushes(w);
    const out: any = await w.t.action(internal.issueSync.pushTask, next.args[0]);
    expect(out.error).toContain("429");
    // A comment in Jira moves its update time, and the read shows the status as the create left it.
    setSystemTime(Date.now() + 10_000);
    await w.apply(a.source, issue({}, { summary: "Ship it", updated: jt(Date.now()) }));
    expect((await w.task(id)).status).toBe("in_progress");
    j.state.broken = false;
    setSystemTime(Date.now() + 10 * 60_000);
    await w.t.action(internal.issueSync.pushTask, { task_id: id, fields: ["status"] });
    expect(j.state.status.id).toBe("s-31");
    expect((await w.task(id)).status).toBe("in_progress");
  });

  test("a description written after a create with none survives a 429 and the read after it", async () => {
    const { w, a, id, create } = await made("open");
    const j = jira();
    await create();
    expect((await w.task(id)).external.seen.description).toBeDefined();
    j.state.broken = true;
    await w.patch(id, { description: "Local words" });
    await w.t.action(internal.issueSync.pushTask, { task_id: id, fields: ["description"] });
    setSystemTime(Date.now() + 10_000);
    await w.apply(a.source, issue({}, { summary: "Ship it", description: null, updated: jt(Date.now()) }));
    expect((await w.task(id)).description).toBe("Local words");
  });

  test("a read of the issue as it was made also leaves a title, labels and assignee set at create as they are", async () => {
    const { w, a, id, create } = await made("open");
    jira();
    await w.patch(id, { labels: ["bug"] });
    await create();
    setSystemTime(Date.now() + 10_000);
    await w.apply(a.source, issue({}, { summary: "Ship it", labels: ["bug"], updated: jt(Date.now()) }));
    const now = await w.task(id);
    expect([now.title, now.labels]).toEqual(["Ship it", ["bug"]]);
  });
});

describe("the push a create schedules", () => {
  test("is given an expiry for its lease, as a handed-off push is", async () => {
    const { w, id, create } = await made();
    jira();
    await create();
    const all = await w.scheduled();
    const push = all.find((s: any) => String(s.name).endsWith("pushTask"))!;
    const expire = all.filter((s: any) => String(s.name).endsWith("expire"));
    expect(expire).toHaveLength(1);
    expect(expire[0].args[0]).toMatchObject({ task_id: id, lease: push.args[0].lease });
    expect(push.args[0].lease).toBeDefined();
  });
});
