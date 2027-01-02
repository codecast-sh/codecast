// Jira through the sync engine: a reconcile pulls the project, a push writes what changed and nothing
// else, our own write coming back changes nothing, a stale read never undoes a newer local edit, a
// workflow with no way to a status says why, a deleted issue and a token that stopped working are told
// without a secret in them (issue-sync.md S15).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { connectionEnc } from "./credentials.testkit";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { normalizeJiraComment, normalizeJiraIssue, siteKey } from "./lib/issueProviders/jiraMapping";
import { BASE, CONN, EMAIL, SECRETS, sid, TOKEN, adf, alive, fakeJira, issue, transition, type JiraCall } from "./lib/issueProviders/jira.testkit";
import { settle, tracked } from "./jira.settle.testkit";

const KEY = "test-connection-secrets-key";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const realFetch = globalThis.fetch;

beforeEach(() => {
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
});
afterEach(async () => {
  await settle();
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
});

async function world() {
  const t = tracked(convexTest(schema, allModules));
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: EMAIL, active_team_id: team } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" } as any);
    const project = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: "pj-1", title: "Engineering", status: "active" } as any);
    await ctx.db.insert("app_installations", {
      provider: "jira", team_id: team, connected_by: user,
      access_token_enc: await connectionEnc(TOKEN, KEY),
      endpoint_enc: await connectionEnc(serializeEndpoint(CONN.endpoint!), KEY),
      endpoint_has: { base_url: true, headers: true }, config: { email: EMAIL, site: siteKey(CONN.endpoint!.base_url) }, granted_scopes: [], created_at: NOW, updated_at: NOW,
    } as any);
    const source = await ctx.db.insert("issue_sync_sources", {
      provider: "jira", kind: "jira_project", external_id: sid("10000"), external_key: "ENG", name: "ENG",
      project_id: project, user_id: user, team_id: team, workspace: `team:${team}`, status: "active",
      auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
    } as any);
    return { team, user, project, source };
  });
  const row = async () => (await t.run(async (ctx) => await ctx.db.query("tasks").collect()))[0];
  const sourceRow = () => t.run(async (ctx) => (await ctx.db.get(ids.source)) as any);
  const edit = async (patch: Record<string, any>) => { const r = await row(); await t.run(async (ctx) => { await ctx.db.patch(r._id, patch); }); };
  const apply = (raw: any) => t.mutation(internal.issueSync.applyRemote, { source_id: ids.source, issue: normalizeJiraIssue(raw, { now: Date.now() }) } as any);
  const push = async (fields: string[]) => await t.action(internal.issueSync.pushTask, { task_id: (await row())._id, fields });
  const reconcile = () => t.action(internal.issueSync.reconcileSources, {});
  return { t, ids, row, sourceRow, edit, apply, push, reconcile };
}

const quiet = () => spyOn(console, "error").mockImplementation(() => {});

/** Jira that answers the reads a push makes and records the writes. */
function play(state: { transitions?: any[]; fail?: (call: JiraCall) => any } = {}) {
  const fake = fakeJira(alive((call) => {
    const failed = state.fail?.(call);
    if (failed) return failed;
    if (call.method === "GET" && call.path === "/rest/api/3/issue/10001") return { body: issue() };
    if (call.path === "/rest/api/3/issue/10001/transitions" && call.method === "GET") return { body: { transitions: state.transitions ?? [] } };
    if (call.method === "PUT" || call.method === "POST") return { status: 204 };
    return undefined;
  }));
  globalThis.fetch = fake.fetch;
  return fake;
}

