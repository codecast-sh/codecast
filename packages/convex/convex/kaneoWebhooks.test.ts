// A Kaneo delivery is a nudge: the handler reads the task again through the source's own connection and applies what Kaneo
// holds now. Nothing is written without a read, a task another source holds is never touched, each source has its own signing
// secret, and no secret reaches a stored error, a log line or the answer (issue-sync.md S13).
import { LAZY_ROUTE_GROUPS } from "./lib/httpLazyGroups";
import { connectionDec, connectionEnc } from "./credentials.testkit";
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import { createHmac } from "node:crypto";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { serializeEndpoint } from "./lib/issueEndpoint";
import crons from "./crons";
import { PRUNE_ROWS } from "./kaneoWebhooks";
import { kaneoWebhook } from "./lib/kaneoHttp";
import { kaneoAdapter } from "./lib/issueProviders/kaneo";
import { seenHash } from "./lib/issueProviders/kaneoMapping";
import { BASE, COLUMNS, CONN, SECRETS, TOKEN, fakeKaneo, task, type KaneoCall } from "./lib/issueProviders/kaneo.testkit";

const KEY = "test-connection-secrets-key";
const NOW = Date.parse("2026-10-13T12:00:00Z");
const realFetch = globalThis.fetch;
const realTimeout = globalThis.setTimeout;
// A burst of deliveries schedules one more read, 5 s later on the real clock. Left running, it reads through whichever
// test is on by then, so each test's timers end with it.
const timers: ReturnType<typeof setTimeout>[] = [];
const refs = () => (internal as any).kaneoWebhooks;
const SECRET = ["whk", "secret", "0042"].join("-");

beforeEach(() => {
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const timer = realTimeout(...args);
    timers.push(timer);
    return timer;
  }) as typeof setTimeout;
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
});
afterEach(() => {
  for (const timer of timers.splice(0)) clearTimeout(timer);
  globalThis.setTimeout = realTimeout;
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
  delete process.env.CONVEX_SITE_URL;
});

/** A workspace with a team connection to Kaneo and one synced project. */
async function world(sourceOver: Record<string, any> = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev", active_team_id: team } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" } as any);
    const project = await ctx.db.insert("projects", {
      user_id: user, team_id: team, workspace: `team:${team}`, short_id: "pj-1", title: "Kanban", status: "active",
    } as any);
    await ctx.db.insert("app_installations", {
      provider: "kaneo",
      team_id: team,
      connected_by: user,
      access_token_enc: await connectionEnc(TOKEN, KEY),
      endpoint_enc: await connectionEnc(serializeEndpoint(CONN.endpoint!), KEY),
      endpoint_has: { base_url: true, headers: true },
      config: {},
      granted_scopes: [],
      created_at: NOW,
      updated_at: NOW,
    } as any);
    const source = await ctx.db.insert("issue_sync_sources", {
      provider: "kaneo", kind: "kaneo_project", external_id: "proj_k1", external_key: "ws_1", name: "Kanban",
      project_id: project, user_id: user, team_id: team, workspace: `team:${team}`, status: "active",
      webhook_secret_enc: await connectionEnc(SECRET, KEY),
      auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
      ...sourceOver,
    } as any);
    return { team, user, project, source };
  });
  const tasks = () => t.run(async (ctx) => await ctx.db.query("tasks").collect());
  const sourceRow = () => t.run(async (ctx) => await ctx.db.get(ids.source));
  const feed = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => String(f.name).includes("externalEvents:record")).length);
  // The clock moves on after each delivery, past the window that makes a burst of them one read (claimDelivery).
  const deliver = async (event: string, task_id = "task_1", source_id: any = ids.source) => {
    const out = await t.action(refs().onKaneoDelivery, { source_id, event, task_id });
    setSystemTime(Date.now() + 10_000);
    return out;
  };
  const deliverNow = (event: string, task_id = "task_1", source_id: any = ids.source) => t.action(refs().onKaneoDelivery, { source_id, event, task_id });
  return { t, ids, tasks, sourceRow, feed, deliver, deliverNow };
}

/** Kaneo with one project, its columns and one task, answering every read the handler makes. */
function kaneo(opts: { task?: any; comments?: any[]; columns?: any[]; members?: any[]; fail?: (call: KaneoCall) => any } = {}) {
  const fallback = task();
  // What Kaneo holds is read from `opts` on each request, so a test can change it after a first read has been remembered.
  const fake = fakeKaneo((call) => {
    const failed = opts.fail?.(call);
    if (failed) return failed;
    const current = opts.task ?? fallback;
    if (call.path === "/api/task/task_1") return { body: current };
    if (/^\/api\/task\/task_\d+$/.test(call.path)) return { body: { ...current, id: call.path.split("/").pop() } };
    if (call.path === "/api/project/proj_k1") return { body: { id: "proj_k1", slug: "KAN", workspaceId: "ws_1" } };
    if (call.path === "/api/column/proj_k1") return { body: opts.columns ?? COLUMNS };
    if (call.path === "/api/workspace/ws_1/members") return { body: opts.members ?? [{ id: "u9", name: "Ada", email: "ada@acme.dev" }] };
    if (call.path === "/api/comment/task_1") return { body: opts.comments ?? [] };
    return undefined;
  });
  globalThis.fetch = fake.fetch;
  return fake;
}

