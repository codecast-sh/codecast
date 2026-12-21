// A Kaneo task's pushes run one at a time. Kaneo stamps no update time and a
// PATCH carries no version, so two pushes in flight could land in either order
// and leave Kaneo on the older value while `seen` said the newer one. Each push
// takes a lease on the task before it reads the task's values; a push that finds
// the lease taken queues its fields and the holder pushes them when it ends
// (issue-sync.md S13). These run the real pushTask against a faked Kaneo.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { encryptConnectionSecret } from "./tokenConnectors";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { normalizeKaneoTask, seenHash as hash, type KaneoContext } from "./lib/issueProviders/kaneoMapping";
import { COLUMNS, TOKEN, fakeKaneo, task as kaneoTask, type KaneoCall } from "./lib/issueProviders/kaneo.testkit";

const KEY = "test-connection-secrets-key";
const NOW = Date.parse("2026-10-13T12:00:00Z");
const CTX: KaneoContext = { projectId: "proj_k1", projectSlug: "KAN", workspaceId: "ws_1", columns: COLUMNS, memberEmails: new Map() };
const read = (over: Record<string, any> = {}, at = Date.now()) => normalizeKaneoTask(kaneoTask(over), { ...CTX, now: at });
// A host of its own per test: the guard keeps a host's resolved address for minutes, so a push one
// test left running, which resolves over the real network once fetch is put back, cannot spoil the next.
let hostN = 0;
let HOST = "kaneo-push-0.example.com";
const realFetch = globalThis.fetch;
const playKaneo = (handler: Parameters<typeof fakeKaneo>[0]) => fakeKaneo(handler, HOST);
const refs = () => (internal as any).issuePush;

beforeEach(() => {
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
});
afterEach(() => {
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
});

/** Waits for what a push in flight does, never a fixed time: a slow machine takes longer to get there. */
async function until(done: () => boolean | Promise<boolean>, what: string) {
  for (const end = performance.now() + 5_000; !(await done()); ) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** The follow-up push the lease holder schedules when it ends, run to its end. */
async function settle(t: any) {
  // Only what was scheduled to run at once: a lease expiry minutes away stays pending.
  const immediate = async () =>
    (await t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter(
      (f: any) => f.scheduledTime <= f._creationTime + 1_000 && (f.state.kind === "pending" || f.state.kind === "inProgress"),
    ).length;
  await until(async () => {
    await t.finishInProgressScheduledFunctions();
    return (await immediate()) === 0;
  }, "the follow-up push");
}

async function world() {
  HOST = `kaneo-push-${++hostN}.example.com`;
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev", active_team_id: team } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" } as any);
    const project = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: "pj-1", title: "Kanban", status: "active" } as any);
    await ctx.db.insert("app_installations", {
      provider: "kaneo", team_id: team, connected_by: user,
      access_token_enc: await encryptConnectionSecret(TOKEN, KEY),
      endpoint_enc: await encryptConnectionSecret(serializeEndpoint({ base_url: `https://${HOST}`, headers: {} }), KEY),
      endpoint_has: { base_url: true, headers: true }, config: {}, granted_scopes: [], created_at: NOW, updated_at: NOW,
    } as any);
    const source = await ctx.db.insert("issue_sync_sources", {
      provider: "kaneo", kind: "kaneo_project", external_id: "proj_k1", external_key: "ws_1", name: "Kanban",
      project_id: project, user_id: user, team_id: team, workspace: `team:${team}`, status: "active",
      auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
    } as any);
    return { team, user, project, source };
  });
  await t.mutation(internal.issueSync.applyRemote, { source_id: ids.source, issue: read({ title: "K" }) });
  const row = async () => (await t.run(async (ctx) => await ctx.db.query("tasks").collect()))[0];
  const edit = async (patch: Record<string, any>) => { const r = await row(); await t.run(async (ctx) => { await ctx.db.patch(r._id, patch); }); };
  const push = async (fields: string[]) => await t.action(internal.issueSync.pushTask, { task_id: (await row())._id, fields });
  /** Kaneo, with each PATCH held until the test lets it land. What the task holds in Kaneo is `held.title`. */
  const kaneo = (gate?: (call: KaneoCall) => Promise<void>) => {
    const state = { title: "K", patches: [] as any[], signals: [] as (AbortSignal | null | undefined)[] };
    const fake = playKaneo((call) => {
      if (call.path === "/api/project/proj_k1") return { body: { id: "proj_k1", slug: "KAN", workspaceId: "ws_1" } };
      if (call.path === "/api/column/proj_k1") return { body: COLUMNS };
      if (call.path === "/api/workspace/ws_1/members") return { body: [] };
      if (call.method === "PATCH" || call.method === "PUT") return { body: kaneoTask({ title: state.title }) };
      return undefined;
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = String(init?.method ?? "GET");
      if (url.pathname.startsWith("/api/task/") && method !== "GET") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        state.signals.push(init?.signal);
        await gate?.({ method, path: url.pathname, query: url.searchParams, headers: new Headers(), body });
        if (body.title !== undefined) state.title = body.title;
        state.patches.push(body);
      }
      return await fake.fetch(input, init);
    }) as typeof fetch;
    return { state, fake };
  };
  return { t, ids, row, edit, push, kaneo };
}

