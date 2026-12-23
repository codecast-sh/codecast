// Small rules around a security level (issue-sync.md S5, S14): which read takes a task out, a write Jira refused, an issue that comes back
// to the project, and the comments of one time that a sweep has to clean however big they are.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf, alive, fakeJira, issue } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { readAfter } from "./lib/issueMapping";
import { finishPull } from "./lib/issueImport";
import { holding, settle } from "./jira.settle.testkit";
import { levelIsNews, sweepRestricted } from "./lib/issueRestricted";
import { SECRET, deliver, edit, everywhere, held, jira, open, push, secret, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); setSystemTime(NOW); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const JIRA = { summary: SECRET, description: adf("The details"), labels: ["hr"] };

/** Every PUT answers `status` while `on.refuse` is set. */
function refusing(status: number) {
  const inner = globalThis.fetch;
  const on = { refuse: true };
  globalThis.fetch = (async (input: any, init: any) => {
    if (init?.method === "PUT" && on.refuse) return new Response(JSON.stringify({ errorMessages: ["no"] }), { status });
    return await inner(input, init);
  }) as typeof fetch;
  return on;
}

test("a write Jira refused for good is forgotten: the same text typed in Jira later is Jira's edit", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira(JIRA);
  refusing(400);
  await edit(w, a, task._id, "description", "");
  await push(w, task._id, ["description"]);
  expect((await row()).external.sent?.description).toBeUndefined();
  await edit(w, a, task._id, "description", "Mine again");
  tick(); j.f.description = null; j.f.updated = jt(Date.now());
  await deliver(w, a);
  expect((await row()).description ?? "").toBe("");
});

for (const status of [502, 429, 408]) test(`a write answered ${status} may have landed and stays remembered as ours`, async () => {
  const { w, a, task, row } = await held();
  tick();
  jira(JIRA);
  refusing(status);
  await edit(w, a, task._id, "description", "Words");
  await push(w, task._id, ["description"]);
  expect((await row()).external.sent?.description).toHaveLength(1);
});

test("a read older than the newest unrestricted one does not take a task out that was never lifted", async () => {
  const { w, a, row } = await held();
  const older = Date.now() + 1000;
  tick();
  await w.apply(a.source, open({ summary: "New title" }));
  await w.apply(a.source, secret({ updated: jt(older) }));
  expect((await row()).external.restricted).toBeUndefined();
  expect((await row()).title).toBe("New title");
});

test("a time our own push stamped does not make a level old: a level set after the last read still takes the task out", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira(JIRA);
  const level = Date.now() + 500;
  await edit(w, a, task._id, "title", "Typed");
  tick(2000);
  await push(w, task._id, ["title"]);
  expect(j.f.summary).toBe("Typed");
  await w.apply(a.source, secret({ updated: jt(level) }));
  expect((await row()).external.restricted).toBe(true);
});

test("a read of the same time as the newest unrestricted one takes the task out", async () => {
  const { w, a, row } = await held();
  tick();
  const at = Date.now();
  await w.apply(a.source, open({ summary: "New title", updated: jt(at) }));
  await w.apply(a.source, secret({ updated: jt(at) }));
  expect((await row()).external.restricted).toBe(true);
});

test("an issue moved out of the project and back is open again", async () => {
  const { w, a, row } = await held();
  tick();
  const j = jira(JIRA);
  Object.assign(j.f, { project: { id: "20000", key: "X", name: "X" }, updated: jt(Date.now()) });
  await deliver(w, a);
  expect(await row()).toMatchObject({ status: "dropped", external: { gone: true } });
  tick();
  Object.assign(j.f, { project: { id: "10000", key: "ENG", name: "Engineering" }, updated: jt(Date.now()) });
  await deliver(w, a);
  expect((await row()).external.gone).toBeUndefined();
  expect((await row()).status).toBe("open");
});

// Convex freezes Date.now() inside one mutation: the comments of one read share their time, as in production.
for (const [n, body] of [[40, "\u6975".repeat(30000)], [300, "x".repeat(32000)], [60, "x".repeat(3000)]] as const) {
  test(`a level takes ${n} comments of ${body.length} characters of one time away`, async () => {
    const { w, a } = await held();
    tick();
    const cs = Array.from({ length: n }, (_, i) => ({ id: String(500 + i), author: { displayName: "Bob" }, body: adf(body + "LEAK" + i), created: jt(Date.now()), updated: jt(Date.now()) }));
    const at = Date.now();
    const real = Date.now;
    Date.now = () => at;
    try { await w.applyBare(a.source, open(), cs); } finally { Date.now = real; }
    expect(new Set((await w.comments()).map((c: any) => c.created_at)).size).toBe(1);
    expect((await w.comments()).length).toBe(n);
    tick();
    // The cleaning runs alone, from where the level began it, one step after the other as the scheduler would.
    await holding(async () => {
      await w.apply(a.source, secret());
      const [task] = await w.tasks();
      let state: any = { stage: "comments", title: true, before: {} };
      for (let i = 0; i < 50 && state; i++) state = await w.t.run(async (ctx: any) => await sweepRestricted(ctx, await ctx.db.get(task._id), state));
      expect(state).toBeNull();
      expect((await w.comments()).length).toBe(0);
    });
  });
}

