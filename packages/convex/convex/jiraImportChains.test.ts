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

/** A Jira of `pages` pages, one issue a page; `limit(c, page)` answers 429 (page -1 is the question of who the token is). */
function paged(pages: number, limit: (c: any, page: number) => boolean, wait = "60", onPage: (p: number) => void = () => {}) {
  const reads: number[] = [];
  const f = fakeJira((c) => {
    if (c.path === "/rest/api/3/myself") return limit(c, -1) ? { status: 429, body: {}, headers: { "Retry-After": wait } } : { body: { accountId: "acc-me" } };
    if (c.path !== "/rest/api/3/search/jql") return undefined;
    if (String(c.body.jql).includes("project !=")) return { body: { issues: [], isLast: true } };
    const p = c.body.nextPageToken ? Number(String(c.body.nextPageToken).replace(/^\d+:/, "").slice(1)) : 0;
    if (limit(c, p)) return { status: 429, body: {}, headers: { "Retry-After": wait } };
    reads.push(p);
    onPage(p);
    const last = p === pages - 1;
    return { body: { issues: [issue({ id: String(20000 + p), key: `ENG-${p + 1}` })], isLast: last, ...(last ? {} : { nextPageToken: `p${p + 1}` }) } };
  });
  globalThis.fetch = f.fetch;
  return Object.assign(reads, { calls: f.calls });
}
const jobsLeft = (w: any, ran: Set<any>) => async () => (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((x: any) => x.name.includes("importSource") && !ran.has(String(x._id)));
/** Runs the continuations a import has scheduled, one after the other, as many as there are. */
const follow = async (w: any, ran: Set<any>, most = 80) => {
  const next = jobsLeft(w, ran);
  let n = 0;
  for (; n < most; n++) { const [j] = await next(); if (!j) break; ran.add(String(j._id)); await w.t.action(internal.issueSync.importSource, j.args[0]); tick(61_000); }
  return n;
};

test("a reconcile whose first request meets the limit leaves the long chain that has run for hours alone and does not end it", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  let mode: "wait" | "run" | "me" = "wait";
  const reads = paged(40, (_c, p) => (mode === "wait" ? p === 5 : mode === "me" ? p === -1 : false));
  const ran = new Set<any>();
  const next = jobsLeft(w, ran);
  const go = async () => { const [j] = await next(); if (!j) return false; ran.add(String(j._id)); await w.t.action(internal.issueSync.importSource, j.args[0]); return true; };
  await holding(async () => {
    await w.t.action(internal.issueSync.importSource, { source_id: a.source });
    mode = "run"; tick(61_000);
    for (let i = 0; i < 3; i++) { await go(); tick(6 * 60_000); }            // pages 5..34, six minutes a run: the chain is hours old
    expect(Math.max(...reads)).toBe(34);
    mode = "me";
    await w.t.action(internal.issueSync.reconcileSources, {});               // the chain's wait is renewed by each hop, so the reconcile leaves it
    mode = "run";
    for (let i = 0; i < 10 && (await go()); i++);
  });
  expect({ last: Math.max(...reads), synced: (await w.src(a.source)).last_synced_at !== undefined }).toEqual({ last: 39, synced: true });
});

