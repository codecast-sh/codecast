// What a Jira write leaves of the person's work: a description Jira holds that Markdown cannot write back stays ours until
// Jira's own moves, a failed assignee lookup stops nothing after it, and a create that could not move the status says so
// (issue-sync.md S14).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { encryptConnectionSecret } from "./tokenConnectors";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { adfLoss } from "./lib/issueProviders/adfLoss";
import { CREATE_DEADLINE_MS, jiraAdapter, withDeadline } from "./lib/issueProviders/jira";
import { canonicalDescription, normalizeJiraIssue, scopedId, siteKey, textHash } from "./lib/issueProviders/jiraMapping";
import { CONN, EMAIL, TOKEN, adf, alive, fakeJira, issue, sid, transition } from "./lib/issueProviders/jira.testkit";
import type { TaskPushInfo } from "./lib/issueProviders/types";

const KEY = "test-connection-secrets-key";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const realFetch = globalThis.fetch;
const ACME = "https://acme.atlassian.net";
const jt = (ms: number) => new Date(ms).toISOString().replace("Z", "+0000");
let log: ReturnType<typeof spyOn>;

beforeEach(() => {
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
  log = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  log.mockRestore();
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
});

const doc = (...content: any[]) => ({ version: 1, type: "doc", content });
const para = (...content: any[]) => ({ type: "paragraph", content });
const text = (t: string, marks?: any[]) => ({ type: "text", text: t, ...(marks ? { marks } : {}) });

describe("what counts as a description Markdown cannot write back", () => {
  test("a difference of whitespace alone is none: a trailing space, an empty paragraph, a bold run ending in a space, a trailing line break", () => {
    expect(adfLoss(doc(para(text("Plain words "))))).toBeUndefined();
    expect(adfLoss(doc(para(text("Plain words")), { type: "paragraph" }))).toBeUndefined();
    expect(adfLoss(doc(para(text("Plain ", [{ type: "strong" }]), text("words"))))).toBeUndefined();
    expect(adfLoss(doc(para(text("Plain words"), { type: "hardBreak" }), para(text("Next"))))).toBeUndefined();
  });

  test("a pasted link that Jira shows as a card is the same link", () => {
    expect(adfLoss(doc(para(text("See "), { type: "inlineCard", attrs: { url: "https://x.dev/a" } })))).toBeUndefined();
  });

  test("a panel, a colour and a macro are still lost", () => {
    expect(adfLoss(doc({ type: "panel", attrs: { panelType: "info" }, content: [para(text("Heads up"))] }))).toContain("panel");
    expect(adfLoss(doc(para(text("red", [{ type: "textColor", attrs: { color: "#ff0000" } }]))))).toContain("textColor");
  });
});