test("a title Jira shows while our push holds the lease is a text Jira said, so a level later takes it out of the task", async () => {
  const { w, a, task, row } = await held();
  tick();
  const lease = await w.t.mutation(internal.issuePush.begin, { task_id: task._id, fields: ["title"] }) as any;
  await edit(w, a, task._id, "title", "Mine");
  await w.apply(a.source, open({ summary: "Hidden J2 text" }));
  expect((await row()).title).toBe("Mine");
  await w.t.mutation(internal.issueSync.stampPushed, { task_id: task._id, fields: ["title"], seen: { title: "x" }, built: { marks: {}, lease: lease.lease, fields: ["title"], began: Date.now() } } as any);
  await w.t.mutation(internal.issuePush.end, { task_id: task._id, lease: lease.lease });
  await edit(w, a, task._id, "title", "Hidden J2 text");
  tick();
  await w.apply(a.source, secret({ summary: "Hidden J2 text" }));
  expect(await everywhere(w)).not.toContain("Hidden J2");
});

// Rules that were once kept without a test that noticed them gone.

test("a description Jira shows while ours is held is a text Jira said, so a level later takes it out of the task", async () => {
  const { w, a, task, row } = await held();
  tick();
  const hold = (patch: Record<string, unknown>, held_fields?: string[]) => w.t.run(async (ctx: any) => {
    const { held_fields: _h, ...external } = (await ctx.db.get(task._id)).external;
    await ctx.db.patch(task._id, { ...patch, external: { ...external, ...(held_fields ? { held_fields } : {}) } });
  });
  await hold({ description: "Mine" }, ["description"]);
  await w.apply(a.source, open({ description: adf("Hidden D text") }));
  expect((await row()).description).toBe("Mine");
  await hold({ description: "Hidden D text" });
  tick();
  await w.apply(a.source, secret({ description: adf("Hidden D text") }));
  expect(await everywhere(w)).not.toContain("Hidden D");
});

test("a write is not recorded as sent on a restricted task", async () => {
  const { w, a, task, row } = await held();
  tick();
  await w.apply(a.source, secret());
  await w.t.mutation(internal.issuePush.noteSent, { task_id: task._id, texts: { title: ["digest"] } });
  expect((await row()).external.sent).toBeUndefined();
});

test("a read that shows Jira moved on forgets the writes that never got an answer", () => {
  const issue = { provider: "jira", remote_updated_at: 10, seen: { title: "C" } } as any;
  const prev = { seen: { title: "A" }, sent: { title: ["B"], description: ["D"] } };
  expect(readAfter(issue, prev).sent).toEqual({ description: ["D"] });
  // A read that shows the record's own value is no move: what waits for an answer stays.
  expect(readAfter({ ...issue, seen: { title: "A" } }, prev).sent).toEqual({ title: ["B"], description: ["D"] });
  // A read that shows one of them is the write landing: those before it are history.
  expect(readAfter({ ...issue, seen: { title: "B" } }, { ...prev, sent: { title: ["X", "B", "Y"] } }).sent).toEqual({ title: ["Y"] });
});

test("an assignee Jira gave a new issue is no move of anyone's when the next read shows it", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  const lead = { accountId: "lead", displayName: "Lead", emailAddress: "alpha-ana@acme.dev" };
  const backlog = { status: { id: "5", name: "Backlog", statusCategory: { key: "new" } } };
  const made = { summary: "Fix the sync", description: null, labels: [], ...backlog, assignee: lead };
  globalThis.fetch = fakeJira(alive((c) => c.path === "/rest/api/3/project/10000" ? { body: { id: "10000", key: "ENG", issueTypes: [{ id: "1", name: "Task", hierarchyLevel: 0 }] } }
    : c.method === "POST" && c.path === "/rest/api/3/issue" ? { status: 201, body: { id: "10001", key: "ENG-7" } }
    : c.path === "/rest/api/3/issue/10001" ? { body: issue({}, { ...made, updated: jt(Date.now()) }) } : undefined)).fetch;
  const id = await w.local(a);
  await w.t.action(internal.issueSync.pushNewTask, { task_id: id });
  expect((await w.task(id)).external.seen?.assignee).toBe("lead");
  tick();
  await w.apply(a.source, open({ ...made, updated: jt(Date.now()) }));
  expect((await w.task(id)).assignee).toBeUndefined();
});

