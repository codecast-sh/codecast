// A push that fails half way: what landed is stamped and only the rest is retried (issue-sync.md S14).
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf, fakeJira } from "./lib/issueProviders/jira.testkit";
import { KEY, jt } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { LEVEL, SECRET, deliver, edit, held, jira, open, push, secret, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });


test("a push whose status move is rate limited after the title landed stamps the title, so the next edit of it is the person's and goes out", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  const real = globalThis.fetch;
  let limit = true;
  globalThis.fetch = ((i: any, init: any) => init?.method === "POST" && String(i).endsWith("/transitions") && limit
    ? Promise.resolve(new Response("{}", { status: 429, headers: { "retry-after": "60" } })) : real(i, init)) as any;
  await edit(w, a, task._id, "title", "First edit");
  await edit(w, a, task._id, "status", "in_progress");
  await holding(async () => { await push(w, task._id, ["title", "status"]); });
  expect(j.f.summary).toBe("First edit");
  // The retry carries only what did not land: the title is not sent again.
  expect((await w.scheduled()).filter((x) => x.name.includes("pushTask") && x.args[0].attempt).map((x) => x.args[0].fields)).toEqual([["status"]]);
  tick(5000);
  limit = false;
  await edit(w, a, task._id, "title", "Second edit");
  await push(w, task._id, ["title"]);
  // the retry of the first push
  const retry = (await w.scheduled()).filter((x) => x.name.includes("pushTask") && x.args[0].attempt);
  if (retry[0]) { tick(60_000); await w.t.action(internal.issueSync.pushTask, retry[0].args[0]); }
  tick(15 * 60_000);
  await deliver(w, a);
  expect([(await row()).title, j.f.summary]).toEqual(["Second edit", "Second edit"]);
});

test("the same when Jira refuses the move with a 400", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  const real = globalThis.fetch;
  globalThis.fetch = ((i: any, init: any) => init?.method === "POST" && String(i).endsWith("/transitions")
    ? Promise.resolve(new Response(JSON.stringify({ errorMessages: ["A validator refused it"] }), { status: 400 })) : real(i, init)) as any;
  await edit(w, a, task._id, "title", "First edit");
  await edit(w, a, task._id, "status", "in_progress");
  await push(w, task._id, ["title", "status"]);
  tick(5 * 60_000);
  await edit(w, a, task._id, "title", "Second edit");
  await push(w, task._id, ["title"]);
  tick(5 * 60_000);
  await deliver(w, a);
  expect([(await row()).title, j.f.summary]).toEqual(["Second edit", "Second edit"]);
});

test("a read fetched between the title write and the assignee write does not undo the assignee", async () => {
  const { w, a, task, row } = await held();
  const bob = await w.person(a, "Bob", "bob@example.com");
  tick();
  jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  const inner = globalThis.fetch;
  globalThis.fetch = ((i: any, init: any) => {
    const u = String(i);
    if (u.includes("/user/assignable/search")) { setSystemTime(Date.now() + 1000); return Promise.resolve(new Response(JSON.stringify([{ accountId: "acc-bob", emailAddress: "bob@example.com" }]), { status: 200 })); }
    if (u.endsWith("/assignee")) return Promise.resolve(new Response(null, { status: 204 }));
    return inner(i, init);
  }) as any;
  const began = Date.now();
  await edit(w, a, task._id, "title", "Typed here");
  await edit(w, a, task._id, "assignee", String(bob));
  await push(w, task._id, ["title", "assignee"]);
  expect((await row()).external.seen.assignee).toBe("acc-bob");
  await w.apply(a.source, open({ summary: "Typed here", assignee: null, updated: jt(began) }));
  expect((await row()).assignee).toBe(String(bob));
});

/** A Jira whose search honours `updated >= "-Nm"` at the time it is asked. */
function windowed(issues: any[], limited: () => boolean, wait: string, me: () => boolean = () => false) {
  const f = fakeJira((c) => {
    if (c.path === "/rest/api/3/myself") return me() ? { status: 429, body: {}, headers: { "Retry-After": wait } } : { body: { accountId: "acc-me" } };
    if (c.path !== "/rest/api/3/search/jql") return undefined;
    if (String(c.body.jql).includes("project !=")) return { body: { issues: [], isLast: true } };
    if (limited()) return { status: 429, body: {}, headers: { "Retry-After": wait } };
    const m = /-(\d+)m/.exec(c.body.jql);
    const from = m ? Date.now() - Number(m[1]) * 60_000 : 0;
    return { body: { issues: issues.filter((i) => Date.parse(i.fields.updated.replace("+0000", "Z")) >= from), isLast: true } };
  });
  globalThis.fetch = f.fetch;
  return f;
}
const importJobs = async (w: any) => (await w.scheduled()).filter((x: any) => x.name.includes("importSource"));

test("a push that crosses the level between its first look and its lease takes no lease and keeps nothing for the lift", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  await edit(w, a, task._id, "description", "Typed here");
  // The restriction lands after the push looked at the task and before it took the lease.
  await w.t.action(async (ctx: any) => {
    const { pushInOrder } = await import("./issuePush");
    await ctx.runQuery(internal.issueSync.taskPushContext, { task_id: task._id });
    await w.apply(a.source, secret());
    await pushInOrder(ctx, { task_id: task._id, fields: ["description"] }, (async () => ({})) as any);
  }).catch(async (e: any) => { throw e; });
  const ext = (await row()).external;
  expect([ext.held_fields, ext.push_lease, ext.push_queued]).toEqual([undefined, undefined, undefined]);
  expect(j.puts).toEqual([]);
  void LEVEL;
});