const GONE = (call: KaneoCall) => (call.path === "/api/task/task_1" ? { status: 404, body: { message: "Task not found" } } : undefined);

describe("onKaneoDelivery", () => {
  test("a created task is read again from Kaneo and filed into the project", async () => {
    const w = await world();
    const fake = kaneo();
    expect(await w.deliver("task.created")).toEqual({ applied: true });
    const rows = await w.tasks();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Fix the sync", priority: "high", status: "open" });
    expect(rows[0].external).toMatchObject({ provider: "kaneo", id: "task_1", project_id: "proj_k1", team_id: "ws_1", team_key: "KAN", identifier: "KAN-7", source_id: w.ids.source });
    // Only reads, through the connection's own base URL and credential.
    expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
    expect(fake.calls.every((c) => c.headers.get("authorization") === `Bearer ${TOKEN}`)).toBe(true);
    expect((await w.sourceRow())?.last_webhook_at).toBeGreaterThan(0);
  });

  test("a read is stamped with the time it started, so a push that commits while it is in flight is not undone by the value it fetched", async () => {
    const w = await world();
    kaneo();
    await w.deliver("task.created");
    const row = (await w.tasks())[0];
    // The person moves the card in codecast. Kaneo still shows the old column when the read reaches it.
    await w.t.run(async (ctx) => { await ctx.db.patch(row._id, { status: "in_progress" }); });
    const start = Date.parse("2026-12-01T10:00:00Z");
    setSystemTime(start);
    const inner = kaneo().fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/api/task/task_1") {
        // The push lands after the read began and before the value is applied.
        setSystemTime(start + 5_000);
        await w.t.mutation(internal.issueSync.stampPushed, { task_id: row._id, fields: ["status"], seen: { status: "in-progress" } } as any);
      }
      return await inner(input, init);
    }) as typeof fetch;
    const before = await w.feed();
    expect(await w.deliver("task.status_changed")).toEqual({ applied: true });
    const after = (await w.tasks())[0];
    expect(after.status).toBe("in_progress");
    expect(after.external.seen.status).toBe("in-progress");
    expect(await w.feed()).toBe(before);
  });

  test("a status change applies what Kaneo holds now, not what the delivery said", async () => {
    const w = await world();
    kaneo();
    await w.deliver("task.created");
    kaneo({ task: task({ status: "done" }) });
    expect(await w.deliver("task.status_changed")).toEqual({ applied: true });
    const rows = await w.tasks();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("done");
  });

  test("the echo of our own push, and a replayed delivery, change nothing and fire nothing", async () => {
    const w = await world();
    kaneo();
    await w.deliver("task.created");
    const before = await w.feed();
    const row = (await w.tasks())[0];
    // A local edit of the title, pushed: what pushTask and stampPushed leave behind.
    await w.t.run(async (ctx) => { await ctx.db.patch(row._id, { title: "Edited here" }); });
    await w.t.mutation(internal.issueSync.stampPushed, { task_id: row._id, fields: ["title"], seen: { title: seenHash("Edited here") } } as any);
    kaneo({ task: task({ title: "Edited here" }) });
    for (let i = 0; i < 3; i++) expect(await w.deliver("task.title_changed")).toEqual({ applied: true });
    expect((await w.tasks())[0].title).toBe("Edited here");
    expect(await w.feed()).toBe(before);
  });

  test("a comment event reads the thread and files the comments", async () => {
    const w = await world();
    kaneo();
    await w.deliver("task.created");
    const fake = kaneo({ comments: [{ id: "c1", taskId: "task_1", content: "Looks right", userId: "u9", createdAt: "2026-09-02T10:00:00.000Z" }] });
    expect(await w.deliver("task.comment_created")).toEqual({ applied: true });
    expect(fake.calls.some((c) => c.path === "/api/comment/task_1")).toBe(true);
    const comments = await w.t.run(async (ctx) => await ctx.db.query("task_comments").collect());
    expect(comments.map((c: any) => c.text ?? c.content)).toContain("Looks right");
  });
});

