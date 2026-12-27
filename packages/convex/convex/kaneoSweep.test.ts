// A task that leaves a Kaneo project is noticed (issue-sync.md S13). Kaneo tells a
// project's webhook about a move only when the task arrives, so the project it
// left hears nothing, and a source with no webhook hears of no deletion. Two
// ways close that: a delivery that finds a task in another project than the one
// a source of the same owner holds it under marks that holder's task gone, and a
// pull that listed the whole board asks about the held tasks it did not list.
// A task that is gone is never pushed to, and one that comes back keeps what a
// person changed while it was gone and pushes it.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { encryptConnectionSecret } from "./tokenConnectors";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { kaneoAdapter } from "./lib/issueProviders/kaneo";
import { SWEEP_READS } from "./lib/issueProviders/kaneoSweep";
import { HELD_TASKS_MAX } from "./kaneoWebhooks";
import { normalizeKaneoTask, type KaneoContext } from "./lib/issueProviders/kaneoMapping";
import { COLUMNS, TOKEN, board, fakeKaneo, task as kaneoTask } from "./lib/issueProviders/kaneo.testkit";

const KEY = "test-connection-secrets-key";
const NOW = Date.parse("2026-10-13T12:00:00Z");
const HOST = "kaneo-sweep.example.com";
const realFetch = globalThis.fetch;
const ctxFor = (projectId: string): KaneoContext => ({ projectId, projectSlug: "KAN", workspaceId: "ws_1", columns: COLUMNS, memberEmails: new Map() });
const read = (id: string, projectId = "proj_k1", over: Record<string, any> = {}) =>
  normalizeKaneoTask(kaneoTask({ id, projectId, title: `Task ${id}`, ...over }), { ...ctxFor(projectId), now: Date.now() });

beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS; });
afterEach(() => { setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const other = await ctx.db.insert("teams", { name: "Other", created_at: NOW, invite_code: "other" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev", active_team_id: team } as any);
    for (const id of [team, other]) await ctx.db.insert("team_memberships", { user_id: user, team_id: id, role: "admin", joined_at: NOW - 1, visibility: "full" } as any);
    for (const id of [team, other]) {
      await ctx.db.insert("app_installations", {
        provider: "kaneo", team_id: id, connected_by: user,
        access_token_enc: await encryptConnectionSecret(TOKEN, KEY),
        endpoint_enc: await encryptConnectionSecret(serializeEndpoint({ base_url: `https://${HOST}`, headers: {} }), KEY),
        endpoint_has: { base_url: true, headers: true }, config: {}, granted_scopes: [], created_at: NOW, updated_at: NOW,
      } as any);
    }
    const source = async (external_id: string, teamId: any, workspace = `team:${teamId}`) => {
      const project = await ctx.db.insert("projects", { user_id: user, team_id: teamId, workspace, short_id: `pj-${external_id}`, title: external_id, status: "active" } as any);
      return await ctx.db.insert("issue_sync_sources", {
        provider: "kaneo", kind: "kaneo_project", external_id, external_key: "ws_1", name: external_id,
        project_id: project, user_id: user, team_id: teamId, workspace, status: "active",
        auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
      } as any);
    };
    return { team, user, one: await source("proj_k1", team), two: await source("proj_k2", team), theirs: await source("proj_k3", other), mine: await source("proj_k4", team, `user:${user}`) };
  });
  const hold = async (id: string, source: any = ids.one, projectId = "proj_k1") =>
    await t.mutation(internal.issueSync.applyRemote, { source_id: source, issue: read(id, projectId) });
  const row = async (id: string) => (await t.run(async (ctx) => await ctx.db.query("tasks").collect())).find((r: any) => r.external?.id === id) as any;
  const byId = (id: any) => t.run(async (ctx) => await ctx.db.get(id)) as Promise<any>;
  const sourcesOf = async (id: string) => (await t.run(async (ctx) => await ctx.db.query("tasks").collect())).filter((r: any) => r.external?.id === id).map((r: any) => String(r.external.source_id));
  const deliver = (source: any, task_id: string) => t.action((internal as any).kaneoWebhooks.onKaneoDelivery, { source_id: source, event: "task.moved", task_id });
  const pull = (source: any = ids.one) => t.action(internal.issueSync.importSource, { source_id: source });
  const push = async (id: string, fields = ["title"]) => await t.action(internal.issueSync.pushTask, { task_id: (await row(id))._id, fields });
  return { t, ids, hold, row, byId, sourcesOf, deliver, pull, push };
}

/** Kaneo: a board for the pulled project, and each task's own project as `projects`. A task absent from `projects` answers 404. */
function kaneo(opts: { board?: any[]; projects?: Record<string, string>; fail?: (path: string) => any; pagination?: Record<string, any> } = {}) {
  const patches: any[] = [];
  const fake = Object.assign(fakeKaneo((call) => {
    const failed = opts.fail?.(call.path);
    if (failed) return failed;
    if (call.path === "/api/task/tasks/proj_k1") return { body: board(opts.board ?? [], {}, opts.pagination) };
    if (call.path === "/api/workspace/ws_1/members") return { body: [] };
    if (call.path === "/api/project/proj_k2" || call.path === "/api/project/proj_k1") return { body: { id: call.path.split("/").pop(), slug: "KAN", workspaceId: "ws_1" } };
    if (call.path === "/api/column/proj_k2" || call.path === "/api/column/proj_k1") return { body: COLUMNS };
    if (call.method === "PATCH") { patches.push(call.body); return { body: kaneoTask() }; }
    const m = /^\/api\/(task|comment)\/([^/]+)$/.exec(call.path);
    if (m?.[1] === "comment") return { body: [] };
    if (m && call.method === "GET" && opts.projects?.[m[2]]) return { body: kaneoTask({ id: m[2], projectId: opts.projects[m[2]] }) };
    return undefined;
  }, HOST), { patches });
  globalThis.fetch = fake.fetch;
  return fake;
}
/** What a push scheduled by a read does, run to its end: it polls for the work, never waits a fixed time. */
async function settle(t: any) {
  // Only what was scheduled to run at once: a lease expiry or a retry minutes away stays pending.
  const immediate = async () =>
    (await t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter(
      (f: any) => f.scheduledTime <= f._creationTime + 1_000 && (f.state.kind === "pending" || f.state.kind === "inProgress"),
    ).length;
  for (const end = performance.now() + 5_000; ; ) {
    await t.finishInProgressScheduledFunctions();
    if ((await immediate()) === 0) return;
    if (performance.now() > end) throw new Error("timed out waiting for the scheduled push");
    await new Promise((r) => setTimeout(r, 5));
  }
}
const taskGets = (fake: ReturnType<typeof kaneo>) => fake.calls.filter((c) => c.method === "GET" && /^\/api\/task\/(?!tasks\/)/.test(c.path)).map((c) => c.path.split("/").pop());

describe("a delivery that finds a task in another project than the one a source holds it under", () => {
  test("marks the holder's task gone when it is in no project of this source, so it is dropped here and never pushed to", async () => {
    const w = await world();
    await w.hold("task_1");
    const fake = kaneo({ projects: { task_1: "proj_k5" } });
    expect(await w.deliver(w.ids.two, "task_1")).toEqual({ applied: true });
    const row = await w.row("task_1");
    expect(row.status).toBe("dropped");
    expect(row.external.gone).toBe(true);
    // A later edit in codecast writes nothing to Kaneo, so it cannot land in the new project.
    const before = fake.calls.length;
    await w.t.run(async (ctx) => { await ctx.db.patch(row._id, { title: "Edited here" }); });
    expect(await w.push("task_1")).toEqual({ skipped: "gone" });
    expect(fake.calls.slice(before).filter((c) => c.method !== "GET")).toEqual([]);
  });

  test("hands a task that moved into this source's own project to this source at once, open and bound here", async () => {
    const w = await world();
    await w.hold("task_1");
    kaneo({ projects: { task_1: "proj_k2" } });
    expect(await w.deliver(w.ids.two, "task_1")).toEqual({ applied: true });
    const row = await w.row("task_1");
    expect(String(row.external.source_id)).toBe(String(w.ids.two));
    expect(row.external.project_id).toBe("proj_k2");
    expect(row.external.gone).toBeUndefined();
    expect(row.status).not.toBe("dropped");
    // The holder it left can no longer read it as its own: a delivery to the old source is a foreign task now.
    setSystemTime(Date.now() + 10_000);
    kaneo({ projects: { task_1: "proj_k2" } });
    expect(await w.deliver(w.ids.one, "task_1")).toEqual({ skipped: "foreign_task" });
    // And this source's own deliveries read it as theirs.
    expect(await w.deliver(w.ids.two, "task_1")).toEqual({ applied: true });
  });

  test("leaves a task alone that a source of another workspace holds, even one in this source's project", async () => {
    const w = await world();
    await w.hold("task_1", w.ids.mine, "proj_k4");
    kaneo({ projects: { task_1: "proj_k2" } });
    // Held by a source in another workspace: foreign, never touched.
    expect(await w.deliver(w.ids.two, "task_1")).toEqual({ skipped: "foreign_task" });
    expect(await w.sourcesOf("task_1")).toEqual([String(w.ids.mine)]);
  });

  test("leaves a holder of another team alone, and gives this source's workspace a task of its own", async () => {
    const w = await world();
    await w.hold("task_1", w.ids.theirs, "proj_k3");
    const held = await w.row("task_1");
    kaneo({ projects: { task_1: "proj_k2" } });
    expect(await w.deliver(w.ids.two, "task_1")).toEqual({ applied: true });
    expect(await w.byId(held._id)).toEqual(held);
    expect(await w.sourcesOf("task_1")).toEqual([String(w.ids.theirs), String(w.ids.two)]);
  });

  test("leaves a task alone that is still in the project its holder has it under", async () => {
    const w = await world();
    await w.hold("task_1");
    kaneo({ projects: { task_1: "proj_k1" } });
    expect(await w.deliver(w.ids.two, "task_1")).toEqual({ skipped: "foreign_task" });
    expect((await w.row("task_1")).external.gone).toBeUndefined();
  });
});

describe("a pull that listed the whole board", () => {
  test("asks about the held tasks it did not list, and marks one gone on a 404 or another project only", async () => {
    const w = await world();
    for (const id of ["on_board", "deleted", "moved", "hidden"]) await w.hold(id);
    const fake = kaneo({ board: [kaneoTask({ id: "on_board" })], projects: { moved: "proj_k2", hidden: "proj_k1" } });
    await w.pull();
    expect(taskGets(fake).sort()).toEqual(["deleted", "hidden", "moved"]);
    expect((await w.row("deleted")).external.gone).toBe(true);
    expect((await w.row("moved")).external.gone).toBe(true);
    expect((await w.row("moved")).status).toBe("dropped");
    // On the board, or readable in the same project: untouched.
    expect((await w.row("on_board")).external.gone).toBeUndefined();
    expect((await w.row("hidden")).external.gone).toBeUndefined();
    expect((await w.row("hidden")).status).not.toBe("dropped");
  });

  test("a task that comes back to the board is open again and takes pushes again", async () => {
    const w = await world();
    await w.hold("task_1");
    kaneo({ board: [] });
    await w.pull();
    expect((await w.row("task_1")).external.gone).toBe(true);
    kaneo({ board: [kaneoTask({ id: "task_1" })] });
    await w.pull();
    const row = await w.row("task_1");
    expect(row.external.gone).toBeUndefined();
    expect(row.status).not.toBe("dropped");
  });

  test(`asks about at most ${SWEEP_READS} tasks, and the next pull takes the rest`, async () => {
    const w = await world();
    const missing = Array.from({ length: SWEEP_READS + 5 }, (_, i) => `gone_${i}`);
    for (const id of missing) await w.hold(id);
    const first = kaneo({ board: [] });
    await w.pull();
    expect(taskGets(first)).toHaveLength(SWEEP_READS);
    const second = kaneo({ board: [] });
    await w.pull();
    expect(taskGets(second)).toHaveLength(5);
    for (const id of missing) expect((await w.row(id)).external.gone).toBe(true);
  });

  test("stops at a 429 and changes nothing it could not read, and the pull still succeeds", async () => {
    const w = await world();
    for (const id of ["a", "b", "c"]) await w.hold(id);
    const fake = kaneo({ board: [], fail: (path) => (path === "/api/task/b" ? { status: 429, body: { message: "slow down" } } : undefined) });
    await w.pull();
    expect(taskGets(fake)).toEqual(["a", "b"]);
    expect((await w.row("a")).external.gone).toBe(true);
    expect((await w.row("b")).external.gone).toBeUndefined();
    expect((await w.row("c")).external.gone).toBeUndefined();
    expect((await w.t.run(async (ctx) => await ctx.db.get(w.ids.one)) as any).last_error).toBeUndefined();
  });

  test("a pull that did not list the whole board asks about nothing", async () => {
    const w = await world();
    await w.hold("task_1");
    const fake = kaneo({ board: [], pagination: { page: 1, totalPages: 30 } });
    await w.pull();
    expect(taskGets(fake)).toEqual([]);
    expect((await w.row("task_1")).external.gone).toBeUndefined();
  });

  test("a pull the key's rate limit cut short asks about nothing", async () => {
    const w = await world();
    await w.hold("task_1");
    const fake = kaneo({ board: [kaneoTask({ id: "other" })], fail: (path) => (path.startsWith("/api/comment/") ? { status: 429, body: {} } : undefined) });
    await w.pull();
    expect(taskGets(fake)).toEqual([]);
    expect((await w.row("task_1")).external.gone).toBeUndefined();
  });
});

describe("a task that is gone", () => {
  test("is refused before any request, for a push and for a comment", async () => {
    const w = await world();
    await w.hold("task_1");
    kaneo({ board: [] });
    await w.pull();
    const fake = kaneo();
    const row = await w.row("task_1");
    expect(await w.push("task_1")).toEqual({ skipped: "gone" });
    expect(await kaneoAdapter.pushComment({ token: TOKEN, endpoint: { base_url: `https://${HOST}`, headers: {} } }, row.external, "hello")).toBeNull();
    expect(fake.calls).toEqual([]);
  });
});

describe("which holder a delivery may mark gone", () => {
  test("a source in the same team but another workspace is left alone: the workspace key decides, not the team", async () => {
    const w = await world();
    await w.hold("task_1", w.ids.mine, "proj_k4");
    kaneo({ projects: { task_1: "proj_k2" } });
    expect(await w.deliver(w.ids.two, "task_1")).toEqual({ skipped: "foreign_task" });
    expect((await w.row("task_1")).external.gone).toBeUndefined();
  });
});

describe("a task read that is not a task", () => {
  const answers: Array<[string, { status: number; text: string }]> = [
    ["an empty body", { status: 200, text: "" }],
    ["null", { status: 200, text: "null" }],
    ["an object with no id", { status: 200, text: "{}" }],
  ];
  for (const [name, answer] of answers) {
    test(`${name} does not mark a live task gone in the sweep, and the next task is still asked about`, async () => {
      const w = await world();
      await w.hold("task_1");
      await w.hold("task_2");
      const fake = kaneo({ board: [], fail: (path) => (path === "/api/task/task_1" ? answer : undefined) });
      await w.pull();
      expect(taskGets(fake)).toEqual(["task_1", "task_2"]);
      expect((await w.row("task_1")).external.gone).toBeUndefined();
      expect((await w.row("task_1")).status).not.toBe("dropped");
      // task_2 answers 404: that one is gone.
      expect((await w.row("task_2")).external.gone).toBe(true);
    });
  }
});

describe("marking a task gone", () => {
  const mark = (w: Awaited<ReturnType<typeof world>>, source: any, project_id = "proj_k1") => w.t.mutation((internal as any).kaneoWebhooks.markGone, { source_id: source, task_id: "task_1", project_id });

  test("writes while the task is still the source's and still in the project it was seen in", async () => {
    const w = await world();
    await w.hold("task_1");
    expect(await mark(w, w.ids.one)).toEqual({ applied: true });
    expect((await w.row("task_1")).external.gone).toBe(true);
    expect(await mark(w, w.ids.one)).toEqual({ skipped: "changed" });
  });

  test("leaves a task alone that another source has taken over since it was looked at", async () => {
    const w = await world();
    await w.hold("task_1");
    // Source two's pull lists it in its own project.
    await w.hold("task_1", w.ids.two, "proj_k2");
    expect(await mark(w, w.ids.one)).toEqual({ skipped: "changed" });
    const row = await w.row("task_1");
    expect(String(row.external.source_id)).toBe(String(w.ids.two));
    expect(row.external.project_id).toBe("proj_k2");
    expect(row.external.gone).toBeUndefined();
    expect(row.status).not.toBe("dropped");
  });

  test("a sweep whose later task is taken over by another source while it reads the earlier one leaves that task with its new source", async () => {
    const w = await world();
    await w.hold("a_task");
    await w.hold("b_task");
    const fake = kaneo({ board: [] });
    const inner = fake.fetch;
    let adopted = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      // While the sweep is on its first task, source two's pull adopts the second.
      if (!adopted && new URL(String(input)).pathname === "/api/task/a_task") {
        adopted = true;
        await w.hold("b_task", w.ids.two, "proj_k2");
      }
      return await inner(input, init);
    }) as typeof fetch;
    await w.pull();
    expect((await w.row("a_task")).external.gone).toBe(true);
    const b = await w.row("b_task");
    expect(String(b.external.source_id)).toBe(String(w.ids.two));
    expect(b.external.gone).toBeUndefined();
    expect(b.status).not.toBe("dropped");
  });

  test("a delivery's mark of the holder is guarded the same way", async () => {
    const w = await world();
    await w.hold("task_1");
    const stale = { source_id: w.ids.one, task_id: "task_1", project_id: "proj_k1" };
    await w.hold("task_1", w.ids.two, "proj_k2");
    expect(await w.t.mutation((internal as any).kaneoWebhooks.markGone, stale)).toEqual({ skipped: "changed" });
  });
});