describe("a description Jira holds that would not come back whole", () => {
  const panel = doc({ type: "panel", attrs: { panelType: "info" }, content: [para(text("Heads up"))] });

  async function world() {
    const t = convexTest(schema, allModules);
    const a = await t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "alpha", created_at: NOW, invite_code: "alpha" });
      const user = await ctx.db.insert("users", { name: "alpha", email: `alpha-${EMAIL}`, active_team_id: team });
      await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" });
      const project = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: "pj-a", title: "alpha", status: "active" });
      await ctx.db.insert("app_installations", {
        provider: "jira", team_id: team, connected_by: user, access_token_enc: await encryptConnectionSecret(TOKEN, KEY),
        endpoint_enc: await encryptConnectionSecret(serializeEndpoint({ ...CONN.endpoint!, base_url: ACME }), KEY),
        endpoint_has: { base_url: true, headers: true }, config: { email: EMAIL }, granted_scopes: [], created_at: NOW, updated_at: NOW,
      });
      const source = await ctx.db.insert("issue_sync_sources", {
        provider: "jira", kind: "jira_project", external_id: scopedId(siteKey(ACME), "10000"), external_key: "ENG", name: "alpha", project_id: project, user_id: user,
        team_id: team, workspace: `team:${team}`, status: "active", auto_spawn: false, push_new_tasks: true, created_at: NOW, updated_at: NOW,
      });
      return { team, user, project, source };
    });
    const tasks = async () => await t.run(async (ctx: any) => (await ctx.db.query("tasks").collect()) as any[]);
    const patch = (id: any, p: any) => t.run(async (ctx: any) => { await ctx.db.patch(id, p); });
    const apply = (raw: any) => {
      const i = normalizeJiraIssue(raw, { now: Date.now(), site: ACME });
      return t.mutation(internal.issueSync.applyRemote, { source_id: a.source, issue: i, comments: [] } as any);
    };
    const history = async () => (await t.run(async (ctx: any) => await ctx.db.query("task_history").collect())) as any[];
    return { t, a, tasks, patch, apply, history };
  }

  test("a description written here survives a later title push and Jira's echo of it, and the note stays", async () => {
    const w = await world();
    await w.apply(issue({}, { description: panel }));
    const [task] = await w.tasks();
    globalThis.fetch = fakeJira(alive((c) => (c.method === "PUT" ? { status: 204 } : c.path.endsWith("/10001") ? { body: issue({}, { description: panel }) } : undefined))).fetch;
    await w.patch(task._id, { description: "An hour of careful writing" });
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["description"] });
    let now = (await w.tasks())[0];
    expect(now.description).toBe("An hour of careful writing");
    expect(now.external.last_error).toContain("panel");
    // The next push (of the title) clears nothing the person should still hear, and sends no description.
    setSystemTime(Date.now() + 60_000);
    await w.patch(task._id, { title: "New title" });
    const put = Date.now();
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"] });
    now = (await w.tasks())[0];
    expect(now.external.last_error).toContain("panel");
    // Jira's echo of the title push carries its old description and a newer time: it is no edit.
    await w.apply(issue({}, { summary: "New title", description: panel, updated: jt(put + 1000) }));
    now = (await w.tasks())[0];
    expect(now.description).toBe("An hour of careful writing");
    expect(now.title).toBe("New title");
    expect(now.external.last_error).toContain("panel");
  });

  test("once Jira's description changes it applies, the text it replaces is in the history, and the note goes", async () => {
    const w = await world();
    await w.apply(issue({}, { description: panel }));
    const [task] = await w.tasks();
    globalThis.fetch = fakeJira(alive((c) => (c.method === "PUT" ? { status: 204 } : c.path.endsWith("/10001") ? { body: issue({}, { description: panel }) } : undefined))).fetch;
    await w.patch(task._id, { description: "An hour of careful writing" });
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["description"] });
    setSystemTime(Date.now() + 60_000);
    await w.apply(issue({}, { description: adf("Someone fixed it in Jira"), updated: jt(Date.now() + 1000) }));
    const now = (await w.tasks())[0];
    expect(now.description).toBe("Someone fixed it in Jira");
    expect(now.external.last_error).toBeUndefined();
    const traced = (await w.history()).find((h) => h.field === "description");
    expect(traced?.old_value).toContain("An hour of careful writing");
  });

  test("the digest of a text moves with the text", () => {
    expect(textHash("a")).toBe(textHash("a"));
    expect(textHash("a")).not.toBe(textHash("b"));
  });

  test("a description of ours that equals what Jira holds raises no note, though Jira's cannot be written back", async () => {
    const w = await world();
    await w.apply(issue({}, { description: panel }));
    const [task] = await w.tasks();
    globalThis.fetch = fakeJira(alive((c) => (c.method === "PUT" ? { status: 204 } : c.path.endsWith("/10001") ? { body: issue({}, { description: panel }) } : undefined))).fetch;
    const out: any = await jiraAdapter.pushTask({}, CONN, { ...pushInfo({ description: task.description ?? "" }) }, new Set(["title"]));
    expect(out.refused).toBeUndefined();
  });

  test("nor does one whose Markdown reads differently on a second pass (a list inside a table cell)", async () => {
    const w = await world();
    const text = (t: string) => ({ type: "paragraph", content: [{ type: "text", text: t }] });
    const list = { type: "bulletList", content: [{ type: "listItem", content: [text("a")] }] };
    const table = { type: "doc", version: 1, content: [{ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [list, text("b")] }] }] }] };
    await w.apply(issue({}, { description: table }));
    const [task] = await w.tasks();
    expect(canonicalDescription(task.description)).not.toBe(task.description);
    globalThis.fetch = fakeJira(alive((c) => (c.method === "PUT" ? { status: 204 } : c.path.endsWith("/10001") ? { body: issue({}, { description: table }) } : undefined))).fetch;
    const out: any = await jiraAdapter.pushTask({}, CONN, { ...pushInfo({ description: task.description }) }, new Set(["title"]));
    expect(out.refused).toBeUndefined();
  });
});

const pushInfo = (over: Partial<TaskPushInfo> = {}): TaskPushInfo => ({
  external: { provider: "jira", id: sid("10001"), identifier: "ENG-7", project_id: sid("10000") },
  title: "Fix the sync",
  description: "It drops events.",
  status: "open",
  labels: [],
  assignee_cleared: false,
  assignee_emails: [],
  ...over,
});