describe("a burst of deliveries", () => {
  const gets = (fake: { calls: KaneoCall[] }, path: string) => fake.calls.filter((c) => c.method === "GET" && c.path === path).length;
  const scheduled = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => String(f.name).includes("kaneoWebhooks:onKaneoDelivery")));

  test("a bulk edit of many tasks reads the project, its columns and its members once, not once per task", async () => {
    const w = await world();
    const fake = kaneo();
    // One delivery per task, all inside one window.
    for (let i = 0; i < 25; i++) await w.deliverNow("task.created", `task_${i + 1}`);
    expect(gets(fake, "/api/project/proj_k1")).toBe(1);
    expect(gets(fake, "/api/column/proj_k1")).toBe(1);
    expect(gets(fake, "/api/workspace/ws_1/members")).toBe(1);
    // Each delivery is its own task's read, and that is all it asks Kaneo for.
    expect(fake.calls.filter((c) => c.path.startsWith("/api/task/")).length).toBe(25);
    expect(fake.calls.length).toBeLessThan(25 + 5);
  }, 20_000); // 25 deliveries in a row: well under a second alone, slow on a loaded runner

  test("what was read is read again after a minute", async () => {
    const w = await world();
    const fake = kaneo();
    await w.deliver("task.created");
    setSystemTime(Date.now() + 61_000);
    await w.deliver("task.title_changed");
    expect(gets(fake, "/api/project/proj_k1")).toBe(2);
  });

  test("a replayed delivery is one read now and one more when the window ends, however many arrive", async () => {
    const w = await world();
    const fake = kaneo();
    expect(await w.deliverNow("task.title_changed")).toEqual({ applied: true });
    for (let i = 0; i < 9; i++) expect(await w.deliverNow("task.title_changed")).toEqual({ skipped: "coalesced" });
    expect(gets(fake, "/api/task/task_1")).toBe(1);
    const trailing = await scheduled(w);
    expect(trailing).toHaveLength(1);
    expect((trailing[0] as any).args[0]).toMatchObject({ event: "task.title_changed", task_id: "task_1" });
  });

  test("the read after the window sees what changed inside it, so the last change is never missed", async () => {
    const w = await world();
    kaneo({ task: task({ title: "First" }) });
    await w.deliverNow("task.title_changed");
    kaneo({ task: task({ title: "Second" }) });
    expect(await w.deliverNow("task.title_changed")).toEqual({ skipped: "coalesced" });
    expect((await w.tasks())[0].title).toBe("First");
    // The scheduled read runs when the window has ended.
    setSystemTime(Date.now() + 6_000);
    expect(await w.deliverNow("task.title_changed")).toEqual({ applied: true });
    expect((await w.tasks())[0].title).toBe("Second");
  });

  test("a coalesced delivery writes nothing, and a comment delivery is counted apart from the edits beside it", async () => {
    const w = await world();
    kaneo();
    await w.deliverNow("task.title_changed");
    await w.deliverNow("task.title_changed");
    const before = (await w.sourceRow())?.updated_at;
    await w.deliverNow("task.title_changed");
    expect((await w.sourceRow())?.updated_at).toBe(before);
    expect(await w.deliverNow("task.comment_created")).toEqual({ applied: true });
  });

  test("a burst of any size is one small row per task, and the source's own row is written once a minute at most", async () => {
    const w = await world();
    const claim = (i: number) => w.t.mutation(refs().claimDelivery, { source_id: w.ids.source, event: "task.created", task_id: `task_${i}` });
    // Kaneo may send a thousand events at once (a bulk import): a map on the source held to 1024 entries and threw.
    expect(await claim(0)).toBe("read");
    const stamped = (await w.sourceRow())?.updated_at;
    for (let i = 1; i < 1100; i++) expect(await claim(i)).toBe("read");
    const rows = await w.t.run(async (ctx) => await ctx.db.query("kaneo_deliveries").collect());
    expect(rows).toHaveLength(1100);
    expect(rows.every((r: any) => r.source_id === w.ids.source && r.trailing === false)).toBe(true);
    expect((await w.sourceRow())?.updated_at).toBe(stamped);
    expect("recent_reads" in ((await w.sourceRow()) as any)).toBe(false);
    // A second delivery of one of them is coalesced and writes its own row only.
    expect(await claim(7)).toBe("coalesced");
    expect((await w.sourceRow())?.updated_at).toBe(stamped);
  });

  const prunes = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => String(f.name).includes("pruneDeliveries")));
  const rowCount = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) => (await ctx.db.query("kaneo_deliveries").collect()).length);

  test("rows past their window are deleted by the clean-up, and a run that finds fewer than a page schedules no other", async () => {
    const w = await world();
    kaneo();
    for (let i = 0; i < 5; i++) await w.deliverNow("task.created", `task_${i + 1}`);
    expect(await rowCount(w)).toBe(5);
    await w.t.mutation(refs().pruneDeliveries, {});
    expect(await rowCount(w)).toBe(5);
    setSystemTime(Date.now() + 6_000);
    await w.t.mutation(refs().pruneDeliveries, {});
    expect(await rowCount(w)).toBe(0);
    expect(await prunes(w)).toEqual([]);
  });

  test("a backlog of more than a page is worked off a page at a time, and the chain ends with it", async () => {
    const w = await world();
    const start = Date.now();
    await w.t.run(async (ctx) => {
      for (let i = 0; i < PRUNE_ROWS + 5; i++) await ctx.db.insert("kaneo_deliveries", { source_id: w.ids.source, key: `t:old_${i}`, at: start - 60_000, trailing: false });
    });
    await w.t.mutation(refs().pruneDeliveries, {});
    expect(await rowCount(w)).toBe(5);
    expect(await prunes(w)).toHaveLength(1);
    await w.t.mutation(refs().pruneDeliveries, {});
    expect(await rowCount(w)).toBe(0);
    expect(await prunes(w)).toHaveLength(1);
  });

  test("steady traffic for minutes starts no clean-up chain, and the clean-up the cron runs keeps the table to the window", async () => {
    const w = await world();
    const start = Date.now();
    let seen = 0;
    // A delivery every 3 seconds for ten minutes, one task each, with the cron's run every five.
    for (let n = 0; n < 200; n++) {
      setSystemTime(start + n * 3_000);
      await w.t.mutation(refs().claimDelivery, { source_id: w.ids.source, event: "task.created", task_id: `task_${n}` });
      if ((n + 1) % 100 === 0) {
        setSystemTime(start + n * 3_000 + 1_000);
        await w.t.mutation(refs().pruneDeliveries, {});
        seen = await rowCount(w);
        expect(seen).toBeLessThanOrEqual(2);
      }
    }
    expect(await prunes(w)).toEqual([]);
  });

  test("the clean-up is a cron, every few minutes", () => {
    const jobs = Object.values((crons as any).crons) as any[];
    const job = jobs.find((j) => JSON.stringify(j.functionSpec ?? j).includes("pruneDeliveries"));
    expect(job).toBeDefined();
    expect(job.schedule).toEqual({ type: "interval", minutes: 5 });
  });
});