/** Kaneo whose first PATCH lands at once and answers only when released: the window between a PATCH and its stamp. */
function landThenHold(opts: { failFirst?: boolean } = {}) {
  const state = { title: "K", patches: [] as any[] };
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let first = true;
  const fake = playKaneo((call) => {
    if (call.path === "/api/project/proj_k1") return { body: { id: "proj_k1", slug: "KAN", workspaceId: "ws_1" } };
    if (call.path === "/api/column/proj_k1") return { body: COLUMNS };
    if (call.path === "/api/workspace/ws_1/members") return { body: [] };
    if (call.method === "PATCH") return { body: kaneoTask({ title: state.title }) };
    return undefined;
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/api/task/") && String(init?.method ?? "GET") !== "GET") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.title !== undefined) state.title = body.title;
      state.patches.push(body);
      if (first) {
        first = false;
        await held;
        if (opts.failFirst) throw new Error("socket hang up");
      }
    }
    return await fake.fetch(input, init);
  }) as typeof fetch;
  return { state, release };
}
const titleHistory = (w: any) => w.t.run(async (ctx: any) => (await ctx.db.query("task_history").collect()).filter((h: any) => h.field === "title").map((h: any) => `${h.old_value}>${h.new_value}`));
const scheduled = (w: any, name: string) => w.t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => String(f.name).includes(name)));

describe("what a push asks Kaneo for", () => {
  /** Kaneo whose columns and members the test changes between pushes, and that keeps each PATCH. */
  function live() {
    const state = { columns: COLUMNS as any[], members: [] as any[], patches: [] as any[] };
    const fake = playKaneo((call) => {
      if (call.path === "/api/project/proj_k1") return { body: { id: "proj_k1", slug: "KAN", workspaceId: "ws_1" } };
      if (call.path === "/api/column/proj_k1") return { body: state.columns };
      if (call.path === "/api/workspace/ws_1/members") return { body: state.members };
      if (call.method === "PATCH") { state.patches.push(call.body); return { body: kaneoTask() }; }
      return undefined;
    });
    globalThis.fetch = fake.fetch;
    return { state, fake };
  }
  const gets = (fake: { calls: KaneoCall[] }, path: string) => fake.calls.filter((c) => c.method === "GET" && c.path === path).length;

  test("the columns are read fresh for a status push, so a column deleted a moment ago is never written to", async () => {
    const w = await world();
    const k = live();
    await w.edit({ status: "in_review" });
    await w.push(["status"]);
    expect(k.state.patches.at(-1).status).toBe("in-review");
    // The column goes while the first read is still held (a minute).
    k.state.columns = COLUMNS.filter((c) => c.slug !== "in-review");
    await w.edit({ status: "open" });
    await w.push(["status"]);
    await w.edit({ status: "in_review" });
    await w.push(["status"]);
    expect(k.state.patches.at(-1).status).toBe("in-progress");
    expect(gets(k.fake, "/api/column/proj_k1")).toBe(3);
  });

  test("a person with no Kaneo account costs one more read of the members the first time, and none for the rest of the minute", async () => {
    const w = await world();
    const k = live();
    await w.edit({ assignee: w.ids.user });
    for (let i = 0; i < 3; i++) expect(await w.push(["assignee"])).toEqual({ skipped: "nothing_to_push" });
    // The first push loads the list, the second finds her missing in it and looks again, the third finds that done.
    expect(gets(k.fake, "/api/workspace/ws_1/members")).toBe(2);
    setSystemTime(Date.now() + 61_000);
    await w.push(["assignee"]);
    expect(gets(k.fake, "/api/workspace/ws_1/members")).toBe(3);
  });

  test("an assignee who joined a moment ago is found: the members held are read again before the push says there is no one", async () => {
    const w = await world();
    const k = live();
    await w.edit({ assignee: w.ids.user });
    expect(await w.push(["assignee"])).toEqual({ skipped: "nothing_to_push" });
    k.state.members = [{ id: "u_ana", name: "Ana", email: "ana@acme.dev" }];
    expect(await w.push(["assignee"])).toEqual({ pushed: ["assignee"] });
    expect(k.state.patches.at(-1)).toEqual({ userId: "u_ana" });
  });
});

