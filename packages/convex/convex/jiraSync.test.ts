// Jira through the sync engine: a reconcile pulls the project, a push writes what changed and nothing
// else, our own write coming back changes nothing, a stale read never undoes a newer local edit, a
// workflow with no way to a status says why, a deleted issue and a token that stopped working are told
// without a secret in them (issue-sync.md S14).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { encryptConnectionSecret } from "./tokenConnectors";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { normalizeJiraIssue } from "./lib/issueProviders/jiraMapping";
import { BASE, CONN, EMAIL, SECRETS, TOKEN, adf, fakeJira, issue, transition, type JiraCall } from "./lib/issueProviders/jira.testkit";

const KEY = "test-connection-secrets-key";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const realFetch = globalThis.fetch;

beforeEach(() => {
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
});
afterEach(() => {
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
});

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: EMAIL, active_team_id: team } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" } as any);
    const project = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: "pj-1", title: "Engineering", status: "active" } as any);
    await ctx.db.insert("app_installations", {
      provider: "jira", team_id: team, connected_by: user,
      access_token_enc: await encryptConnectionSecret(TOKEN, KEY),
      endpoint_enc: await encryptConnectionSecret(serializeEndpoint(CONN.endpoint!), KEY),
      endpoint_has: { base_url: true, headers: true }, config: { email: EMAIL }, granted_scopes: [], created_at: NOW, updated_at: NOW,
    } as any);
    const source = await ctx.db.insert("issue_sync_sources", {
      provider: "jira", kind: "jira_project", external_id: "10000", external_key: "ENG", name: "ENG",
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
  const fake = fakeJira((call) => {
    const failed = state.fail?.(call);
    if (failed) return failed;
    if (call.method === "GET" && call.path === "/rest/api/3/issue/10001") return { body: issue() };
    if (call.path === "/rest/api/3/issue/10001/transitions" && call.method === "GET") return { body: { transitions: state.transitions ?? [] } };
    if (call.method === "PUT" || call.method === "POST") return { status: 204 };
    return undefined;
  });
  globalThis.fetch = fake.fetch;
  return fake;
}

describe("reconcile", () => {
  test("a first reconcile files every issue with its comments, and the next asks only for what changed, with the overlap", async () => {
    const w = await world();
    const withComment = issue({ id: "10002", key: "ENG-8" }, { comment: { comments: [{ id: "9001", body: adf("a remark"), created: "2026-12-01T10:00:00.000+0000" }], total: 1, startAt: 0, maxResults: 100 } });
    const fake = fakeJira(() => ({ body: { issues: [issue(), withComment], isLast: true } }));
    globalThis.fetch = fake.fetch;
    await w.reconcile();
    const tasks = await w.t.run(async (ctx) => await ctx.db.query("tasks").collect());
    expect(tasks.map((r: any) => r.external.identifier).sort()).toEqual(["ENG-7", "ENG-8"]);
    const comments = await w.t.run(async (ctx) => await ctx.db.query("task_comments").collect());
    expect(comments.map((c: any) => c.text)).toEqual(["a remark"]);
    expect(fake.calls[0].body.jql).toBe("project = 10000 ORDER BY updated ASC, key ASC");
    const first = await w.sourceRow();
    expect(first.last_synced_at).toBeGreaterThan(0);
    expect(first.last_error).toBeUndefined();

    setSystemTime(Date.now() + 10 * 60_000);
    await w.reconcile();
    expect(fake.calls[1].body.jql).toMatch(/^project = 10000 AND updated >= "-\d+m" ORDER BY updated ASC, key ASC$/);
    const minutes = Number(/-(\d+)m/.exec(fake.calls[1].body.jql)![1]);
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
      await ctx.db.patch(install._id, { endpoint_enc: await encryptConnectionSecret(serializeEndpoint({ base_url: "https://127.0.0.1", headers: {} }), KEY) } as any);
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