describe("an assignee that could not be set", () => {
  const route = (assignable: { status: number; body?: any }) => fakeJira(alive((c) => {
    if (c.path === "/rest/api/3/user/assignable/search") return assignable;
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") return { body: issue({}, { status: { id: "1", name: "To Do", statusCategory: { key: "new" } } }) };
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001/transitions") return { body: { transitions: [transition("31", "Start", "In Progress", "indeterminate")] } };
    if (c.method === "POST" && c.path === "/rest/api/3/issue/10001/transitions") return { status: 204 };
    if (c.method === "PUT") return { status: 204 };
    return undefined;
  }));

  test("the lookup names the issue by its id, since the id is what the push holds", async () => {
    const fake = route({ status: 200, body: [] });
    globalThis.fetch = fake.fetch;
    await jiraAdapter.pushTask({}, CONN, pushInfo({ assignee_emails: ["ada@acme.dev"] }), new Set(["assignee"]));
    const ask = fake.calls.find((c) => c.path === "/rest/api/3/user/assignable/search")!;
    expect(ask.query.get("issueId")).toBe("10001");
    expect(ask.query.has("issueKey")).toBe(false);
  });

  test("a refusal does not stop the status move after it, and the note says what was not sent", async () => {
    const fake = route({ status: 400, body: { errorMessages: ["bad request"] } });
    globalThis.fetch = fake.fetch;
    const out: any = await jiraAdapter.pushTask({}, CONN, pushInfo({ title: "Renamed", status: "in_progress", assignee_emails: ["ada@acme.dev"] }), new Set(["title", "assignee", "status"]));
    expect(out.pushed).toBe(true);
    expect(out.refused.note).toContain("the assignee was not changed");
    expect(fake.calls.some((c) => c.method === "POST" && c.path.endsWith("/transitions"))).toBe(true);
    expect(fake.calls.some((c) => c.method === "PUT")).toBe(true);
  });

  test("a rate limit is not given up on: it is thrown, for the retry", async () => {
    globalThis.fetch = route({ status: 429, body: {} }).fetch;
    await expect(jiraAdapter.pushTask({}, CONN, pushInfo({ assignee_emails: ["ada@acme.dev"] }), new Set(["assignee"]))).rejects.toThrow();
  });
});

describe("the work a create does after the issue exists", () => {
  test("has one deadline, and past it the id is still returned", async () => {
    expect(CREATE_DEADLINE_MS).toBeLessThan(20_000);
    expect(await withDeadline(Promise.resolve(7), 1_000)).toBe(7);
    let late: (v: number) => void = () => {};
    const hung = new Promise<number>((resolve) => { late = resolve; });
    await expect(withDeadline(hung, 5)).rejects.toThrow("deadline");
    late(1);
    // A failure that comes after the deadline is nobody's unhandled rejection.
    await expect(withDeadline(new Promise<number>((_, reject) => setTimeout(() => reject(new Error("boom")), 20)), 5)).rejects.toThrow("deadline");
    await new Promise((r) => setTimeout(r, 40));
  });

  test("a status no transition reaches is kept on the task as a note, and a later read does not move the task back", async () => {
    const t = convexTest(schema, allModules);
    const a = await t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "alpha", created_at: NOW, invite_code: "alpha" });
      const user = await ctx.db.insert("users", { name: "alpha", email: `alpha-${EMAIL}`, active_team_id: team });
      await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" });
      const project = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: "pj-a", title: "alpha", status: "active" });
      await ctx.db.insert("app_installations", {
        provider: "jira", team_id: team, connected_by: user, access_token_enc: await encryptConnectionSecret(TOKEN, KEY),
        endpoint_enc: await encryptConnectionSecret(serializeEndpoint({ ...CONN.endpoint!, base_url: ACME }), KEY),
        endpoint_has: { base_url: true, headers: true }, config: { email: EMAIL }, granted_scopes: [], created_at: NOW, updated_at: NOW,
      });
      const source = await ctx.db.insert("issue_sync_sources", {
        provider: "jira", kind: "jira_project", external_id: scopedId(siteKey(ACME), "10000"), external_key: "ENG", name: "alpha", project_id: project, user_id: user,
        team_id: team, workspace: `team:${team}`, status: "active", auto_spawn: false, push_new_tasks: true, created_at: NOW, updated_at: NOW,
      });
      const task = await ctx.db.insert("tasks", {
        user_id: user, team_id: team, workspace: `team:${team}`, project_id: project, short_id: "ct-1", title: "Fix the sync", task_type: "task", status: "in_progress",
        priority: "medium", source: "human", created_at: NOW, updated_at: NOW, attempt_count: 0, retry_count: 0, max_retries: 3,
      });
      return { source, task };
    });
    const fresh = () => issue({}, { updated: jt(Date.now() - 5_000) });
    globalThis.fetch = fakeJira(alive((c) => {
      if (c.path.includes("/project/")) return { body: { id: "10000", issueTypes: [{ id: "2", name: "Task" }] } };
      if (c.method === "POST" && c.path === "/rest/api/3/issue") return { status: 201, body: { id: "10001", key: "ENG-7" } };
      if (c.path.endsWith("/transitions")) return { body: { transitions: [] } };
      if (c.path.endsWith("/10001")) return { body: fresh() };
      return undefined;
    })).fetch;
    expect(await t.action(internal.issueSync.pushNewTask, { task_id: a.task } as any)).toEqual({ created: "ENG-7" });
    const after = async () => (await t.run(async (ctx: any) => await ctx.db.get(a.task))) as any;
    expect((await after()).external.last_error).toContain("ENG-7");
    expect((await after()).status).toBe("in_progress");
    // Jira reads To Do again, as it did before: ours stands, with its note.
    const i = normalizeJiraIssue(fresh(), { now: Date.now(), site: ACME });
    await t.mutation(internal.issueSync.applyRemote, { source_id: a.source, issue: i, comments: [] } as any);
    expect((await after()).status).toBe("in_progress");
    expect((await after()).external.last_error).toContain("ENG-7");
  });
});
