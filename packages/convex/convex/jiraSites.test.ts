// Two Jira sites hand out the same ids. A task, a comment and a project are told apart by the site as well as
// the id, so one team's source can never read, overwrite or write to another team's issue (issue-sync.md S15).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { connectionEnc } from "./credentials.testkit";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { normalizeJiraComment, normalizeJiraIssue, siteKey } from "./lib/issueProviders/jiraMapping";
import { jiraAdapter } from "./lib/issueProviders/jira";
import { CONN as CONNECTED, EMAIL, TOKEN, adf, alive, fakeJira, issue, sid, type JiraCall } from "./lib/issueProviders/jira.testkit";
import { settle, tracked } from "./jira.settle.testkit";

const KEY = "test-connection-secrets-key";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const realFetch = globalThis.fetch;
const ALPHA = "alpha.atlassian.net";
const BETA = "beta.atlassian.net";
const refs = () => (internal as any).kaneoWebhooks;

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

/** Two teams on two sites. Both sources are project 10000 and both sites hold an issue 10001 with a comment 9001. */
async function world() {
  const t = tracked(convexTest(schema, allModules));
  const team = async (name: string, site: string) => await t.run(async (ctx: any) => {
    const teamId = await ctx.db.insert("teams", { name, created_at: NOW, invite_code: name });
    const user = await ctx.db.insert("users", { name, email: `${name}-${EMAIL}`, active_team_id: teamId });
    await ctx.db.insert("team_memberships", { user_id: user, team_id: teamId, role: "admin", joined_at: NOW - 1, visibility: "full" });
    const project = await ctx.db.insert("projects", { user_id: user, team_id: teamId, workspace: `team:${teamId}`, short_id: `pj-${name}`, title: name, status: "active" });
    await ctx.db.insert("app_installations", {
      provider: "jira", team_id: teamId, connected_by: user, access_token_enc: await connectionEnc(TOKEN, KEY),
      endpoint_enc: await connectionEnc(serializeEndpoint({ ...CONNECTED.endpoint!, base_url: `https://${site}` }), KEY),
      endpoint_has: { base_url: true, headers: true }, config: { email: EMAIL, site: siteKey(`https://${site}`) }, granted_scopes: [], created_at: NOW, updated_at: NOW,
    });
    const source = await ctx.db.insert("issue_sync_sources", {
      provider: "jira", kind: "jira_project", external_id: sid("10000", site), external_key: "ENG", name, project_id: project, user_id: user,
      team_id: teamId, workspace: `team:${teamId}`, status: "active", auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
    });
    return { team: teamId, user, project, source };
  });
  const alpha = await team("alpha", ALPHA);
  const beta = await team("beta", BETA);
  const tasks = async () => await t.run(async (ctx: any) => (await ctx.db.query("tasks").collect()) as any[]);
  const comments = async () => await t.run(async (ctx: any) => (await ctx.db.query("task_comments").collect()) as any[]);
  const read = (site: string, summary: string, extra: Record<string, any> = {}) =>
    issue({}, { summary, comment: { comments: [{ id: "9001", body: adf(`remark on ${site}`), created: "2026-12-01T10:00:00.000+0000" }], total: 1, startAt: 0, maxResults: 100 }, ...extra }, site);
  const apply = (who: { source: any }, site: string, summary: string) => {
    const raw = read(site, summary);
    const normalized = normalizeJiraIssue(raw, { now: NOW, site: `https://${site}` });
    return t.mutation(internal.issueSync.applyRemote, {
      source_id: who.source,
      issue: normalized,
      comments: raw.fields.comment.comments.map((c: any) => normalizeJiraComment(c, normalized.id, { now: NOW })),
    } as any);
  };
  return { t, alpha, beta, tasks, comments, read, apply };
}

/** One fetch for both sites: each answers only for its own host, with its own issue 10001. */
function sites(w: Awaited<ReturnType<typeof world>>, over: (call: JiraCall) => any = () => undefined) {
  const fake = fakeJira(alive((call) => {
    const mine = over(call);
    if (mine) return mine;
    const summary = call.host === ALPHA ? "Alpha secret" : "Beta secret";
    if (call.path === "/rest/api/3/search/jql") return { body: { issues: String(call.body?.jql).includes("project !=") ? [] : [w.read(call.host, summary)], isLast: true } };
    if (call.method === "GET" && call.path === "/rest/api/3/issue/10001") return { body: w.read(call.host, summary) };
    if (call.method === "GET" && call.path === "/rest/api/3/issue/10001/transitions") return { body: { transitions: [] } };
    if (call.method === "PUT" || call.method === "POST") return { status: 204 };
    return undefined;
  }), [ALPHA, BETA]);
  globalThis.fetch = fake.fetch;
  return fake;
}

