// A Jira delivery is a nudge: the handler reads the issue again through the source's own connection and
// applies what Jira holds now. Nothing is written without a read, an issue another source holds is never
// touched, each source has its own signing secret, an unsigned delivery is refused, and no secret reaches
// a stored error, a log line or the answer (issue-sync.md S15).
import { LAZY_ROUTE_GROUPS } from "./lib/httpLazyGroups";
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import { createHmac } from "node:crypto";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { connectionDec, connectionEnc } from "./credentials.testkit";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { siteKey } from "./lib/issueProviders/jiraMapping";
import { jiraWebhook } from "./lib/jiraHttp";
import { jiraAdapter } from "./lib/issueProviders/jira";
import { BASE, CONN, EMAIL, sid, SECRETS, TOKEN, adf, alive, fakeJira, issue, type JiraCall } from "./lib/issueProviders/jira.testkit";
import { settle, tracked } from "./jira.settle.testkit";

const KEY = "test-connection-secrets-key";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const realFetch = globalThis.fetch;
const refs = () => (internal as any).kaneoWebhooks;
const SECRET = ["whk", "secret", "0042"].join("-");

beforeEach(() => {
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
});
afterEach(async () => {
  await settle();
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
  delete process.env.CONVEX_SITE_URL;
});

/** A workspace with a team connection to Jira and one synced project. */
async function world(sourceOver: Record<string, any> = {}) {
  const t = tracked(convexTest(schema, allModules));
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: EMAIL, active_team_id: team } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" } as any);
    const project = await ctx.db.insert("projects", {
      user_id: user, team_id: team, workspace: `team:${team}`, short_id: "pj-1", title: "Engineering", status: "active",
    } as any);
    await ctx.db.insert("app_installations", {
      provider: "jira",
      team_id: team,
      connected_by: user,
      access_token_enc: await connectionEnc(TOKEN, KEY),
      endpoint_enc: await connectionEnc(serializeEndpoint(CONN.endpoint!), KEY),
      endpoint_has: { base_url: true, headers: true },
      config: { email: EMAIL, site: siteKey(CONN.endpoint!.base_url) },
      granted_scopes: [],
      created_at: NOW,
      updated_at: NOW,
    } as any);
    const source = await ctx.db.insert("issue_sync_sources", {
      provider: "jira", kind: "jira_project", external_id: sid("10000"), external_key: "ENG", name: "ENG",
      project_id: project, user_id: user, team_id: team, workspace: `team:${team}`, status: "active",
      webhook_secret_enc: await connectionEnc(SECRET, KEY),
      auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
      ...sourceOver,
    } as any);
    return { team, user, project, source };
  });
  const tasks = () => t.run(async (ctx) => await ctx.db.query("tasks").collect());
  const sourceRow = () => t.run(async (ctx) => await ctx.db.get(ids.source));
  const deliver = (event: string, issue_id = "10001", extra: Record<string, any> = {}, source_id: any = ids.source) =>
    t.action(refs().onJiraDelivery, { source_id, event, issue_id, deferred: true, ...extra });
  return { t, ids, tasks, sourceRow, deliver };
}

/** Jira with one issue, answering every read the handler makes. */
function jira(opts: { issue?: any; fail?: (call: JiraCall) => any; comments?: any[] } = {}) {
  // A failure the test names comes before the answer for who the token is, so a test can make that one fail too.
  const answer = alive((call) => {
    if (call.method === "GET" && call.path === "/rest/api/3/issue/10001") {
      const current = opts.issue ?? issue();
      return { body: opts.comments ? { ...current, fields: { ...current.fields, comment: { comments: opts.comments, total: opts.comments.length, startAt: 0, maxResults: 100 } } } : current };
    }
    return undefined;
  });
  const fake = fakeJira((call) => opts.fail?.(call) ?? answer(call));
  globalThis.fetch = fake.fetch;
  return fake;
}
const GONE = (call: JiraCall) => (call.path === "/rest/api/3/issue/10001" ? { status: 404, body: { errorMessages: ["Issue does not exist"] } } : undefined);