test("a source paused after the list of sources was made is not pulled", async () => {
  const { w, a } = await held();
  const fetched: string[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = ((input: any, init: any) => { fetched.push(String(input)); return inner(input, init); }) as typeof fetch;
  const ctx = {
    runQuery: async (ref: any, args: any) => {
      const out = await w.t.query(ref, args);
      if (Object.keys(args).length === 0) await w.t.run(async (c: any) => { await c.db.patch(a.source, { status: "paused" }); });
      return out;
    },
    runMutation: (ref: any, args: any) => w.t.mutation(ref, args),
    runAction: (ref: any, args: any) => w.t.action(ref, args),
  };
  await (await import("./issueSync")).reconcileSources._handler(ctx as any, {});
  expect(fetched).toHaveLength(0);
});

test("a continuation that lost its chain to another one schedules no next page", async () => {
  const { w, a } = await held();
  await w.t.run(async (c: any) => { await c.db.patch(a.source, { import_wait: { chain: "other", until: Date.now() + 60_000 } }); });
  const scheduled: unknown[] = [];
  const ctx = { runMutation: (ref: any, args: any) => w.t.mutation(ref, args), scheduler: { runAfter: async (...x: unknown[]) => { scheduled.push(x); } } };
  await finishPull(ctx, a.source, undefined, { after: "tok" } as any, 0, 0, { chain: "mine" });
  expect(scheduled).toHaveLength(0);
});

test("the cleaning of a history steps past each row it has read, whatever the step's size", async () => {
  const { w, a, task } = await held();
  tick();
  await holding(async () => { await w.applyBare(a.source, secret()); });
  await w.t.run(async (ctx: any) => { for (let i = 0; i < 12; i++) await ctx.db.insert("task_history", { task_id: task._id, actor_type: "user", action: "updated", field: "description", old_value: "o".repeat(450_000), new_value: "n".repeat(450_000), created_at: NOW }); });
  for (const rows of [1, 2, 2000]) {
    let state: any = { stage: "history", title: true, before: {} };
    let steps = 0;
    while (state && steps++ < 80) state = await w.t.run(async (ctx: any) => await sweepRestricted(ctx, await ctx.db.get(task._id), state, rows));
    expect(state).toBeNull();
  }
});

test("an answer that the issue left the project, from before the newest read that showed it unrestricted, takes no task out", async () => {
  const { w, a, row } = await held();
  const older = Date.now() + 1000;
  tick();
  await w.apply(a.source, open({ summary: "New title" }));
  await w.t.mutation((internal as any).kaneoWebhooks.markJiraGone, { source_id: a.source, issue_id: (await row()).external.id, project_id: (await row()).external.project_id, restricted_at: older });
  expect((await row()).external.restricted).toBeUndefined();
  expect((await row()).title).toBe("New title");
});

test("a push that found a level older than the newest unrestricted read takes the task out no more than a read does", async () => {
  const { w, a, task, row } = await held();
  const older = Date.now() + 1000;
  tick();
  await w.apply(a.source, open({ summary: "New title" }));
  expect(await w.t.mutation(internal.issuePush.levelFound, { task_id: task._id, restricted_at: older })).toBe(false);
  expect((await row()).external.restricted).toBeUndefined();
  expect((await row()).title).toBe("New title");
});

test("a push that found a level newer than every read takes the task out and drops what it was sending", async () => {
  const { w, a, task, row } = await held();
  await w.patch(task._id, { external: { ...(await row()).external, push_queued: ["title"], held_fields: ["description"] } });
  tick();
  expect(await w.t.mutation(internal.issuePush.levelFound, { task_id: task._id, restricted_at: Date.now() })).toBe(true);
  const ext = (await row()).external;
  expect([ext.restricted, ext.push_queued, ext.held_fields]).toEqual([true, undefined, undefined]);
  expect((await row()).title).not.toBe(SECRET);
});

test("a level read at the very time of the lift is old news, and one a moment later is news", () => {
  const ext = { lifted_at: 500, clear_at: 400 };
  expect(levelIsNews(ext, 500)).toBe(false);
  expect(levelIsNews(ext, 501)).toBe(true);
  // the newest unrestricted read decides the same way when it is the later one: a tie takes the task out
  expect(levelIsNews({ lifted_at: 100, clear_at: 700 }, 699)).toBe(false);
  expect(levelIsNews({ lifted_at: 100, clear_at: 700 }, 700)).toBe(true);
});