describe("two sites with the same ids", () => {
  test("a reconcile of each source files its own issue 10001 and its own comment 9001, side by side", async () => {
    const w = await world();
    const fake = sites(w);
    await w.t.action(internal.issueSync.reconcileSources, {});
    const rows = await w.tasks();
    expect(rows.map((r) => [r.title, r.team_id, r.external.id, r.description]).sort()).toEqual([
      ["Alpha secret", w.alpha.team, sid("10001", ALPHA), "It drops events."],
      ["Beta secret", w.beta.team, sid("10001", BETA), "It drops events."],
    ].sort());
    const remarks = (await w.comments()).map((c) => [c.text, c.external?.id]).sort();
    expect(remarks).toEqual([[`remark on ${ALPHA}`, sid("9001", ALPHA)], [`remark on ${BETA}`, sid("9001", BETA)]].sort());
    // Each source asked its own site, and only that.
    const asked = fake.calls.filter((c) => c.path === "/rest/api/3/search/jql" && String(c.body.jql).startsWith("project ="));
    expect(asked.map((c) => c.host).sort()).toEqual([ALPHA, BETA]);
    // A second reconcile changes nothing and adds nothing.
    setSystemTime(Date.now() + 60_000);
    await w.t.action(internal.issueSync.reconcileSources, {});
    expect(await w.tasks()).toHaveLength(2);
    expect(await w.comments()).toHaveLength(2);
  });

  test("an issue one site holds is not overwritten by the same id read from the other", async () => {
    const w = await world();
    await w.apply(w.alpha, ALPHA, "Alpha secret");
    await w.apply(w.beta, BETA, "Beta secret");
    const rows = await w.tasks();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.team_id === w.alpha.team)!.title).toBe("Alpha secret");
    expect(rows.find((r) => r.team_id === w.beta.team)!.title).toBe("Beta secret");
  });

  test("a delivery to one source reads its own site, and never touches the task the other site holds", async () => {
    const w = await world();
    await w.apply(w.alpha, ALPHA, "Alpha secret");
    const fake = sites(w);
    // Beta holds nothing yet: its delivery reads Beta (after the wait a new issue gets) and files its own task.
    expect(await w.t.action(refs().onJiraDelivery, { source_id: w.beta.source, event: "jira:issue_updated", issue_id: "10001", deferred: true })).toEqual({ applied: true });
    expect(fake.calls.every((c) => c.host === BETA)).toBe(true);
    const rows = await w.tasks();
    expect(rows.map((r) => r.title).sort()).toEqual(["Alpha secret", "Beta secret"]);
    expect(rows.find((r) => r.team_id === w.alpha.team)!.external.id).toBe(sid("10001", ALPHA));
  });

  test("a push goes to the site the task came from, and a task of another site is refused before anything is sent", async () => {
    const w = await world();
    await w.apply(w.alpha, ALPHA, "Alpha secret");
    const [task] = await w.tasks();
    await w.t.run(async (ctx: any) => { await ctx.db.patch(task._id, { title: "Alpha, renamed" }); });
    const fake = sites(w);
    expect(await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"] })).toEqual({ pushed: ["title"] });
    expect(fake.calls.every((c) => c.host === ALPHA)).toBe(true);
    expect(fake.calls.find((c) => c.method === "PUT")!.body).toEqual({ fields: { summary: "Alpha, renamed" } });

    // The same task, as if its source's team had connected the other site: nothing is written there.
    await w.t.run(async (ctx: any) => {
      const install = (await ctx.db.query("app_installations").collect()).find((i: any) => i.team_id === w.alpha.team);
      await ctx.db.patch(install._id, { endpoint_enc: await connectionEnc(serializeEndpoint({ ...CONNECTED.endpoint!, base_url: `https://${BETA}` }), KEY) });
    });
    const other = sites(w);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      await w.t.run(async (ctx: any) => { await ctx.db.patch(task._id, { title: "Alpha, again" }); });
      const out: any = await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"] });
      expect(out.error).toContain("another site");
      expect(other.calls.filter((c) => c.method !== "GET")).toEqual([]);
      // A reconcile with that connection reads nothing either.
      await w.t.action(internal.issueSync.reconcileSources, {});
      expect(other.calls.filter((c) => c.host === BETA && c.path.includes("search") && String(c.body.jql).startsWith("project = 10000")).length).toBeLessThanOrEqual(1);
      expect((await w.tasks()).find((r) => r._id === task._id)!.title).toBe("Alpha, again");
    } finally {
      log.mockRestore();
    }
  });

  test("the adapter refuses an id of another site, for a read, a push and a comment", async () => {
    const jira = sites(await world());
    const CONN = { ...CONNECTED, endpoint: { ...CONNECTED.endpoint!, base_url: `https://${ALPHA}` } };
    const foreign = { provider: "jira" as const, id: sid("10001", BETA), identifier: "ENG-7", project_id: sid("10000", BETA) };
    const fresh = { title: "T", description: "", status: "open", labels: [], assignee_emails: [], assignee_cleared: false };
    await expect(jiraAdapter.pushTask({}, CONN, { ...fresh, external: foreign }, new Set(["title"]))).rejects.toThrow("another site");
    await expect(jiraAdapter.pushComment(CONN, foreign, "hi")).rejects.toThrow("another site");
    await expect(jiraAdapter.pull(CONN, { provider: "jira", kind: "jira_project", external_id: sid("10000", BETA), user_id: "u" as any } as any, { resume: {}, maxPages: 1 }, async () => {})).rejects.toThrow("another site");
    expect(jira.calls.filter((c) => c.method !== "GET" || c.path.includes("search"))).toEqual([]);
  });
});