describe("a push Kaneo refuses for now", () => {
  const T0 = Date.parse("2026-12-16T10:00:00Z");
  type Answer = { status?: number; headers?: Record<string, string>; throws?: Error };

  /** Kaneo whose PATCHes answer from the list in turn (the last one repeats). What the task holds there is `state.title`. */
  function scripted(answers: Answer[]) {
    const state = { title: "K", patches: [] as any[] };
    let current: Answer = {};
    const fake = playKaneo((call) => {
      if (call.path === "/api/project/proj_k1") return { body: { id: "proj_k1", slug: "KAN", workspaceId: "ws_1" } };
      if (call.path === "/api/column/proj_k1") return { body: COLUMNS };
      if (call.path === "/api/workspace/ws_1/members") return { body: [] };
      if (call.method !== "PATCH") return undefined;
      if (current.status && current.status >= 400) return { status: current.status, body: { message: "not now" }, headers: current.headers };
      if (call.body.title !== undefined) state.title = call.body.title;
      return { body: kaneoTask({ title: state.title }) };
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(init?.method ?? "GET") === "PATCH") {
        current = answers[Math.min(state.patches.length, answers.length - 1)] ?? {};
        state.patches.push(JSON.parse(String(init?.body ?? "{}")));
        if (current.throws) throw current.throws;
      }
      return await fake.fetch(input, init);
    }) as typeof fetch;
    return state;
  }

  /** The retries waiting to run, taken off the scheduler so they cannot fire on their own: how long each waits, and what it was told. */
  const takeRetries = (w: Awaited<ReturnType<typeof world>>) =>
    w.t.run(async (ctx: any) => {
      const out: Array<{ delay: number; args: any }> = [];
      for (const f of await ctx.db.system.query("_scheduled_functions").collect()) {
        if (!String(f.name).includes("issueSync:pushTask") || f.state.kind !== "pending" || f.args[0].attempt === undefined) continue;
        out.push({ delay: f.scheduledTime - Date.now(), args: f.args[0] });
        await ctx.scheduler.cancel(f._id);
      }
      return out;
    });
  const run = (w: Awaited<ReturnType<typeof world>>, args: any) => w.t.action(internal.issueSync.pushTask, args);
  const refused = async (answer: Answer, edit = "B") => {
    setSystemTime(T0);
    const w = await world();
    const state = scripted([answer, {}]);
    await w.edit({ title: edit });
    const out: any = await w.push(["title"]);
    return { w, state, out, retries: await takeRetries(w) };
  };

  test("a rate limit with a retry-after of 30 is pushed again after 30 seconds, and Kaneo ends on the new title", async () => {
    const { w, state, out, retries } = await refused({ status: 429, headers: { "retry-after": "30" } });
    expect(out.error).toContain("429");
    expect((await w.row()).external.last_error).toContain("429");
    expect(state.title).toBe("K");
    expect(retries).toHaveLength(1);
    expect(retries[0].delay).toBe(30_000);
    expect(retries[0].args).toMatchObject({ fields: ["title"], attempt: 1 });
    setSystemTime(T0 + 30_000);
    expect(await run(w, retries[0].args)).toEqual({ pushed: ["title"] });
    expect(state.title).toBe("B");
    expect(state.patches).toHaveLength(2);
    expect((await w.row()).external.last_error).toBeUndefined();
    expect((await w.row()).external.seen.title).toBe(hash("B"));
    expect(await takeRetries(w)).toEqual([]);
  });

  test("a server error is tried again too", async () => {
    for (const status of [500, 502, 503, 504]) {
      const { w, state, retries } = await refused({ status });
      expect(retries.map((r) => r.delay)).toEqual([15_000]);
      setSystemTime(T0 + 15_000);
      expect(await run(w, retries[0].args)).toEqual({ pushed: ["title"] });
      expect(state.title).toBe("B");
    }
  });

  test("a timeout and a dropped connection are tried again", async () => {
    for (const throws of [new DOMException("timed out", "TimeoutError"), new TypeError("fetch failed"), new Error("socket hang up")]) {
      const { w, state, retries } = await refused({ throws });
      expect(retries.map((r) => r.delay)).toEqual([15_000]);
      expect((await w.row()).external.last_error).toContain("could not reach");
      setSystemTime(T0 + 15_000);
      expect(await run(w, retries[0].args)).toEqual({ pushed: ["title"] });
      expect(state.title).toBe("B");
    }
  });

  test("a refusal that would come back the same is not tried again, and the failure stays on the task", async () => {
    for (const status of [400, 401, 403, 404, 422]) {
      const { w, state, out, retries } = await refused({ status });
      expect(out.error).toContain(String(status));
      expect(retries).toEqual([]);
      expect(state.patches).toHaveLength(1);
      expect((await w.row()).external.last_error).toContain(String(status));
    }
  });

  test("the retries stop at three, each waits twice as long as the last, and the last failure stays on the task", async () => {
    setSystemTime(T0);
    const w = await world();
    const state = scripted([{ status: 503 }]);
    await w.edit({ title: "B" });
    await w.push(["title"]);
    const waited: number[] = [];
    let at = T0;
    for (let retries = await takeRetries(w); retries.length > 0; retries = await takeRetries(w)) {
      expect(retries).toHaveLength(1);
      waited.push(retries[0].delay);
      at += retries[0].delay;
      setSystemTime(at);
      await run(w, retries[0].args);
    }
    expect(waited).toEqual([15_000, 30_000, 60_000]);
    expect(state.patches).toHaveLength(4);
    expect(state.title).toBe("K");
    expect((await w.row()).external.last_error).toContain("503");
  });

  test("a retry-after is kept within a second and two minutes, read as seconds or as a date, and a bad one is the default", async () => {
    const cases: Array<[string | undefined, number]> = [
      ["9999", 120_000],
      ["0", 1_000],
      [new Date(T0 + 45_000).toUTCString(), 45_000],
      [new Date(T0 + 900_000).toUTCString(), 120_000],
      ["soon", 15_000],
      [undefined, 15_000],
    ];
    for (const [header, delay] of cases) {
      const { retries } = await refused({ status: 429, headers: header === undefined ? undefined : { "retry-after": header } });
      expect(retries.map((r) => r.delay)).toEqual([delay]);
    }
  });

  test("a newer push of the field that went through while it waited wins, and the retry writes nothing", async () => {
    const { w, state, retries } = await refused({ status: 429, headers: { "retry-after": "30" } });
    setSystemTime(T0 + 5_000);
    await w.edit({ title: "C" });
    expect(await w.push(["title"])).toEqual({ pushed: ["title"] });
    expect(state.title).toBe("C");
    setSystemTime(T0 + 30_000);
    expect(await run(w, retries[0].args)).toEqual({ skipped: "superseded" });
    expect(state.title).toBe("C");
    expect(state.patches.map((p) => p.title)).toEqual(["B", "C"]);
  });

  test("a retry writes what the task holds when it runs, not what failed", async () => {
    const { w, state, retries } = await refused({ status: 429, headers: { "retry-after": "30" } });
    await w.edit({ title: "C" });
    setSystemTime(T0 + 30_000);
    expect(await run(w, retries[0].args)).toEqual({ pushed: ["title"] });
    expect(state.patches.map((p) => p.title)).toEqual(["B", "C"]);
    expect(state.title).toBe("C");
  });

  test("a retry takes the task's lease like any push: while another holds it, its fields wait behind it and go out when it ends", async () => {
    const { w, state, retries } = await refused({ status: 429, headers: { "retry-after": "30" } });
    const task_id = (await w.row())._id;
    setSystemTime(T0 + 20_000);
    const slot: any = await w.t.mutation(refs().begin, { task_id, fields: ["priority"] });
    setSystemTime(T0 + 30_000);
    expect(await run(w, retries[0].args)).toEqual({ skipped: "queued" });
    expect((await w.row()).external.push_queued).toEqual(["title"]);
    expect(state.patches).toHaveLength(1);
    await w.t.mutation(refs().end, { task_id, lease: slot.lease });
    await settle(w.t);
    expect(state.title).toBe("B");
    expect(state.patches).toHaveLength(2);
  });
});

