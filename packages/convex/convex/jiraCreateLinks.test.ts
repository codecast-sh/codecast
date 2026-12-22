// A task made here is linked to its Jira issue the moment Jira returns the id, and the status goes after as an ordinary push the
// same step schedules. A read or a delivery that comes between finds the link instead of importing the issue twice, and a crash
// after the link leaves the push to run (issue-sync.md S14).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { alive, fakeJira, issue, transition } from "./lib/issueProviders/jira.testkit";
import { KEY, jt, world } from "./jira.world.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => {
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
  log = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  log.mockRestore();
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
});

/** A Jira that creates issue 10001 in project 10000, and moves it when it is asked to (unless `refuse`). */
function jira(opts: { refuse?: boolean; failTransitions?: boolean } = {}) {
  const state = { status: { id: "1", name: "To Do", statusCategory: { key: "new" } } as any };
  const fake = fakeJira(alive((c) => {
    if (c.method === "GET" && c.path === "/rest/api/3/project/10000") return { body: { id: "10000", key: "ENG", issueTypes: [{ id: "10002", name: "Task", subtask: false, hierarchyLevel: 0 }] } };
    if (c.method === "POST" && c.path === "/rest/api/3/issue") return { status: 201, body: { id: "10001", key: "ENG-7" } };
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") return { body: issue({}, { summary: "Ship it", status: state.status, updated: jt(Date.now()) }) };
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001/transitions") return { body: { transitions: opts.refuse ? [] : [transition("31", "Start", "In Progress", "indeterminate")] } };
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
  return { w, a, id, create: () => w.t.action(internal.issueSync.pushNewTask, { task_id: id }) };
}
const pushes = (w: any) => w.scheduled().then((s: any[]) => s.filter((f) => String(f.name).endsWith("pushTask")));

describe("a task created in Jira from here", () => {
  test("is linked as soon as Jira returns the id, with the status left to a push scheduled in the same step", async () => {
    const { w, id, create } = await made();
    const j = jira();
    expect(await create()).toEqual({ created: "ENG-7" });
    const task = await w.task(id);
    expect(task.external).toMatchObject({ provider: "jira", identifier: "ENG-7" });
    // The create makes the issue and reads nothing back: the status has not been moved yet.
    expect(j.calls.filter((c) => !c.path.endsWith("/myself")).map((c) => `${c.method} ${c.path}`)).toEqual(["GET /rest/api/3/project/10000", "POST /rest/api/3/issue"]);
    expect(task.status).toBe("in_progress");
    expect(task.external.field_ts.status).toBeGreaterThan(0);
    const queued = await pushes(w);
    expect(queued).toHaveLength(1);
    expect(queued[0].args[0]).toMatchObject({ task_id: id, fields: ["status"] });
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