describe("reconcile", () => {
  test("a first reconcile files every issue with its comments, and the next asks only for what changed, with the overlap", async () => {
    const w = await world();
    const withComment = issue({ id: "10002", key: "ENG-8" }, { comment: { comments: [{ id: "9001", body: adf("a remark"), created: "2026-12-01T10:00:00.000+0000" }], total: 1, startAt: 0, maxResults: 100 } });
    const fake = fakeJira(alive((call) => ({ body: { issues: String(call.body?.jql).includes("project !=") ? [] : [issue(), withComment], isLast: true } })));
    const searches = () => fake.calls.filter((c) => c.path === "/rest/api/3/search/jql" && String(c.body.jql).startsWith("project ="));
    globalThis.fetch = fake.fetch;
    await w.reconcile();
    const tasks = await w.t.run(async (ctx) => await ctx.db.query("tasks").collect());
    expect(tasks.map((r: any) => r.external.identifier).sort()).toEqual(["ENG-7", "ENG-8"]);
    const comments = await w.t.run(async (ctx) => await ctx.db.query("task_comments").collect());
    expect(comments.map((c: any) => c.text)).toEqual(["a remark"]);
    expect(searches()[0].body.jql).toBe("project = 10000 ORDER BY updated ASC, key ASC");
    const first = await w.sourceRow();
    expect(first.last_synced_at).toBeGreaterThan(0);
    expect(first.last_error).toBeUndefined();

    setSystemTime(Date.now() + 10 * 60_000);
    await w.reconcile();
    expect(searches()[1].body.jql).toMatch(/^project = 10000 AND updated >= "-\d+m" ORDER BY updated ASC, key ASC$/);
    const minutes = Number(/-(\d+)m/.exec(searches()[1].body.jql)![1]);
    expect(minutes).toBeGreaterThanOrEqual(11);
  });

  test("a token that stopped working parks the source with an answer that holds no secret", async () => {
    const w = await world();
    globalThis.fetch = fakeJira(() => ({ status: 401, text: `denied ${TOKEN} at ${BASE}` })).fetch;
    const log = quiet();
    try {
      await w.reconcile();
      const row = await w.sourceRow();
      expect(row.last_error).toMatch(/\b401\b/);
      expect(row.status).toBe("error");
      const everything = JSON.stringify([row.last_error, log.mock.calls]);
      for (const secret of SECRETS) expect(everything).not.toContain(secret);
    } finally {
      log.mockRestore();
    }
  });

  test("a rate limit that does not clear is recorded as a retry time, and nothing is lost", async () => {
    const w = await world();
    globalThis.fetch = fakeJira(() => ({ status: 429, body: {}, headers: { "Retry-After": "120" } })).fetch;
    const log = quiet();
    try {
      await w.reconcile();
      expect((await w.sourceRow()).last_error).toContain("retry in 120s");
      expect(await w.t.run(async (ctx) => await ctx.db.query("tasks").collect())).toHaveLength(0);
    } finally {
      log.mockRestore();
    }
  });
});