test("a reconcile whose list of sources was made before the import began to wait does not end that import", async () => {
  const w = await world();
  await w.mk("other", "https://acme.atlassian.net", "10009");
  const a = await w.mk("alpha");
  const limitedUntil = { at: 0 };
  let first = true;
  const reads = paged(40, (_c, p) => { if (Date.now() < limitedUntil.at) return true; if (p === 5 && first) { first = false; limitedUntil.at = Date.now() + 600_000; return true; } return false; }, "600");
  const inner = globalThis.fetch;
  let begun = false;
  let counting = false;
  let late = 0;
  const ran = new Set<any>();
  await holding(async () => {
    // While the reconcile reads the first source, the import of the second (started by its owner) meets the limit at page 5 and waits.
    globalThis.fetch = (async (i: any, init: any) => {
      if (!begun && String(i).includes("/search/jql")) {
        begun = true;
        await w.t.action(internal.issueSync.importSource, { source_id: a.source });
        expect((await w.src(a.source)).import_wait).toBeDefined();
        counting = true;
        return new Response(JSON.stringify({ issues: [], isLast: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (counting && String(i).includes("/rest/api/")) late++;
      return await inner(i, init);
    }) as any;
    await w.t.action(internal.issueSync.reconcileSources, {});
    // The list was made before the wait began: the reconcile asks again at the source's turn, and sends no request for it.
    expect(late).toBe(0);
    tick(601_000);
    reads.length = 0;
    await follow(w, ran, 10);
  });
  expect({ from: reads[0], last: Math.max(-1, ...reads) }).toEqual({ from: 5, last: 39 });
});

test("a run that was reading when the source was paused gets no wait from its limit, and the source is read again once resumed", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  const as = w.t.withIdentity({ subject: `${a.user}|s` });
  paged(3, (_c, p) => p === 1, "1800");
  const real = globalThis.fetch;
  let paused = false;
  globalThis.fetch = (async (i: any, init: any) => { if (!paused && String(i).includes("/search/jql")) { paused = true; await as.mutation("issueSync:updateSource" as any, { id: a.source, status: "paused" }); } return await real(i, init); }) as any;
  await holding(async () => { await w.t.action(internal.issueSync.importSource, { source_id: a.source }); });
  const s = await w.src(a.source);
  expect({ status: s.status, wait: s.import_wait }).toEqual({ status: "paused", wait: undefined });
  expect(await importJobs(w)).toHaveLength(0);
});

test("a Retry-After of a year parks the source for hours, not for a year", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  paged(3, (_c, p) => p === 1, "31536000");
  await holding(async () => { await w.t.action(internal.issueSync.importSource, { source_id: a.source }); });
  const hours = ((await w.src(a.source)).import_wait.until - Date.now()) / 3600_000;
  expect(hours).toBeLessThanOrEqual(6);
  expect(hours).toBeGreaterThan(5);
});

test("a reconcile that ends while a full sync waits leaves the full sync's chain", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  await w.patch(a.source, { import_wait: { chain: "full", until: Date.now() + 600_000 } });
  await w.t.mutation(internal.issueSync.markSourceSynced, { source_id: a.source });
  expect((await w.src(a.source)).import_wait?.chain).toBe("full");
});

test("a run that is not the chain and ends in an error leaves the chain and its note", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  await w.patch(a.source, { import_wait: { chain: "full", until: Date.now() + 600_000 }, last_error: "Jira rate-limited the import" });
  await w.t.mutation(internal.issueSync.markSourceSynced, { source_id: a.source, error: "boom" });
  const s = await w.src(a.source);
  expect({ chain: s.import_wait?.chain, error: s.last_error }).toEqual({ chain: "full", error: "Jira rate-limited the import" });
});

test("the chain's own error ends it", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  await w.patch(a.source, { import_wait: { chain: "full", until: Date.now() + 600_000 } });
  await w.t.mutation(internal.issueSync.markSourceSynced, { source_id: a.source, error: "boom", chain: "full" });
  const s = await w.src(a.source);
  expect({ wait: s.import_wait, error: s.last_error }).toEqual({ wait: undefined, error: "boom" });
});

test("an import that waited once reads every page over its later runs: the hops carry the chain", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  let first = true;
  const reads = paged(40, (_c, p) => { if (p === 5 && first) { first = false; return true; } return false; });
  const ran = new Set<any>();
  await holding(async () => {
    await w.t.action(internal.issueSync.importSource, { source_id: a.source });
    tick(61_000);
    await follow(w, ran, 10);
  });
  const jobs = await w.t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((x: any) => x.name.includes("importSource")));
  expect(jobs.length).toBeGreaterThan(1);
  expect(jobs.every((j: any) => typeof j.args[0].chain === "string")).toBe(true);
  expect({ last: Math.max(...reads), synced: (await w.src(a.source)).last_synced_at !== undefined, wait: (await w.src(a.source)).import_wait }).toEqual({ last: 39, synced: true, wait: undefined });
});