describe("a read while a push is in flight", () => {
  test("the echo of the push's own PATCH, read before the stamp, cannot undo a newer edit that queued behind it", async () => {
    const w = await world();
    const k = landThenHold();
    await w.edit({ title: "B" });
    const one = w.push(["title"]);
    await until(() => k.state.patches.length > 0, "the first PATCH to land");
    expect(k.state.title).toBe("B");
    await w.edit({ title: "C" });
    expect(await w.push(["title"])).toEqual({ skipped: "queued" });
    // A delivery reads Kaneo now: it shows B, the push's own value.
    const echo = await w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: read({ title: "B" }) });
    expect(echo.changed).toEqual([]);
    expect((await w.row()).title).toBe("C");
    k.release();
    await one;
    await settle(w.t);
    expect((await w.row()).title).toBe("C");
    expect(k.state.title).toBe("C");
    expect(k.state.patches.map((p) => p.title)).toEqual(["B", "C"]);
    expect((await w.row()).external.seen.title).toBe(hash("C"));
    expect(await titleHistory(w)).toEqual([]);
  });

  test("a real change made in Kaneo during the push is not recorded as seen, and the read after the lease ends applies it", async () => {
    const w = await world();
    const k = landThenHold();
    await w.edit({ title: "B" });
    const one = w.push(["title"]);
    await until(() => k.state.patches.length > 0, "the first PATCH to land");
    await w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: read({ title: "Z" }) });
    expect((await w.row()).title).toBe("B");
    expect((await w.row()).external.seen.title).toBe(hash("K"));
    k.release();
    await one;
    await settle(w.t);
    expect((await w.row()).external.seen.title).toBe(hash("B"));
    // The reconcile (or the next delivery) reads Kaneo again: it holds Z, which is not what we recorded.
    await w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: read({ title: "Z" }, Date.now() + 5_000) });
    expect((await w.row()).title).toBe("Z");
  });

  test("a PATCH that landed and then threw leaves the push's fields guarded until it ends, and the queued edit still goes out", async () => {
    const w = await world();
    const k = landThenHold({ failFirst: true });
    await w.edit({ title: "B" });
    const one = w.push(["title"]);
    await until(() => k.state.patches.length > 0, "the first PATCH to land");
    await w.edit({ title: "C" });
    expect(await w.push(["title"])).toEqual({ skipped: "queued" });
    await w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: read({ title: "B" }) });
    expect((await w.row()).title).toBe("C");
    k.release();
    expect((await one) as any).toMatchObject({ error: expect.any(String) });
    await settle(w.t);
    expect(k.state.title).toBe("C");
    expect((await w.row()).title).toBe("C");
    expect((await w.row()).external.last_error).toBeUndefined();
  });
});