describe("onJiraDelivery", () => {
  test("a created issue is read again from Jira and filed into the project, by reads only", async () => {
    const w = await world();
    const fake = jira();
    expect(await w.deliver("jira:issue_created")).toEqual({ applied: true });
    const rows = await w.tasks();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Fix the sync", status: "open" });
    expect(rows[0].external).toMatchObject({ provider: "jira", id: sid("10001"), identifier: "ENG-7", source_id: w.ids.source });
    expect(rows[0].external.id).toBe(sid("10001"));
    expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
    expect(fake.calls.every((c) => c.headers.get("authorization") === `Basic ${btoa(`${EMAIL}:${TOKEN}`)}`)).toBe(true);
    expect((await w.sourceRow())?.last_webhook_at).toBeGreaterThan(0);
  });

  test("an update changes the task to what Jira holds now, whatever the delivery said", async () => {
    const w = await world();
    jira();
    await w.deliver("jira:issue_created");
    jira({ issue: issue({}, { summary: "Renamed in Jira", status: { name: "Done", statusCategory: { key: "done" } }, updated: "2026-12-11T10:00:00.000+0000" }) });
    expect(await w.deliver("jira:issue_updated")).toEqual({ applied: true });
    const row = (await w.tasks())[0];
    expect(row).toMatchObject({ title: "Renamed in Jira", status: "done" });
  });

  test("a comment event brings the comment in, and a deleted one is applied as every provider's is: the copy here stays", async () => {
    const w = await world();
    const c = { id: "9001", body: adf("first remark"), author: { accountId: "a1", displayName: "Ada" }, created: "2026-12-01T10:00:00.000+0000", updated: "2026-12-01T10:00:00.000+0000" };
    jira();
    await w.deliver("jira:issue_created");
    jira({ comments: [c] });
    setSystemTime(Date.now() + 10_000);
    expect(await w.deliver("comment_created", "10001", { comment_id: "9001" })).toEqual({ applied: true });
    const live = await w.t.run(async (ctx) => await ctx.db.query("task_comments").collect());
    expect(live.map((r: any) => r.text ?? r.content)).toContain("first remark");
    jira({ comments: [] });
    setSystemTime(Date.now() + 10_000);
    expect(await w.deliver("comment_deleted", "10001", { comment_id: "9001" })).toEqual({ applied: true });
    const after = await w.t.run(async (ctx) => await ctx.db.query("task_comments").collect());
    expect(after.map((r: any) => r.text)).toEqual(["first remark"]);
  });

  test("an issue Jira announced as deleted, and still answers 404 for to a signed-in account, is gone, and only that says so", async () => {
    const w = await world();
    jira();
    await w.deliver("jira:issue_created");
    jira({ fail: (call) => (call.path === "/rest/api/3/issue/10001" ? { status: 503, text: "later" } : undefined) });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const failed: any = await w.deliver("jira:issue_deleted");
      expect(failed.error).toBeTruthy();
      expect((await w.tasks())[0].status).not.toBe("dropped");
    } finally {
      log.mockRestore();
    }
    jira({ fail: GONE });
    expect(await w.deliver("jira:issue_deleted")).toEqual({ applied: true });
    expect((await w.tasks())[0].status).toBe("dropped");
    expect((await w.tasks())[0].external.gone).toBe(true);
  });

  test("a delivery for an issue we hold nothing of, and that Jira no longer has, is dropped quietly", async () => {
    const w = await world();
    jira({ fail: GONE });
    expect(await w.deliver("jira:issue_deleted")).toEqual({ skipped: "no_task" });
    expect(await w.tasks()).toHaveLength(0);
  });

  test("an issue that now sits in another project is not this source's", async () => {
    const w = await world();
    jira({ issue: issue({}, { project: { id: "10050", key: "OPS", name: "Operations" } }) });
    expect(await w.deliver("jira:issue_updated")).toEqual({ skipped: "other_project" });
    expect(await w.tasks()).toHaveLength(0);
  });

  test("a task another source holds is never touched, whatever the delivery says", async () => {
    const w = await world();
    jira();
    await w.deliver("jira:issue_created");
    const other = await w.t.run(async (ctx) => await ctx.db.insert("issue_sync_sources", {
      provider: "jira", kind: "jira_project", external_id: sid("10000"), name: "ENG again",
      project_id: w.ids.project, user_id: w.ids.user, team_id: w.ids.team, workspace: `team:${w.ids.team}`, status: "active",
      auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
    } as any));
    const fake = jira({ issue: issue({}, { summary: "Hijacked" }) });
    expect(await w.deliver("jira:issue_updated", "10001", {}, other)).toEqual({ skipped: "foreign_task" });
    expect((await w.tasks())[0].title).toBe("Fix the sync");
    expect(fake.calls).toEqual([]);
  });

  test("an event we do not sync, a paused source and a source that is not Jira's change nothing and read nothing", async () => {
    const w = await world();
    const fake = jira();
    expect(await w.deliver("worklog_created")).toEqual({ skipped: "unhandled_event" });
    await w.t.run(async (ctx) => { await ctx.db.patch(w.ids.source, { status: "paused" }); });
    expect(await w.deliver("jira:issue_updated")).toEqual({ skipped: "source_paused" });
    const github = await w.t.run(async (ctx) => await ctx.db.insert("issue_sync_sources", {
      provider: "github", kind: "github_repo", external_id: "acme/app", name: "acme/app",
      project_id: w.ids.project, user_id: w.ids.user, team_id: w.ids.team, workspace: `team:${w.ids.team}`, status: "active",
      auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
    } as any));
    expect(await w.deliver("jira:issue_updated", "10001", {}, github)).toEqual({ skipped: "no_source" });
    expect(fake.calls).toEqual([]);
    expect(await w.tasks()).toHaveLength(0);
  });

  test("a token that stops working leaves the task as it is, and the stored answer holds no secret", async () => {
    const w = await world();
    jira();
    await w.deliver("jira:issue_created");
    jira({ fail: (call) => (call.path.startsWith("/rest/api/3/issue/") ? { status: 401, text: `denied ${TOKEN} for ${BASE}` } : undefined) });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const out: any = await w.deliver("jira:issue_updated");
      expect(out.error).toMatch(/\b401\b/);
      const everything = JSON.stringify([out, log.mock.calls]);
      for (const secret of SECRETS) expect(everything).not.toContain(secret);
    } finally {
      log.mockRestore();
    }
    expect((await w.tasks())[0].title).toBe("Fix the sync");
  });

  test("an address that is refused is an error with no address in it, and nothing is written", async () => {
    const w = await world();
    process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS = "";
    globalThis.fetch = fakeJira(() => ({ body: issue() }), "other.example.com").fetch;
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const out: any = await w.deliver("jira:issue_updated");
      expect(out.error).toBeTruthy();
      expect(JSON.stringify(out)).not.toContain(TOKEN);
    } finally {
      log.mockRestore();
    }
    expect(await w.tasks()).toHaveLength(0);
  });
});