describe("push", () => {
  test("a changed title goes to Jira on one line, and only the title", async () => {
    const w = await world();
    await w.apply(issue());
    await w.edit({ title: "Fix\nthe sync, again" });
    const fake = play();
    expect(await w.push(["title"])).toEqual({ pushed: ["title"] });
    const puts = fake.calls.filter((c) => c.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toEqual({ fields: { summary: "Fix the sync, again" } });
  });

  test("our own write coming back is no edit: the title, labels and description stay as the person wrote them", async () => {
    const w = await world();
    await w.apply(issue());
    await w.edit({ title: "Fix\nthe sync", labels: ["needs review"], description: "* one\n* two" });
    play();
    await w.push(["title", "labels", "description"]);
    // Jira holds the same values in its own spelling, a minute later.
    setSystemTime(Date.now() + 60_000);
    const list = { version: 1, type: "doc", content: [{ type: "bulletList", content: ["one", "two"].map((x) => ({ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: x }] }] })) }] };
    await w.apply(issue({}, { summary: "Fix the sync", labels: ["needs-review"], description: list, updated: new Date(Date.now()).toISOString().replace("Z", "+0000") }));
    const row: any = await w.row();
    expect(row.title).toBe("Fix\nthe sync");
    expect(row.labels).toEqual(["needs review"]);
    expect(row.description).toBe("* one\n* two");
  });

  test("a read older than our push does not undo it, and a newer edit made in Jira applies", async () => {
    const w = await world();
    await w.apply(issue());
    await w.edit({ title: "Mine" });
    setSystemTime(Date.now() + 5_000);
    play();
    await w.push(["title"]);
    await w.apply(issue({}, { summary: "Stale", updated: "2026-12-01T10:00:00.000+0000" }));
    expect(((await w.row()) as any).title).toBe("Mine");
    setSystemTime(Date.now() + 60_000);
    await w.apply(issue({}, { summary: "Edited in Jira", updated: new Date(Date.now()).toISOString().replace("Z", "+0000") }));
    expect(((await w.row()) as any).title).toBe("Edited in Jira");
  });

  test("a status with no transition to it is left alone, and the task says why", async () => {
    const w = await world();
    await w.apply(issue());
    await w.edit({ status: "done" });
    const fake = play({ transitions: [transition("11", "Start", "In Progress", "indeterminate")] });
    await w.push(["status"]);
    expect(fake.calls.filter((c) => c.method !== "GET")).toEqual([]);
    const row: any = await w.row();
    expect(row.external.last_error).toContain("No transition from");
    expect(row.external.last_error).toContain("Done");
  });

  test("a status that has a transition runs it, once", async () => {
    const w = await world();
    await w.apply(issue());
    await w.edit({ status: "done" });
    const fake = play({ transitions: [transition("31", "Finish", "Done", "done")] });
    await w.push(["status"]);
    expect(fake.calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([{ transition: { id: "31" } }]);
    expect(((await w.row()) as any).external.last_error).toBeUndefined();
  });

  test("an issue deleted in Jira shows its 404 on the task", async () => {
    const w = await world();
    await w.apply(issue());
    await w.edit({ title: "Late edit" });
    play({ fail: (call) => (call.method === "PUT" ? { status: 404, body: { errorMessages: ["Issue does not exist"] } } : undefined) });
    const log = quiet();
    try {
      const out: any = await w.push(["title"]);
      expect(out.error).toMatch(/\b404\b/);
      expect(((await w.row()) as any).external.last_error).toMatch(/\b404\b/);
    } finally {
      log.mockRestore();
    }
  });

  test("a token that stopped working shows 401 on the task and no secret anywhere", async () => {
    const w = await world();
    await w.apply(issue());
    await w.edit({ title: "Edit" });
    play({ fail: (call) => (call.method === "PUT" ? { status: 401, text: `bad ${TOKEN} at ${BASE}` } : undefined) });
    const log = quiet();
    try {
      await w.push(["title"]);
      const stored = ((await w.row()) as any).external.last_error;
      expect(stored).toMatch(/\b401\b/);
      for (const secret of SECRETS) expect(JSON.stringify([stored, log.mock.calls])).not.toContain(secret);
    } finally {
      log.mockRestore();
    }
  });

  test("an address that is refused is never fetched, and the task shows the refusal without the address", async () => {
    const w = await world();
    await w.apply(issue());
    await w.edit({ title: "Edit" });
    await w.t.run(async (ctx) => {
      const install = (await ctx.db.query("app_installations").collect())[0];
      await ctx.db.patch(install._id, { endpoint_enc: await connectionEnc(serializeEndpoint({ base_url: "https://127.0.0.1", headers: {} }), KEY) } as any);
    });
    const fake = play();
    const log = quiet();
    try {
      await w.push(["title"]);
      const stored = ((await w.row()) as any).external.last_error as string;
      expect(stored).toBeTruthy();
      expect(stored).not.toContain("127.0.0.1");
      expect(fake.calls).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });
});

describe("a token Jira does not know", () => {
  test("a search that still answers 200 with nothing is not a healthy sync: the source is parked and the window does not move", async () => {
    const w = await world();
    globalThis.fetch = fakeJira((call) => (call.path === "/rest/api/3/myself" ? { status: 401, text: "no" } : { body: { issues: [], isLast: true } })).fetch;
    const log = quiet();
    try {
      await w.reconcile();
      const row = await w.sourceRow();
      expect(row.status).toBe("error");
      expect(row.last_error).toMatch(/\b401\b/);
      expect(row.last_synced_at).toBeUndefined();
    } finally {
      log.mockRestore();
    }
  });
});