describe("a follow-up push that never runs", () => {
  const diesBeforeBegin = async (w: any) => {
    const id = (await w.row())._id;
    const a: any = await w.t.mutation(refs().begin, { task_id: id, fields: ["priority"] });
    await w.t.mutation(refs().begin, { task_id: id, fields: ["title", "description"] });
    await w.t.mutation(refs().end, { task_id: id, lease: a.lease });
    // The action that was to push the queue never reaches begin (a deploy, a crash).
    await w.t.run(async (ctx: any) => { for (const f of await ctx.db.system.query("_scheduled_functions").collect()) if (String(f.name).includes("issueSync:pushTask")) await ctx.scheduler.cancel(f._id); });
    return { id, handed: (await w.row()).external.push_lease as number };
  };

  test("the queue does not blind reads for good: it guards its fields only as long as the lease it was handed", async () => {
    const w = await world();
    await diesBeforeBegin(w);
    const guarded = await w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: read({ title: "K", description: "X" }, Date.now() + 10_000) });
    expect(guarded.changed).toEqual([]);
    setSystemTime(Date.now() + 5 * 60_000 + 1_000);
    const later = await w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: read({ title: "K", description: "X" }, Date.now()) });
    expect(later.changed).toEqual(["description"]);
    expect((await w.row()).description).toBe("X");
  });

  test("and the lease's expiry pushes the queue, so the local value reaches Kaneo without another edit", async () => {
    const w = await world();
    const k = w.kaneo();
    await w.edit({ title: "C", description: "D" });
    const { id, handed } = await diesBeforeBegin(w);
    await w.t.mutation(refs().expire, { task_id: id, lease: handed });
    await settle(w.t);
    expect(k.state.patches).toEqual([{ title: "C", description: "D" }]);
    expect((await w.row()).external.push_lease).toBeUndefined();
    expect((await w.row()).external.seen.title).toBe(hash("C"));
  });
});