describe("what a delivery does not conclude from a 404", () => {
  const quiet = () => spyOn(console, "error").mockImplementation(() => {});

  test("an update whose issue cannot be read keeps the task and says on it that the account may have lost access", async () => {
    const w = await world();
    jira();
    await w.deliver("jira:issue_created");
    jira({ fail: GONE });
    expect(await w.deliver("jira:issue_updated")).toEqual({ skipped: "unreadable" });
    const row = (await w.tasks())[0];
    expect(row.status).toBe("open");
    expect(row.external.gone).toBeUndefined();
    expect(row.external.last_error).toContain("not there for this account");
    expect(row.external.last_error).toContain("ENG-7");
  });

  test("a deleted event whose 404 comes with a token Jira no longer knows is no deletion", async () => {
    const w = await world();
    jira();
    await w.deliver("jira:issue_created");
    jira({ fail: (call) => (call.path === "/rest/api/3/issue/10001" ? { status: 404, body: {} } : call.path === "/rest/api/3/myself" ? { status: 401, text: "no" } : undefined) });
    const log = quiet();
    try {
      const out: any = await w.deliver("jira:issue_deleted");
      expect(out.error).toMatch(/\b401\b/);
    } finally {
      log.mockRestore();
    }
    const row = (await w.tasks())[0];
    expect(row.status).toBe("open");
    expect(row.external.gone).toBeUndefined();
  });

  test("a deleted event that Jira confirms, to an account it knows, drops the task and marks it gone", async () => {
    const w = await world();
    jira();
    await w.deliver("jira:issue_created");
    jira({ fail: GONE });
    expect(await w.deliver("jira:issue_deleted")).toEqual({ applied: true });
    const row = (await w.tasks())[0];
    expect(row.status).toBe("dropped");
    expect(row.external.gone).toBe(true);
  });
});