describe("the tasks a source is swept for", () => {
  test("rows already gone never use up the room: a source holding more than the limit still sees its newest open task", async () => {
    const w = await world();
    await w.hold("template");
    const template = await w.row("template");
    await w.t.run(async (ctx) => {
      const { _id, _creationTime, ...rest } = template;
      await ctx.db.patch(_id, { external: { ...rest.external, gone: true } } as any);
      for (let i = 0; i < HELD_TASKS_MAX + 5; i++) await ctx.db.insert("tasks", { ...rest, external: { ...rest.external, id: `old_${i}`, gone: true } } as any);
    });
    await w.hold("newest");
    const held: any[] = await w.t.query((internal as any).kaneoWebhooks.heldBySource, { source_id: w.ids.one });
    expect(held.map((i) => i.id)).toEqual(["newest"]);
  });
});

describe("a task that comes back to the board", () => {
  /** Hold task_1, let a pull of an empty board mark it gone, and edit it here as a person would. */
  async function wasGone(edit: Record<string, any>) {
    const w = await world();
    await w.hold("task_1");
    kaneo({ board: [] });
    await w.pull();
    const row = await w.row("task_1");
    expect(row.external.gone).toBe(true);
    await w.t.run(async (ctx) => { await ctx.db.patch(row._id, edit); });
    return w;
  }
  const back = (over: Record<string, any> = {}) => kaneo({ board: [kaneoTask({ id: "task_1", title: "Task task_1", ...over })] });

  test("keeps the title and the description a person changed meanwhile, and pushes them once", async () => {
    const w = await wasGone({ title: "Local edit", description: "local desc" });
    // Their pushes were refused while it was gone: nothing reached Kaneo.
    expect(await w.push("task_1")).toEqual({ skipped: "gone" });
    const fake = back();
    await w.pull();
    await settle(w.t);
    const row = await w.row("task_1");
    expect(row.title).toBe("Local edit");
    expect(row.description).toBe("local desc");
    expect(row.status).not.toBe("dropped");
    expect(row.external.gone).toBeUndefined();
    expect(fake.patches).toEqual([{ title: "Local edit", description: "local desc" }]);
  });

  test("takes what Kaneo changed meanwhile, and pushes only what is still the person's", async () => {
    const w = await wasGone({ title: "Local edit", description: "local desc" });
    const fake = back({ title: "Remote change" });
    await w.pull();
    await settle(w.t);
    const row = await w.row("task_1");
    expect(row.title).toBe("Remote change");
    expect(row.description).toBe("local desc");
    expect(fake.patches).toEqual([{ description: "local desc" }]);
  });

  test("a status a person set while it was gone is kept and pushed, and the drop the sync made is not", async () => {
    const w = await wasGone({ status: "in_progress" });
    const fake = back();
    await w.pull();
    await settle(w.t);
    expect((await w.row("task_1")).status).toBe("in_progress");
    expect(fake.patches).toEqual([{ status: "in-progress" }]);
  });

  test("with nothing changed here, it is simply open again and nothing is pushed", async () => {
    const w = await wasGone({});
    const fake = back();
    await w.pull();
    await settle(w.t);
    const row = await w.row("task_1");
    expect(row.status).not.toBe("dropped");
    expect(row.title).toBe("Task task_1");
    expect(fake.patches).toEqual([]);
  });
});