describe("a holder that dies or is taken over", () => {
  test("a stamp that matches the lease takes its fields out of the ones in flight, so a late expiry does not push them over a later change in Kaneo", async () => {
    const w = await world();
    const id = (await w.row())._id;
    const k = w.kaneo();
    await w.edit({ title: "L" });
    const b: any = await w.t.mutation(refs().begin, { task_id: id, fields: ["title"] });
    k.state.title = "L";
    await w.t.mutation(internal.issueSync.stampPushed, { task_id: id, fields: ["title"], seen: { title: hash("L") }, built: { marks: (await w.row()).external.read_n ?? {}, lease: b.lease } } as any);
    expect((await w.row()).external.push_fields).toEqual([]);
    k.state.title = "X";
    await w.t.mutation(refs().expire, { task_id: id, lease: b.lease });
    await settle(w.t);
    expect(k.state.patches).toHaveLength(0);
    expect(k.state.title).toBe("X");
    await w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: read({ title: "X" }, Date.now() + 10_000) });
    expect((await w.row()).title).toBe("X");
  });

  test("the error of a push that lost its lease still queues what it was writing, since its PATCH may have landed after the newer push's", async () => {
    const w = await world();
    const id = (await w.row())._id;
    const k = landThenHold({ failFirst: true });
    await w.edit({ title: "B" });
    const one = w.push(["title"]);
    await until(() => k.state.patches.length > 0, "the first PATCH to land");
    // Taken over by a push that writes C. The old holder's PATCH of B then lands late and fails.
    await w.t.run(async (ctx: any) => { const r = (await ctx.db.query("tasks").collect())[0]; await ctx.db.patch(r._id, { external: { ...r.external, push_lease: r.external.push_lease - 6 * 60_000 } }); });
    await w.edit({ title: "C" });
    const two = await w.push(["title"]);
    expect(two).toMatchObject({ pushed: ["title"] });
    expect((await w.row()).external.seen.title).toBe(hash("C"));
    k.state.title = "B";
    k.release();
    await one;
    await settle(w.t);
    expect(k.state.title).toBe("C");
    expect((await w.row()).title).toBe("C");
    expect((await w.row()).external.last_error).toBeUndefined();
    const echo = await w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: read({ title: "C" }, Date.now() + 10_000) });
    expect(echo.changed).toEqual([]);
    expect(await titleHistory(w)).toEqual([]);
    void id;
  });

  test("a Kaneo request is cut off by the guard's timeout, well under the lease", async () => {
    const w = await world();
    const k = w.kaneo();
    await w.edit({ title: "B" });
    await w.push(["title"]);
    expect(k.state.signals).toHaveLength(1);
    expect(k.state.signals[0]).toBeInstanceOf(AbortSignal);
    expect(k.state.signals[0]!.aborted).toBe(false);
  });


  test("a lease that is never let go expires, and what queued behind it goes out then", async () => {
    const w = await world();
    const id = (await w.row())._id;
    const dead: any = await w.t.mutation(refs().begin, { task_id: id, fields: ["title"] }); // the holder dies: no end
    expect(await scheduled(w, "issuePush:expire")).toHaveLength(1);
    const k = w.kaneo();
    await w.edit({ title: "C" });
    expect(await w.push(["title"])).toEqual({ skipped: "queued" });
    expect(k.state.patches).toHaveLength(0);
    // An expiry for a lease that is no longer the task's changes nothing.
    await w.t.mutation(refs().expire, { task_id: id, lease: dead.lease - 1 });
    expect((await w.row()).external.push_lease).toBe(dead.lease);
    await w.t.mutation(refs().expire, { task_id: id, lease: dead.lease });
    await settle(w.t);
    expect(k.state.patches.map((p) => p.title)).toEqual(["C"]);
    expect((await w.row()).external.push_lease).toBeUndefined();
    expect((await w.row()).external.seen.title).toBe(hash("C"));
  });

  test("the holder's own fields go out again when its lease expires, whether or not anything queued", async () => {
    const w = await world();
    const id = (await w.row())._id;
    const dead: any = await w.t.mutation(refs().begin, { task_id: id, fields: ["title"] });
    const k = w.kaneo();
    await w.edit({ title: "B" });
    await w.t.mutation(refs().expire, { task_id: id, lease: dead.lease });
    await settle(w.t);
    expect(k.state.patches.map((p) => p.title)).toEqual(["B"]);
  });

  test("a late stamp from the old holder records nothing, puts no error on the task, and pushes the task again so Kaneo ends on the newest value", async () => {
    const w = await world();
    const id = (await w.row())._id;
    const old: any = await w.t.mutation(refs().begin, { task_id: id, fields: ["title"] });
    const oldLease = old.lease - 10 * 60_000;
    await w.t.run(async (ctx) => { const r = (await ctx.db.query("tasks").collect())[0]; await ctx.db.patch(r._id, { external: { ...r.external, push_lease: oldLease } }); });
    const k = w.kaneo();
    await w.edit({ title: "C" });
    await w.push(["title"]);
    expect(k.state.title).toBe("C");
    expect((await w.row()).external.seen.title).toBe(hash("C"));
    // The old holder, which read B, lands late and fails.
    k.state.title = "B";
    await w.t.mutation(internal.issueSync.stampPushed, { task_id: id, fields: [], error: "boom", built: { marks: {}, lease: oldLease } } as any);
    expect((await w.row()).external.last_error).toBeUndefined();
    await w.t.mutation(internal.issueSync.stampPushed, { task_id: id, fields: ["title"], seen: { title: hash("B") }, built: { marks: {}, lease: oldLease } } as any);
    expect((await w.row()).external.seen.title).toBe(hash("C"));
    expect((await w.row()).external.last_error).toBeUndefined();
    // Until the push goes out, a read of what the old holder left in Kaneo cannot undo the task.
    const early = await w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: read({ title: "B" }, Date.now() + 1_000) });
    expect(early.changed).toEqual([]);
    expect((await w.row()).title).toBe("C");
    await settle(w.t);
    expect(k.state.title).toBe("C");
    const echo = await w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: read({ title: "C" }, Date.now() + 5_000) });
    expect(echo.changed).toEqual([]);
    expect((await w.row()).title).toBe("C");
  });
});