describe("an issue moved to another project", () => {
  test("a reconcile finds the tasks Jira now keeps elsewhere and makes them gone, and leaves the rest", async () => {
    const w = await world();
    await w.apply(issue());
    await w.apply(issue({ id: "10002", key: "ENG-8" }));
    const fake = fakeJira(alive((call) => {
      const jql = String(call.body?.jql);
      if (jql.startsWith("id in (")) return { body: { issues: [{ id: "10002", key: "OPS-1", fields: { project: { id: "10050" } } }], isLast: true } };
      return { body: { issues: [], isLast: true } };
    }));
    globalThis.fetch = fake.fetch;
    await w.reconcile();
    const rows = (await w.t.run(async (ctx) => await ctx.db.query("tasks").collect())) as any[];
    const byKey = Object.fromEntries(rows.map((r) => [r.external.identifier, r]));
    expect(byKey["ENG-8"].status).toBe("dropped");
    expect(byKey["ENG-8"].external.gone).toBe(true);
    expect(byKey["ENG-7"].status).toBe("open");
    expect(byKey["ENG-7"].external.gone).toBeUndefined();
    expect(fake.calls.find((c) => String(c.body?.jql).startsWith("id in ("))!.body.jql).toBe("id in (10001,10002) AND project != 10000");
  });

  test("once gone, a task takes no more writes from here", async () => {
    const w = await world();
    await w.apply(issue());
    await w.edit({ external: { ...((await w.row()) as any).external, gone: true } });
    await w.edit({ title: "Late edit" });
    const fake = play();
    expect(await w.push(["title"])).toMatchObject({ skipped: "gone" });
    expect(fake.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});

describe("a task made here and the issue it becomes", () => {
  test("an issue created at Jira whose read-back failed is linked all the same, and the next reconcile files no second task", async () => {
    const w = await world();
    await w.t.run(async (ctx) => { await ctx.db.patch(w.ids.source, { push_new_tasks: true } as any); });
    const id = await w.t.run(async (ctx) => await ctx.db.insert("tasks", {
      user_id: w.ids.user, team_id: w.ids.team, workspace: `team:${w.ids.team}`, project_id: w.ids.project, short_id: "ct-1", title: "Fix the sync",
      task_type: "task", status: "open", priority: "medium", source: "human", created_at: NOW, updated_at: NOW, attempt_count: 0, retry_count: 0, max_retries: 3,
    } as any));
    let readable = false;
    const fake = fakeJira(alive((call) => {
      if (call.path === "/rest/api/3/project/10000") return { body: { id: "10000", issueTypes: [{ id: "3", name: "Task", hierarchyLevel: 0 }] } };
      if (call.method === "POST" && call.path === "/rest/api/3/issue") return { status: 201, body: { id: "10001", key: "ENG-7" } };
      if (call.path === "/rest/api/3/search/jql") return { body: { issues: String(call.body?.jql).startsWith("project =") ? [issue()] : [], isLast: true } };
      if (call.path === "/rest/api/3/issue/10001" && call.method === "GET") return readable ? { body: issue() } : { status: 503, body: {} };
      if (call.path.endsWith("/transitions")) return { body: { transitions: [] } };
      return undefined;
    }));
    globalThis.fetch = fake.fetch;
    const log = quiet();
    try {
      await w.t.action(internal.issueSync.pushNewTask, { task_id: id } as any);
      const linked = (await w.row()) as any;
      expect(linked.external).toMatchObject({ provider: "jira", id: sid("10001"), identifier: "ENG-7" });
      readable = true;
      await w.reconcile();
      expect(await w.t.run(async (ctx) => await ctx.db.query("tasks").collect())).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  });
});

describe("what a read does not take from the task", () => {
  test("a parent set here is still there after the issue is read again", async () => {
    const w = await world();
    await w.apply(issue());
    await w.apply(issue({ id: "10002", key: "ENG-8" }));
    const [parent, child] = (await w.t.run(async (ctx) => await ctx.db.query("tasks").collect())) as any[];
    await w.t.run(async (ctx) => { await ctx.db.patch(child._id, { parent_id: parent._id }); });
    await w.apply(issue({ id: "10002", key: "ENG-8" }, { updated: "2026-12-05T10:00:00.000+0000" }));
    const rows = (await w.t.run(async (ctx) => await ctx.db.query("tasks").collect())) as any[];
    expect(rows.find((r) => r._id === child._id).parent_id).toBe(parent._id);
  });
});

describe("a comment and the same comment as Jira writes it", () => {
  const task = async (w: Awaited<ReturnType<typeof world>>) => {
    await w.apply(issue());
    return (await w.row()) as any;
  };
  const read = (w: Awaited<ReturnType<typeof world>>, comments: any[]) =>
    w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: normalizeJiraIssue(issue(), { now: Date.now() }), comments } as any);
  const list = (...items: string[]) => ({ version: 1, type: "doc", content: [{ type: "bulletList", content: items.map((x) => ({ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: x }] }] })) }] });
  const remote = (id: string, ...items: string[]) =>
    normalizeJiraComment({ id, body: list(...items), created: "2026-12-22T09:19:35.000+0000", author: { displayName: "Ana" } }, sid("10001"), { now: NOW });
  const texts = async (w: Awaited<ReturnType<typeof world>>) => ((await w.t.run(async (ctx) => await ctx.db.query("task_comments").collect())) as any[]).map((c) => [c.external?.id ?? null, c.text]);

  test("a comment written here is the one Jira echoes, not a second, and its text is not rewritten", async () => {
    const w = await world();
    const t = await task(w);
    // A list is written as `* one`, and comes back as `- one`.
    await w.t.run(async (ctx) => { await ctx.db.insert("task_comments", { task_id: t._id, author: "Ana", text: "* one\n* two", comment_type: "note", created_at: Date.now() } as any); });
    await read(w, [remote("9001", "one", "two")]);
    expect(await texts(w)).toEqual([[sid("9001"), "* one\n* two"]]);
    await read(w, [remote("9001", "one", "two")]);
    expect(await texts(w)).toEqual([[sid("9001"), "* one\n* two"]]);
    // An edit made in Jira still comes in.
    await read(w, [remote("9001", "one", "three")]);
    expect(await texts(w)).toEqual([[sid("9001"), "- one\n- three"]]);
  });
});