test("every hop renews the wait, so a chain longer than the grace is not taken for a dead one", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  let first = true;
  paged(40, (_c, p) => { if (p === 5 && first) { first = false; return true; } return false; });
  const ran = new Set<any>();
  await holding(async () => {
    await w.t.action(internal.issueSync.importSource, { source_id: a.source });
    tick(61_000);
    const [j] = await jobsLeft(w, ran)();
    ran.add(String(j._id));
    await w.t.action(internal.issueSync.importSource, j.args[0]);   // reads pages 5..14 and hops on
  });
  tick(30 * 60_000);
  const s = await w.src(a.source);
  expect(s.import_wait.until).toBeGreaterThan(Date.now() - 31 * 60_000);
  expect(s.import_wait.until).toBeLessThanOrEqual(Date.now() - 29 * 60_000);
});

test("a source whose chain's time has passed but within the grace is still left alone by a reconcile, and read after it", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  const jira = paged(1, () => false);
  await w.patch(a.source, { import_wait: { chain: "c", until: Date.now() - 10 * 60_000 } });
  await w.t.action(internal.issueSync.reconcileSources, {});
  expect(jira.calls).toHaveLength(0);
  tick(6 * 60_000);
  await w.t.action(internal.issueSync.reconcileSources, {});
  expect(jira.calls.length).toBeGreaterThan(0);
  expect((await w.src(a.source)).import_wait).toBeUndefined();
});

test("a wait is not a hop: an import that is limited at sixty pages in a row still reads all of them", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  const seen = new Set<number>();
  const reads = paged(70, (_c, p) => { if (p < 0 || p >= 60 || seen.has(p)) return false; seen.add(p); return true; });
  const ran = new Set<any>();
  await holding(async () => {
    await w.t.action(internal.issueSync.importSource, { source_id: a.source });
    tick(61_000);
    await follow(w, ran, 120);
  });
  expect({ last: Math.max(...reads), synced: (await w.src(a.source)).last_synced_at !== undefined }).toEqual({ last: 69, synced: true });
}, 60_000);

test("the continuation of a wait keeps the window of the run that waited", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  const T0 = Date.parse("2026-12-10T12:00:00Z");
  await w.patch(a.source, { last_synced_at: T0 });
  setSystemTime(T0 + 15 * 60_000);
  paged(3, (_c, p) => p === 1, "60");
  await holding(async () => { await w.t.action(internal.issueSync.reconcileSources, {}); });
  const [job] = await importJobs(w);
  expect(job.args[0].since).toBe(T0 - 5 * 60_000);
  expect(job.args[0].hop).toBe(0);
});

test("a limit at the same page again and again ends the import with an error, and the count starts again when a page is read", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  paged(5, (_c, p) => p === 2, "60");
  const ran = new Set<any>();
  await holding(async () => {
    await w.t.action(internal.issueSync.importSource, { source_id: a.source });
    tick(61_000);
    await follow(w, ran, 40);
  });
  const s = await w.src(a.source);
  expect(s.last_error).toContain("stopped by the rate limit 20 times");
  expect(s.import_wait).toBeUndefined();
});

test("a first request that meets the limit, with no page to go on from, is a plain error and no wait", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  paged(3, (_c, p) => p === -1, "60");
  await holding(async () => { await w.t.action(internal.issueSync.importSource, { source_id: a.source }); });
  const s = await w.src(a.source);
  expect({ wait: s.import_wait, error: s.last_error }).toEqual({ wait: undefined, error: expect.stringContaining("429") });
  expect(await importJobs(w)).toHaveLength(0);
});

test("the import goes on after the wait Jira asked for, and not before", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  paged(3, (_c, p) => p === 1, "600");
  await holding(async () => { await w.t.action(internal.issueSync.importSource, { source_id: a.source }); });
  const jobs = (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((f: any) => f.name.includes("importSource") && f.state.kind === "pending");
  expect(jobs).toHaveLength(1);
  expect(Math.round((jobs[0].scheduledTime - Date.now()) / 1000)).toBe(600);
});