describe("an issue that is not in the source's project any more", () => {
  const moved = () => jira({ issue: issue({}, { project: { id: "10050", key: "OPS", name: "Operations" } }) });

  test("a delivery for a task we hold reads the new project and makes the task gone, once", async () => {
    const w = await world();
    jira();
    await w.deliver("jira:issue_created");
    moved();
    expect(await w.deliver("jira:issue_updated", "10001", { project: "10050" })).toEqual({ applied: true });
    const row = (await w.tasks())[0];
    expect(row.status).toBe("dropped");
    expect(row.external.gone).toBe(true);
    expect(row.external.project_id).toBe(sid("10000"));
    // Told again, nothing more happens.
    expect(await w.deliver("jira:issue_updated", "10001", { project: "10050" })).toEqual({ skipped: "changed" });
  });

  test("a task that is gone is not written to by a push, and its comments are not sent", async () => {
    const w = await world();
    jira();
    await w.deliver("jira:issue_created");
    moved();
    await w.deliver("jira:issue_updated");
    const task = (await w.tasks())[0];
    const fake = jira();
    const out: any = await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"] });
    expect(out.error).toBeUndefined();
    expect(fake.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  test("a delivery for an issue we do not hold that names another project is dropped without a read", async () => {
    const w = await world();
    const fake = jira();
    expect(await w.deliver("jira:issue_updated", "10001", { project: "10050" })).toEqual({ skipped: "other_project" });
    expect(fake.calls).toEqual([]);
  });
});

describe("an issue created here is announced before it is linked", () => {
  test("a delivery for an issue we hold nothing of waits, reads nothing, and is run again after a delay", async () => {
    const w = await world();
    const fake = jira();
    expect(await w.t.action(refs().onJiraDelivery, { source_id: w.ids.source, event: "jira:issue_created", issue_id: "10001" })).toEqual({ skipped: "deferred" });
    expect(fake.calls).toEqual([]);
    expect(await w.tasks()).toHaveLength(0);
    const queued = await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect());
    const later = queued.filter((q: any) => q.name.includes("onJiraDelivery"));
    expect(later).toHaveLength(1);
    expect(later[0].args[0]).toMatchObject({ issue_id: "10001", event: "jira:issue_created", deferred: true });
    expect(later[0].scheduledTime - Date.now()).toBeGreaterThan(10_000);
  });

  test("a deleted announcement is not waited for, and one for a task we hold is applied at once", async () => {
    const w = await world();
    jira();
    await w.deliver("jira:issue_created");
    const fake = jira({ issue: issue({}, { summary: "Renamed", updated: "2026-12-11T10:00:00.000+0000" }) });
    expect(await w.t.action(refs().onJiraDelivery, { source_id: w.ids.source, event: "jira:issue_updated", issue_id: "10001" })).toEqual({ applied: true });
    expect(fake.calls.length).toBeGreaterThan(0);
    jira({ fail: GONE });
    expect(await w.t.action(refs().onJiraDelivery, { source_id: w.ids.source, event: "jira:issue_deleted", issue_id: "10999" })).toEqual({ skipped: "no_task" });
  });
});

describe("a comment only some people can see", () => {
  const visible = { id: "9001", body: adf("for everyone"), author: { displayName: "Ada" }, created: "2026-12-01T10:00:00.000+0000", updated: "2026-12-01T10:00:00.000+0000" };
  const hidden = { id: "9002", body: adf("for admins"), author: { displayName: "Ada" }, created: "2026-12-01T10:00:00.000+0000", updated: "2026-12-01T10:00:00.000+0000", visibility: { type: "role", value: "Administrators" } };
  const texts = async (w: Awaited<ReturnType<typeof world>>) => (await w.t.run(async (ctx: any) => await ctx.db.query("task_comments").collect())).map((c: any) => c.text).sort();

  test("is not brought in, and one that becomes restricted is taken away", async () => {
    const w = await world();
    jira();
    await w.deliver("jira:issue_created");
    jira({ comments: [visible, { ...hidden, visibility: undefined }] });
    setSystemTime(Date.now() + 10_000);
    await w.deliver("jira:issue_updated");
    expect(await texts(w)).toEqual(["for admins", "for everyone"]);
    // The second comment is restricted from now on.
    jira({ comments: [visible, hidden] });
    setSystemTime(Date.now() + 10_000);
    await w.deliver("comment_updated", "10001", { comment_id: "9002" });
    expect(await texts(w)).toEqual(["for everyone"]);
    // And a restricted one that was never here is never made.
    setSystemTime(Date.now() + 10_000);
    await w.deliver("comment_created", "10001", { comment_id: "9002" });
    expect(await texts(w)).toEqual(["for everyone"]);
  });
});

describe("the delivery route", () => {
  const body = JSON.stringify({ webhookEvent: "jira:issue_updated", issue: { id: "10001", fields: { project: { id: "10000" }, summary: "Secret title" } } });
  const sign = (raw: string, secret = SECRET, method = "sha256") => `${method}=${createHmac("sha256", secret).update(raw).digest("hex")}`;

  async function call(w: Awaited<ReturnType<typeof world>>, raw: string, headers: Record<string, string>, source: string | null = String(w.ids.source)) {
    const scheduled: Array<{ args: any }> = [];
    const ctx = {
      runQuery: (fn: any, args: any) => w.t.query(fn, args),
      scheduler: { runAfter: async (_ms: number, _fn: unknown, args: any) => void scheduled.push({ args }) },
    };
    const url = `https://codecast.example/api/webhooks/jira${source === null ? "" : `?source=${encodeURIComponent(source)}`}`;
    const response: Response = await (jiraWebhook as any)._handler(ctx, new Request(url, { method: "POST", body: raw, headers }));
    return { response, scheduled };
  }

  test("a delivery signed with the source's own secret schedules the handler with ids and nothing else", async () => {
    const w = await world();
    const { response, scheduled } = await call(w, body, { "X-Hub-Signature": sign(body) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(scheduled).toEqual([{ args: { source_id: w.ids.source, event: "jira:issue_updated", issue_id: "10001", project: "10000" } }]);
    expect(JSON.stringify(scheduled)).not.toContain("Secret title");
  });

  test("a comment delivery names its issue by the comment's address when the body has no issue, and carries the comment id", async () => {
    const w = await world();
    const raw = JSON.stringify({ webhookEvent: "comment_deleted", comment: { id: "9001", self: `${BASE}/rest/api/2/issue/10001/comment/9001` } });
    const { scheduled } = await call(w, raw, { "X-Hub-Signature": sign(raw) });
    expect(scheduled).toEqual([{ args: { source_id: w.ids.source, event: "comment_deleted", issue_id: "10001", comment_id: "9001" } }]);
  });

  test("an unsigned delivery, a wrong secret, a changed body and another hash method are all refused alike, and nothing is scheduled", async () => {
    const w = await world();
    const otherSecret = ["other", "secret", "77"].join("-");
    for (const headers of [{}, { "X-Hub-Signature": sign(body, otherSecret) }, { "X-Hub-Signature": sign(body + " ") }, { "X-Hub-Signature": sign(body, SECRET, "sha1") }]) {
      const { response, scheduled } = await call(w, body, headers);
      expect(response.status).toBe(401);
      expect(scheduled).toEqual([]);
    }
  });

  test("a source that does not exist or has no secret answers exactly as a wrong signature does", async () => {
    const w = await world();
    const bare = await world({ webhook_secret_enc: undefined });
    const refusals = [
      await call(w, body, { "X-Hub-Signature": sign(body) }, "not-an-id"),
      await call(w, body, { "X-Hub-Signature": sign(body) }, null),
      await call(bare, body, { "X-Hub-Signature": sign(body) }),
      await call(w, body, { "X-Hub-Signature": "nope" }),
      await call(w, body, {}),
    ];
    for (const { response, scheduled } of refusals) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Invalid signature" });
      expect(scheduled).toEqual([]);
    }
  });

  test("a bad body under a good signature is a 400, another project's issue is left to the handler, and a body with no ids is skipped", async () => {
    const w = await world();
    const junk = "not json";
    expect((await call(w, junk, { "X-Hub-Signature": sign(junk) })).response.status).toBe(400);
    const elsewhere = JSON.stringify({ webhookEvent: "jira:issue_updated", issue: { id: "10001", fields: { project: { id: "10050" } } } });
    // The route cannot tell a moved issue from one of another project: the handler holds the tasks and decides.
    const handed = await call(w, elsewhere, { "X-Hub-Signature": sign(elsewhere) });
    expect(await handed.response.json()).toEqual({ ok: true });
    expect(handed.scheduled).toEqual([{ args: { source_id: w.ids.source, event: "jira:issue_updated", issue_id: "10001", project: "10050" } }]);
    const hostile = JSON.stringify({ webhookEvent: "jira:issue_updated", issue: { id: "10001/../x" } });
    expect(await (await call(w, hostile, { "X-Hub-Signature": sign(hostile) })).response.json()).toEqual({ skipped: "malformed" });
    const bare = JSON.stringify({ webhookEvent: "jira:issue_updated" });
    const malformed = await call(w, bare, { "X-Hub-Signature": sign(bare) });
    expect(await malformed.response.json()).toEqual({ skipped: "malformed" });
    expect(malformed.scheduled).toEqual([]);
  });

  test("the signature is checked the same way whether or not the source exists", async () => {
    const w = await world();
    const bare = await world({ webhook_secret_enc: undefined });
    const verify = spyOn(jiraAdapter, "verifyWebhook");
    try {
      for (const [world, source] of [[w, "not-an-id"], [w, null], [bare, undefined], [w, undefined]] as const) {
        verify.mockClear();
        const { response } = await call(world, body, { "X-Hub-Signature": sign(body) }, source === undefined ? String(world.ids.source) : source);
        expect(verify).toHaveBeenCalledTimes(1);
        if (world === bare || typeof source === "string" || source === null) expect(response.status).toBe(401);
      }
    } finally {
      verify.mockRestore();
    }
  });

  test("a deployment with no connection key says so with a 500 for every target, so Jira retries once it is set", async () => {
    const w = await world();
    delete process.env.CONNECTION_SECRETS_KEY;
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const source of [String(w.ids.source), "not-an-id", null]) {
        const { response, scheduled } = await call(w, body, { "X-Hub-Signature": sign(body) }, source);
        expect(response.status).toBe(500);
        expect(scheduled).toEqual([]);
      }
    } finally {
      log.mockRestore();
    }
  });

  test("a Kaneo source's secret does not open the Jira route", async () => {
    const w = await world();
    await w.t.run(async (ctx) => { await ctx.db.patch(w.ids.source, { provider: "kaneo", kind: "kaneo_project" } as any); });
    const { response, scheduled } = await call(w, body, { "X-Hub-Signature": sign(body) });
    expect(response.status).toBe(401);
    expect(scheduled).toEqual([]);
  });

  test("the route is registered in http.ts", async () => {
    expect(await Bun.file(`${import.meta.dir}/http.ts`).text()).toContain("registerLazyRoutes(http, LAZY_ROUTE_GROUPS.issueWebhooks.routes, LAZY_ROUTE_GROUPS.issueWebhooks.load)");
    expect(LAZY_ROUTE_GROUPS.issueWebhooks.routes).toContainEqual({ path: "/api/webhooks/jira", method: "POST" });
  });
});

describe("setting up a Jira source's webhook", () => {
  const asOwner = (w: Awaited<ReturnType<typeof world>>) => w.t.withIdentity({ subject: `${w.ids.user}|sess` });

  test("shows the address to give Jira and the secret once, and keeps the secret encrypted", async () => {
    process.env.CONVEX_SITE_URL = "https://site.example.com/";
    const w = await world({ webhook_secret_enc: undefined });
    const out: any = await asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source });
    expect(out.url).toBe(`https://site.example.com/api/webhooks/jira?source=${w.ids.source}`);
    expect(out.secret).toMatch(/^[0-9a-f]{64}$/);
    const row: any = await w.sourceRow();
    expect(JSON.stringify(row)).not.toContain(out.secret);
    expect(await connectionDec(row.webhook_secret_enc, KEY)).toBe(out.secret);
    const listed: any[] = await asOwner(w).query(api.issueSync.listSources, {});
    expect(listed[0].webhook_set).toBe(true);
    expect(listed[0]).not.toHaveProperty("webhook_secret_enc");
  });

  test("a second setup is refused unless it rotates", async () => {
    process.env.CONVEX_SITE_URL = "https://site.example.com";
    const w = await world({ webhook_secret_enc: undefined });
    const first: any = await asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source });
    const refused: any = await asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source });
    expect(refused.code).toBe("already_set");
    const rotated: any = await asOwner(w).action(api.kaneoWebhooks.setupWebhook, { source_id: w.ids.source, rotate: true });
    expect(rotated.secret).not.toBe(first.secret);
  });
});