describe("a task read that is not a task", () => {
  const cases: Array<[string, { status: number; text: string }]> = [
    ["an empty body", { status: 200, text: "" }],
    ["null", { status: 200, text: "null" }],
    ["an object with no id", { status: 200, text: "{}" }],
    ["a list", { status: 200, text: "[]" }],
  ];
  for (const [name, answer] of cases) {
    test(`${name} marks nothing gone and changes nothing, and the delivery says why`, async () => {
      const w = await world();
      kaneo();
      await w.deliver("task.created");
      const before = (await w.tasks())[0];
      kaneo({ fail: (call) => (call.path === "/api/task/task_1" ? answer : undefined) });
      const out = await w.deliver("task.deleted");
      expect(out.error).toBeDefined();
      const after = (await w.tasks())[0];
      expect(after.status).toBe(before.status);
      expect(after.external.gone).toBeUndefined();
      expect(after.updated_at).toBe(before.updated_at);
    });
  }
});

describe("a column or a member made a moment ago", () => {
  const gets = (fake: { calls: KaneoCall[] }, path: string) => fake.calls.filter((c) => c.method === "GET" && c.path === path).length;

  test("a status Kaneo has since given a column is mapped by that column, and what is recorded as seen is its slug", async () => {
    const w = await world();
    const live: any = {};
    const fake = kaneo(live);
    await w.deliver("task.created");
    // A column named Done, with a slug the heuristics cannot read, made inside the minute the columns are kept for.
    live.columns = [...COLUMNS, { id: "c9", slug: "lane-9", name: "Done", position: 5, isFinal: true }];
    live.task = task({ status: "lane-9" });
    await w.deliver("task.status_changed");
    const row = (await w.tasks())[0];
    expect(row.status).toBe("done");
    expect(row.external.seen.status).toBe("lane-9");
    expect(gets(fake, "/api/column/proj_k1")).toBe(2);
  });

  test("an assignee who joined since is matched by email, not left as an id", async () => {
    const w = await world();
    const live: any = {};
    const fake = kaneo(live);
    await w.deliver("task.created");
    live.members = [{ id: "u9", name: "Ada", email: "ada@acme.dev" }, { id: "u_new", name: "Ana", email: "ana@acme.dev" }];
    live.task = task({ userId: "u_new" });
    await w.deliver("task.assignee_changed");
    expect(String((await w.tasks())[0].assignee)).toBe(String(w.ids.user));
    expect(gets(fake, "/api/workspace/ws_1/members")).toBe(2);
  });

  test("an assignee the members do not list is looked for again once a minute, not on every read", async () => {
    const w = await world();
    const fake = kaneo({ task: task({ userId: "u_ghost" }) });
    for (let i = 1; i <= 3; i++) await w.deliverNow("task.created", `task_${i}`);
    // The held list, then one read again for the miss: a third read finds the miss already looked into.
    expect(gets(fake, "/api/workspace/ws_1/members")).toBe(2);
    setSystemTime(Date.now() + 61_000);
    await w.deliverNow("task.created", "task_4");
    expect(gets(fake, "/api/workspace/ws_1/members")).toBe(3);
  });

  test("a member the list holds without an email is no miss", async () => {
    const w = await world();
    const fake = kaneo({ task: task({ userId: "u_quiet" }), members: [{ id: "u_quiet", name: "Quiet" }] });
    for (let i = 1; i <= 3; i++) await w.deliverNow("task.created", `task_${i}`);
    expect(gets(fake, "/api/workspace/ws_1/members")).toBe(1);
  });

  test("a key that may not list members costs one failed request per read, not two", async () => {
    const w = await world();
    const fake = kaneo({ task: task({ userId: "u_x" }), fail: (call) => (call.path === "/api/workspace/ws_1/members" ? { status: 403, body: { message: "no" } } : undefined) });
    for (let i = 1; i <= 2; i++) expect(await w.deliverNow("task.created", `task_${i}`)).toEqual({ applied: true });
    expect(gets(fake, "/api/workspace/ws_1/members")).toBe(2);
  });

  test("a delivery that another read answers asks for no credential", async () => {
    const w = await world();
    kaneo();
    const connect = spyOn(kaneoAdapter, "connect");
    try {
      expect(await w.deliverNow("task.title_changed")).toEqual({ applied: true });
      for (let i = 0; i < 4; i++) expect(await w.deliverNow("task.title_changed")).toEqual({ skipped: "coalesced" });
      expect(connect).toHaveBeenCalledTimes(1);
    } finally {
      connect.mockRestore();
    }
  });

  test("a status the columns already held costs no second read of them", async () => {
    const w = await world();
    const fake = kaneo();
    await w.deliver("task.created");
    await w.deliver("task.status_changed");
    expect(gets(fake, "/api/column/proj_k1")).toBe(1);
  });
});