describe("a comment only some people can see", () => {
  const apply = (w: Awaited<ReturnType<typeof world>>, comments: any[]) =>
    w.t.mutation(internal.issueSync.applyRemote, { source_id: w.ids.source, issue: normalizeJiraIssue(issue(), { now: Date.now() }), comments } as any);
  const remote = (id: string, extra: Record<string, any> = {}) => normalizeJiraComment({ id, body: adf(`text ${id}`), created: "2026-12-22T09:19:35.000+0000", ...extra }, sid("10001"), { now: NOW });
  const texts = async (w: Awaited<ReturnType<typeof world>>) => ((await w.t.run(async (ctx) => await ctx.db.query("task_comments").collect())) as any[]).map((c) => c.text).sort();

  test("a restricted one is never imported, and a comment that becomes restricted is taken off the task", async () => {
    const w = await world();
    await w.apply(issue());
    await apply(w, [remote("9001"), remote("9002", { visibility: { type: "role", value: "Administrators" } }), remote("9003", { jsdPublic: false })]);
    expect(await texts(w)).toEqual(["text 9001"]);
    await apply(w, [remote("9001", { visibility: { type: "group", value: "staff" } })]);
    expect(await texts(w)).toEqual([]);
  });

  test("a comment posted from here stays, though Jira keeps it as an internal one", async () => {
    const w = await world();
    await w.apply(issue());
    const t = (await w.row()) as any;
    const mine = await w.t.run(async (ctx) => await ctx.db.insert("task_comments", { task_id: t._id, author: "Ana", text: "our note", comment_type: "note", created_at: Date.now() } as any));
    await w.t.mutation(internal.issueSync.stampComment, { comment_id: mine, provider: "jira", id: sid("9004"), author: "Ana" } as any);
    await apply(w, [remote("9004", { jsdPublic: false })]);
    expect(await texts(w)).toEqual(["our note"]);
  });
});

describe("a description Jira would lose content from", () => {
  test("is not written, and the task says why while its title still goes", async () => {
    const w = await world();
    await w.apply(issue());
    await w.edit({ title: "New title", description: "Rewritten" });
    const panel = { version: 1, type: "doc", content: [{ type: "panel", attrs: { panelType: "info" }, content: [{ type: "paragraph", content: [{ type: "text", text: "Heads up" }] }] }] };
    const fake = fakeJira(alive((call) => {
      if (call.method === "GET" && call.path === "/rest/api/3/issue/10001") return { body: issue({}, { description: panel }) };
      if (call.method === "PUT") return { status: 204 };
      return undefined;
    }));
    globalThis.fetch = fake.fetch;
    await w.push(["title", "description"]);
    expect(fake.calls.find((c) => c.method === "PUT")!.body).toEqual({ fields: { summary: "New title" } });
    expect(((await w.row()) as any).external.last_error).toContain("panel");
  });
});