describe("a Kaneo task's pushes run one at a time", () => {
  test("a second edit made while the first push is in flight is pushed after it, so Kaneo ends on the newest value", async () => {
    const w = await world();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let first = true;
    const k = w.kaneo(async () => { if (first) { first = false; await held; } });
    await w.edit({ title: "B" });
    const one = w.push(["title"]);
    // The first push has read B and is waiting on Kaneo. The person edits again, and that edit's push finds the lease taken.
    await until(() => k.state.signals.length > 0, "the first PATCH to reach Kaneo");
    await w.edit({ title: "C" });
    expect(await w.push(["title"])).toEqual({ skipped: "queued" });
    release();
    await one;
    await settle(w.t);
    expect(k.state.patches.map((p) => p.title)).toEqual(["B", "C"]);
    expect(k.state.title).toBe("C");
    const ext = (await w.row()).external;
    expect(ext.seen.title).toBe(hash("C"));
    expect(ext.push_lease).toBeUndefined();
    expect(ext.push_queued).toBeUndefined();
  });

  test("three quick edits cost the first push and one more, not three, and Kaneo ends on the newest", async () => {
    const w = await world();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let first = true;
    const k = w.kaneo(async () => { if (first) { first = false; await held; } });
    await w.edit({ title: "B" });
    const one = w.push(["title"]);
    await until(() => k.state.signals.length > 0, "the first PATCH to reach Kaneo");
    await w.edit({ title: "C" });
    expect(await w.push(["title"])).toEqual({ skipped: "queued" });
    await w.edit({ title: "D" });
    expect(await w.push(["title", "description"])).toEqual({ skipped: "queued" });
    release();
    await one;
    await settle(w.t);
    expect(k.state.patches).toHaveLength(2);
    expect(k.state.title).toBe("D");
    expect((await w.row()).external.seen.title).toBe(hash("D"));
  });

  test("the queued fields of every push that found the lease taken are pushed together", async () => {
    const w = await world();
    const t = w.t;
    const id = (await w.row())._id;
    const a: any = await t.mutation(refs().begin, { task_id: id, fields: ["title"] });
    expect(a.busy).toBeUndefined();
    expect(await t.mutation(refs().begin, { task_id: id, fields: ["status"] })).toEqual({ busy: true });
    expect(await t.mutation(refs().begin, { task_id: id, fields: ["status", "assignee"] })).toEqual({ busy: true });
    expect((await w.row()).external.push_queued).toEqual(["status", "assignee"]);
    await t.mutation(refs().end, { task_id: id, lease: a.lease });
    const next = await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => String(f.name).includes("issueSync:pushTask")));
    // The lease goes to the follow-up push with the queue, so it is guarded and covered by expiry until that push ends.
    const handed = (await w.row()).external;
    expect(next.map((f: any) => f.args[0])).toEqual([{ task_id: id, fields: ["status", "assignee"], lease: handed.push_lease }]);
    expect(handed.push_lease).toBeGreaterThan(a.lease);
    expect(handed.push_fields).toEqual(["status", "assignee"]);
    expect(handed.push_queued).toBeUndefined();
  });

  test("a lease held past its time is taken over, and the old holder's stamp and end change nothing", async () => {
    const w = await world();
    const id = (await w.row())._id;
    const a: any = await w.t.mutation(refs().begin, { task_id: id, fields: ["title"] });
    await w.t.run(async (ctx) => {
      const r = (await ctx.db.query("tasks").collect())[0];
      await ctx.db.patch(r._id, { external: { ...r.external, push_lease: a.lease - 10 * 60_000 } });
    });
    const b: any = await w.t.mutation(refs().begin, { task_id: id, fields: ["status"] });
    expect(b.busy).toBeUndefined();
    expect(b.lease).not.toBe(a.lease - 10 * 60_000);
    await w.t.mutation(internal.issueSync.stampPushed, { task_id: id, fields: ["title"], seen: { title: hash("Z") }, built: { marks: {}, lease: a.lease - 10 * 60_000 } } as any);
    await w.t.mutation(refs().end, { task_id: id, lease: a.lease - 10 * 60_000 });
    const ext = (await w.row()).external;
    expect(ext.seen.title).not.toBe(hash("Z"));
    expect(ext.push_lease).toBe(b.lease);
  });

  test("a read that writes the row keeps the lease and the queue", async () => {
    const w = await world();
    const id = (await w.row())._id;
    const a: any = await w.t.mutation(refs().begin, { task_id: id, fields: ["title"] });
    await w.t.mutation(refs().begin, { task_id: id, fields: ["status"] });
    await w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: read({ title: "K", status: "done" }, Date.now() + 1_000) });
    const ext = (await w.row()).external;
    expect(ext.push_lease).toBe(a.lease);
    expect(ext.push_queued).toEqual(["status"]);
  });

  test("a push that fails or has nothing to send still lets go of the lease", async () => {
    const w = await world();
    globalThis.fetch = playKaneo(() => undefined).fetch;
    await w.edit({ title: "B" });
    await w.push(["title"]);
    expect((await w.row()).external.push_lease).toBeUndefined();
    // A push of a field Kaneo has nothing to take for.
    await w.push(["labels"]);
    expect((await w.row()).external.push_lease).toBeUndefined();
  });
});