describe("a delivery writes only after a read", () => {
  test("a deleted task is gone only when Kaneo answers 404, and it is applied as dropped, from what we hold", async () => {
    const w = await world();
    kaneo();
    await w.deliver("task.created");
    kaneo({ fail: GONE });
    expect(await w.deliver("task.deleted")).toEqual({ applied: true });
    expect((await w.tasks())[0].status).toBe("dropped");
  });

  test("a delete event for a task Kaneo still has is no delete: the task is read and applied as it is", async () => {
    const w = await world();
    kaneo();
    await w.deliver("task.created");
    const fake = kaneo({ task: task({ title: "Still here" }) });
    expect(await w.deliver("task.deleted")).toEqual({ applied: true });
    expect(fake.calls.some((c) => c.path === "/api/task/task_1")).toBe(true);
    expect((await w.tasks())[0]).toMatchObject({ title: "Still here", status: "open" });
  });

  test("a task a read shows in another project has left this source, and one still here is read as usual", async () => {
    const w = await world();
    kaneo();
    await w.deliver("task.created");
    kaneo({ task: task({ projectId: "proj_other" }) });
    expect(await w.deliver("task.moved")).toEqual({ applied: true });
    expect((await w.tasks())[0].status).toBe("dropped");

    const w2 = await world();
    kaneo();
    await w2.deliver("task.created");
    kaneo({ task: task({ title: "Renamed" }) });
    expect(await w2.deliver("task.moved")).toEqual({ applied: true });
    expect((await w2.tasks())[0]).toMatchObject({ title: "Renamed", status: "open" });
    // A read that names no project at all is not a move.
    kaneo({ task: { ...task({ title: "No project" }), projectId: undefined } });
    expect(await w2.deliver("task.moved")).toEqual({ applied: true });
    expect((await w2.tasks())[0].status).toBe("open");
  });

  test("a read that fails (a 429, a 5xx, a timeout) leaves the task and its events alone, whatever the event says", async () => {
    const w = await world();
    kaneo();
    await w.deliver("task.created");
    const before = await w.feed();
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const failure of [{ status: 429, body: {}, headers: { "Retry-After": "30" } }, { status: 503, body: { message: "down" } }, { status: 500, text: "boom" }]) {
        kaneo({ fail: (call) => (call.path === "/api/task/task_1" ? failure : undefined) });
        for (const event of ["task.moved", "task.deleted", "task.status_changed"]) {
          const out = await w.deliver(event);
          expect(out.error, `${failure.status} ${event}`).toBeTruthy();
          expect(out.applied).toBeUndefined();
        }
      }
    } finally {
      log.mockRestore();
    }
    expect((await w.tasks())[0].status).toBe("open");
    expect(await w.feed()).toBe(before);
  });

  test("two teams that sync the same Kaneo project each have their own task: neither reads into, moves or fires the other's", async () => {
    const w = await world();
    kaneo();
    await w.deliver("task.created");
    // Another team's source for the same Kaneo id.
    const other = await w.t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "Other", created_at: NOW, invite_code: "other" } as any);
      await ctx.db.insert("team_memberships", { user_id: w.ids.user, team_id: team, role: "admin", joined_at: NOW } as any);
      await ctx.db.insert("app_installations", {
        provider: "kaneo", team_id: team, connected_by: w.ids.user,
        access_token_enc: await connectionEnc(TOKEN, KEY),
        endpoint_enc: await connectionEnc(serializeEndpoint(CONN.endpoint!), KEY),
        endpoint_has: { base_url: true, headers: true }, config: {}, granted_scopes: [], created_at: NOW, updated_at: NOW,
      } as any);
      return await ctx.db.insert("issue_sync_sources", {
      provider: "kaneo", kind: "kaneo_project", external_id: "proj_k1", external_key: "ws_1", name: "Other",
      project_id: w.ids.project, user_id: w.ids.user, team_id: team, workspace: `team:${team}`, status: "active",
      auto_spawn: true, push_new_tasks: false, created_at: NOW, updated_at: NOW,
      } as any);
    });
    const before = await w.feed();
    for (const [event, setup, answer] of [["task.deleted", GONE, { skipped: "no_task" }], ["task.moved", undefined, { skipped: "no_task" }]] as const) {
      kaneo({ task: task({ title: "Taken over", projectId: event === "task.moved" ? "proj_other" : "proj_k1" }), ...(setup ? { fail: setup } : {}) });
      expect(await w.deliver(event, "task_1", other), event).toEqual(answer);
    }
    expect(await w.tasks()).toHaveLength(1);
    expect(await w.feed()).toBe(before);
    kaneo({ task: task({ title: "Theirs" }) });
    expect(await w.deliver("task.title_changed", "task_1", other)).toEqual({ applied: true });
    const rows = await w.tasks();
    expect(rows.map((r: any) => r.title).sort()).toEqual(["Fix the sync", "Theirs"]);
    const row = rows.find((r: any) => r.title === "Fix the sync")!;
    expect(row.status).toBe("open");
    expect(row.title).toBe("Fix the sync");
    expect(row.external.source_id).toBe(w.ids.source);
  });

  test("a deleted task we never held is skipped", async () => {
    const w = await world();
    kaneo({ fail: GONE });
    expect(await w.deliver("task.deleted")).toEqual({ skipped: "no_task" });
  });
});

