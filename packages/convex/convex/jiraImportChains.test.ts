// A rate limit on an import: one waiting chain per source, a continuation that keeps its page, and a window counted again from the first page (issue-sync.md S6, S14).
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { fakeJira, issue } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { tick } from "./jiraLift.testkit";
import { finishPull } from "./lib/issueImport";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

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

test("a reconcile a rate limit stopped on its first page still reads what changed since the last sync", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  const T0 = Date.parse("2026-12-10T12:00:00Z");
  await w.patch(a.source, { last_synced_at: T0 });
  let limit = true;
  windowed([issue({}, { updated: jt(T0 + 60_000) })], () => limit, "600");
  setSystemTime(T0 + 15 * 60_000);
  await holding(async () => { await w.t.action(internal.issueSync.reconcileSources, {}); });
  limit = false;
  setSystemTime(T0 + 25 * 60_000 + 1000);
  const [job] = await importJobs(w);
  await w.t.action(internal.issueSync.importSource, job.args[0]);
  // stamped as synced
  expect((await w.src(a.source)).last_synced_at).toBe(T0 + 25 * 60_000 + 1000);
  setSystemTime(T0 + 30 * 60_000);
  await w.t.action(internal.issueSync.reconcileSources, {});
  expect((await w.tasks()).map((t: any) => t.external.identifier)).toEqual(["ENG-7"]);
});

test("one source has one waiting import however many reconciles meet the limit", async () => {
  const w = await world();
  await w.mk("alpha");
  windowed([issue()], () => true, "7200");
  setSystemTime(NOW);
  await holding(async () => { for (let i = 0; i < 6; i++) { await w.t.action(internal.issueSync.reconcileSources, {}); tick(15 * 60_000); } });
  expect(await importJobs(w)).toHaveLength(1);
});

test("a source paused while its import waits is not read when the wait is over", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  let limit = true;
  windowed([issue()], () => limit, "1800");
  await holding(async () => { await w.t.action(internal.issueSync.importSource, { source_id: a.source }); });
  await w.patch(a.source, { status: "paused" });
  limit = false;
  await w.t.action(internal.issueSync.importSource, (await importJobs(w))[0].args[0]);
  expect(await w.tasks()).toHaveLength(0);
});

test("a continuation whose own first request meets the limit keeps its page", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  windowed([issue()], () => true, "120", () => true);
  await holding(async () => { await w.t.action(internal.issueSync.importSource, { source_id: a.source, after: "p37", limited: 1 }); });
  expect((await importJobs(w)).map((x: any) => x.args[0].after)).toEqual(["p37"]);
});

test("a sync pressed while the import waits starts no second chain", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  let limit = true;
  const jira = windowed([issue()], () => limit, "1800");
  await holding(async () => { await w.t.action(internal.issueSync.importSource, { source_id: a.source }); });
  expect((await w.src(a.source)).import_wait).toMatchObject({ chain: expect.any(String) });
  const calls = jira.calls.length;
  tick(60_000);
  await holding(async () => { expect(await w.t.action(internal.issueSync.importSource, { source_id: a.source })).toEqual({ applied: 0 }); });
  expect(jira.calls.length).toBe(calls);
  expect(await importJobs(w)).toHaveLength(1);
  limit = false;
  tick(30 * 60_000);
  await w.t.action(internal.issueSync.importSource, (await importJobs(w))[0].args[0]);
  expect((await w.src(a.source)).import_wait).toBeUndefined();
  expect(await w.tasks()).toHaveLength(1);
});

test("a continuation that is not the source's current chain stops without a read", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  const jira = windowed([issue()], () => false, "60");
  await w.patch(a.source, { import_wait: { chain: "current", until: Date.now() + 60_000 } });
  expect(await w.t.action(internal.issueSync.importSource, { source_id: a.source, after: "t1", chain: "old" })).toEqual({ applied: 0 });
  expect(jira.calls).toHaveLength(0);
  expect(await w.tasks()).toHaveLength(0);
});

test("a chain that died does not hold the source for ever", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  windowed([issue()], () => false, "60");
  await w.patch(a.source, { import_wait: { chain: "dead", until: Date.now() - 2 * 60 * 60_000 } });
  await w.t.action(internal.issueSync.reconcileSources, {});
  expect(await w.tasks()).toHaveLength(1);
  expect((await w.src(a.source)).import_wait).toBeUndefined();
});

test("a reconcile leaves a source whose chain waits alone", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  const jira = windowed([issue()], () => false, "60");
  await w.patch(a.source, { import_wait: { chain: "current", until: Date.now() + 600_000 } });
  await w.t.action(internal.issueSync.reconcileSources, {});
  expect(jira.calls).toHaveLength(0);
});

test("pausing the source ends its waiting chain, and resuming it starts a fresh one", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  let limit = true;
  const jira = windowed([issue()], () => limit, "1800");
  await holding(async () => { await w.t.action(internal.issueSync.importSource, { source_id: a.source }); });
  const as = w.t.withIdentity({ subject: `${a.user}|s` });
  await as.mutation("issueSync:updateSource" as any, { id: a.source, status: "paused" });
  expect((await w.src(a.source)).import_wait).toBeUndefined();
  limit = false;
  const calls = jira.calls.length;
  tick(31 * 60_000);
  expect(await w.t.action(internal.issueSync.importSource, (await importJobs(w))[0].args[0])).toEqual({ applied: 0 });
  expect(jira.calls.length).toBe(calls);
  await as.mutation("issueSync:updateSource" as any, { id: a.source, status: "active" });
  await w.t.action(internal.issueSync.importSource, { source_id: a.source });
  expect(await w.tasks()).toHaveLength(1);
});

test("a run that meets the limit while another chain waits is the duplicate: it schedules nothing and leaves the record as it is", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  await w.patch(a.source, { import_wait: { chain: "first", until: Date.now() + 600_000 } });
  await holding(async () => {
    await w.t.action(async (ctx: any) => { await finishPull(ctx, a.source, undefined, { after: "t1" }, 0, undefined, { wait: 600_000, stalled: 1 }); });
  });
  expect(await importJobs(w)).toHaveLength(0);
  expect((await w.src(a.source)).import_wait.chain).toBe("first");
  // Its own chain, meeting the limit again, goes on.
  await holding(async () => {
    await w.t.action(async (ctx: any) => { await finishPull(ctx, a.source, undefined, { after: "t1" }, 0, undefined, { chain: "first", wait: 600_000, stalled: 2 }); });
  });
  expect((await importJobs(w)).map((x: any) => x.args[0].chain)).toEqual(["first"]);
});