describe("what a delivery skips", () => {
  test("an event we do not sync, an unknown source and a paused source do nothing and call nothing", async () => {
    const w = await world();
    const fake = kaneo();
    expect(await w.deliver("task.reminder_sent")).toEqual({ skipped: "unhandled_event" });
    const paused = await world({ status: "paused" });
    expect(await paused.deliver("task.created")).toEqual({ skipped: "source_paused" });
    const gone = await world();
    await gone.t.run(async (ctx) => { await ctx.db.delete(gone.ids.source); });
    expect(await gone.deliver("task.created")).toEqual({ skipped: "no_source" });
    expect(fake.calls).toEqual([]);
    expect(await w.tasks()).toEqual([]);
  });

  test("a source with no connection is skipped", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      for (const row of await ctx.db.query("app_installations").collect()) await ctx.db.delete(row._id);
    });
    kaneo();
    expect(await w.deliver("task.created")).toEqual({ skipped: "no_connection" });
  });

  test("a failing read answers an error that names no secret, logs none and stores none", async () => {
    const w = await world();
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      kaneo({ fail: (call) => (call.path === "/api/task/task_1" ? { status: 502, text: `bad gateway at ${BASE} for ${TOKEN}` } : undefined) });
      const out = await w.deliver("task.created");
      expect(out.error).toBeTruthy();
      const seen = JSON.stringify([out, log.mock.calls, await w.tasks(), await w.sourceRow()]);
      for (const secret of SECRETS) expect(seen).not.toContain(secret);
      expect(await w.tasks()).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  test("an address inside our network is refused by the guard, with no call and no secret in the answer", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      const row = (await ctx.db.query("app_installations").collect())[0];
      await ctx.db.patch(row._id, { endpoint_enc: await connectionEnc(serializeEndpoint({ base_url: "https://127.0.0.1", headers: CONN.endpoint!.headers }), KEY) });
    });
    const fake = kaneo();
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const out = await w.deliver("task.created");
      expect(out.error).toBeTruthy();
      expect(fake.calls).toEqual([]);
      const seen = JSON.stringify([out, log.mock.calls]);
      for (const secret of SECRETS) expect(seen).not.toContain(secret);
    } finally {
      log.mockRestore();
    }
  });
});

describe("the delivery route", () => {
  const body = JSON.stringify({ event: "task.created", project: { id: "proj_k1", name: "Kanban" }, task: { id: "task_1", title: "Secret title", description: "do not forward" } });
  const sign = (raw: string, secret = SECRET) => createHmac("sha256", secret).update(raw).digest("hex");

  /** The handler as the router calls it, with the real queries behind it. */
  async function call(w: Awaited<ReturnType<typeof world>>, raw: string, headers: Record<string, string>, source: string | null = String(w.ids.source)) {
    const scheduled: Array<{ args: any }> = [];
    const ctx = {
      runQuery: (fn: any, args: any) => w.t.query(fn, args),
      scheduler: { runAfter: async (_ms: number, _fn: unknown, args: any) => void scheduled.push({ args }) },
    };
    const url = `https://codecast.example/api/webhooks/kaneo${source === null ? "" : `?source=${encodeURIComponent(source)}`}`;
    const response: Response = await (kaneoWebhook as any)._handler(ctx, new Request(url, { method: "POST", body: raw, headers }));
    return { response, scheduled };
  }

  test("a delivery signed with the source's own secret schedules the handler with the source, the event and the task, and nothing else", async () => {
    const w = await world();
    const { response, scheduled } = await call(w, body, { "X-Kaneo-Signature": sign(body) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(scheduled).toEqual([{ args: { source_id: w.ids.source, event: "task.created", task_id: "task_1" } }]);
    expect(JSON.stringify(scheduled)).not.toContain("Secret title");
  });

  test("another source's secret, a wrong one, none and a changed body are all refused alike, and nothing is scheduled", async () => {
    const w = await world();
    const otherSecret = ["other", "secret", "77"].join("-");
    for (const headers of [{}, { "X-Kaneo-Signature": sign(body, otherSecret) }, { "X-Kaneo-Signature": sign(body + " ") }]) {
      const { response, scheduled } = await call(w, body, headers);
      expect(response.status).toBe(401);
      expect(scheduled).toEqual([]);
    }
  });

  test("a source that does not exist, has no secret or is not Kaneo's answers exactly as a wrong signature does", async () => {
    const w = await world();
    const bare = await world({ webhook_secret_enc: undefined });
    const refusals = [
      await call(w, body, { "X-Kaneo-Signature": sign(body) }, "not-an-id"),
      await call(w, body, { "X-Kaneo-Signature": sign(body) }, null),
      await call(bare, body, { "X-Kaneo-Signature": sign(body) }),
      await call(w, body, { "X-Kaneo-Signature": "nope" }),
    ];
    for (const { response, scheduled } of refusals) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Invalid signature" });
      expect(scheduled).toEqual([]);
    }
  });

  test("a bad body under a good signature is a 400, a delivery for another project is acknowledged and dropped, and missing ids are skipped", async () => {
    const w = await world();
    const junk = "not json";
    expect((await call(w, junk, { "X-Kaneo-Signature": sign(junk) })).response.status).toBe(400);
    const elsewhere = JSON.stringify({ event: "task.created", project: { id: "proj_other" }, task: { id: "task_1" } });
    const dropped = await call(w, elsewhere, { "X-Kaneo-Signature": sign(elsewhere) });
    expect(await dropped.response.json()).toEqual({ skipped: "other_project" });
    expect(dropped.scheduled).toEqual([]);
    const bare = JSON.stringify({ event: "task.created", project: {}, task: {} });
    const malformed = await call(w, bare, { "X-Kaneo-Signature": sign(bare) });
    expect(await malformed.response.json()).toEqual({ skipped: "malformed" });
    expect(malformed.scheduled).toEqual([]);
  });

  test("the signature is checked the same way whether or not the source exists, so the answer's timing says nothing about it", async () => {
    const w = await world();
    const bare = await world({ webhook_secret_enc: undefined });
    const verify = spyOn(kaneoAdapter, "verifyWebhook");
    try {
      for (const [world, source] of [[w, "not-an-id"], [w, null], [bare, undefined], [w, undefined]] as const) {
        verify.mockClear();
        const { response } = await call(world, body, { "X-Kaneo-Signature": sign(body) }, source === undefined ? String(world.ids.source) : source);
        expect(verify).toHaveBeenCalledTimes(1);
        // A signature that would verify under the real secret never passes for a source that has none.
        if (world === bare || typeof source === "string" || source === null) expect(response.status).toBe(401);
      }
    } finally {
      verify.mockRestore();
    }
  });

  test("a deployment with no connection key answers every target alike, a real source and one that is not there", async () => {
    const w = await world();
    delete process.env.CONNECTION_SECRETS_KEY;
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const source of [String(w.ids.source), "not-an-id", null]) {
        const { response } = await call(w, body, { "X-Kaneo-Signature": sign(body) }, source);
        expect(response.status).toBe(500);
      }
    } finally {
      log.mockRestore();
    }
  });

  test("a deployment with no connection key says so with a 500, so Kaneo retries once it is set", async () => {
    const w = await world();
    delete process.env.CONNECTION_SECRETS_KEY;
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { response, scheduled } = await call(w, body, { "X-Kaneo-Signature": sign(body) });
      expect(response.status).toBe(500);
      expect(scheduled).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  test("the route is registered in http.ts, and no deployment-wide secret remains", async () => {
    expect(await Bun.file(`${import.meta.dir}/http.ts`).text()).toContain("registerLazyRoutes(http, LAZY_ROUTE_GROUPS.issueWebhooks.routes, LAZY_ROUTE_GROUPS.issueWebhooks.load)");
    expect(LAZY_ROUTE_GROUPS.issueWebhooks.routes).toContainEqual({ path: "/api/webhooks/kaneo", method: "POST" });
    const adapter = await Bun.file(`${import.meta.dir}/lib/kaneoHttp.ts`).text();
    expect(adapter).not.toContain("KANEO_WEBHOOK_SECRET");
  });
});

describe("setting up a source's webhook", () => {
  const asOwner = (w: Awaited<ReturnType<typeof world>>) => w.t.withIdentity({ subject: `${w.ids.user}|sess` });

  test("makes the secret, stores it encrypted, and shows it once with the address to give Kaneo", async () => {
    process.env.CONVEX_SITE_URL = "https://site.example.com/";
    const w = await world({ webhook_secret_enc: undefined });
    const out: any = await asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source });
    expect(out.url).toBe(`https://site.example.com/api/webhooks/kaneo?source=${w.ids.source}`);
    expect(out.secret).toMatch(/^[0-9a-f]{64}$/);
    const row: any = await w.sourceRow();
    expect(row.webhook_secret_enc).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(out.secret);
    expect(await connectionDec(row.webhook_secret_enc, KEY)).toBe(out.secret);

    // The sources a client can list say a secret is set and never carry it.
    const listed: any[] = await asOwner(w).query(api.issueSync.listSources, {});
    expect(listed[0].webhook_set).toBe(true);
    expect(JSON.stringify(listed)).not.toContain(row.webhook_secret_enc);
    expect(listed[0]).not.toHaveProperty("webhook_secret_enc");
  });

  test("a setup on a source that has a secret is refused unless it asks to rotate, so a stale page cannot replace a live secret", async () => {
    process.env.CONVEX_SITE_URL = "https://site.example.com";
    const w = await world({ webhook_secret_enc: undefined });
    const first: any = await asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source });
    const stored = ((await w.sourceRow()) as any).webhook_secret_enc;
    const refused: any = await asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source });
    expect(refused).toEqual({ error: "A webhook is already set up: rotate it to get a new secret", code: "already_set" });
    expect(((await w.sourceRow()) as any).webhook_secret_enc).toBe(stored);
    expect(await connectionDec(stored, KEY)).toBe(first.secret);
  });
  test("two first-time setups at once leave one secret, and the one who lost is told so instead of holding a dead one", async () => {
    process.env.CONVEX_SITE_URL = "https://site.example.com";
    const w = await world({ webhook_secret_enc: undefined });
    const both: any[] = await Promise.all([1, 2].map(() => asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source })));
    const won = both.filter((r) => r.secret);
    expect(won).toHaveLength(1);
    expect(both.filter((r) => r.code === "already_set")).toHaveLength(1);
    expect(await connectionDec(((await w.sourceRow()) as any).webhook_secret_enc, KEY)).toBe(won[0].secret);
  });

  test("the store itself refuses to replace a secret unless told to rotate", async () => {
    const w = await world({ webhook_secret_enc: undefined });
    const store = (enc: string, rotate?: boolean) => w.t.mutation(refs().storeWebhookSecret, { source_id: w.ids.source, enc, by: w.ids.user, ...(rotate ? { rotate } : {}) });
    expect(await store("first")).toEqual({ stored: true });
    expect(await store("second")).toEqual({ stored: false });
    expect(((await w.sourceRow()) as any).webhook_secret_enc).toBe("first");
    expect(await store("third", true)).toEqual({ stored: true });
    expect(((await w.sourceRow()) as any).webhook_secret_enc).toBe("third");
  });

  test("rotating replaces the secret, so the old one stops signing", async () => {
    process.env.CONVEX_SITE_URL = "https://site.example.com";
    const w = await world({ webhook_secret_enc: undefined });
    const first: any = await asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source });
    const second: any = await asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source, rotate: true });
    expect(second.secret).not.toBe(first.secret);
    const row: any = await w.sourceRow();
    expect(await connectionDec(row.webhook_secret_enc, KEY)).toBe(second.secret);
  });

  test("a setup and a rotation leave who did it and when on the source, for tracing a webhook that stopped working", async () => {
    process.env.CONVEX_SITE_URL = "https://site.example.com";
    const w = await world({ webhook_secret_enc: undefined });
    await asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source });
    const first: any = await w.sourceRow();
    expect(first.webhook_set_by).toBe(w.ids.user);
    expect(first.webhook_set_at).toBeGreaterThan(NOW);
    setSystemTime(first.webhook_set_at + 60_000);
    await asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source, rotate: true });
    const second: any = await w.sourceRow();
    expect(second.webhook_set_at).toBe(first.webhook_set_at + 60_000);
    const listed: any[] = await asOwner(w).query(api.issueSync.listSources, {});
    expect(listed[0].webhook_set_at).toBe(second.webhook_set_at);
  });

  test("only someone who can reach the source may set it up, and only a Kaneo or Jira source has one", async () => {
    process.env.CONVEX_SITE_URL = "https://site.example.com";
    const w = await world({ webhook_secret_enc: undefined });
    const stranger = await w.t.run(async (ctx) => await ctx.db.insert("users", { name: "Eve", email: "eve@elsewhere.dev" } as any));
    await expect(w.t.withIdentity({ subject: `${stranger}|sess` }).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source })).rejects.toThrow(/Forbidden/);
    await expect(w.t.action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source })).rejects.toThrow(/Unauthorized/);
    expect(((await w.sourceRow()) as any).webhook_secret_enc).toBeUndefined();
    const github = await w.t.run(async (ctx) => await ctx.db.insert("issue_sync_sources", {
      provider: "github", kind: "github_repo", external_id: "acme/app", name: "acme/app",
      project_id: w.ids.project, user_id: w.ids.user, team_id: w.ids.team, workspace: `team:${w.ids.team}`, status: "active",
      auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
    } as any));
    expect(await asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: github })).toEqual({ error: "Only a Kaneo or Jira project has a webhook" });
  });
});
