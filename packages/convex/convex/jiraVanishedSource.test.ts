// A source that is removed while its pull or delivery is running is no workspace to read into. The read finishes and applies
// to nothing: it must not reach a task of another team that syncs the same issue (issue-sync.md S15).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { normalizeKaneoTask, type KaneoContext } from "./lib/issueProviders/kaneoMapping";
import { task as kaneoTask, COLUMNS } from "./lib/issueProviders/kaneo.testkit";
import { normalizeJiraIssue } from "./lib/issueProviders/jiraMapping";
import { alive, fakeJira, issue } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { settle, tracked } from "./jira.settle.testkit";

const realFetch = globalThis.fetch;
const refs = () => (internal as any).kaneoWebhooks;
let log: ReturnType<typeof spyOn>;
beforeEach(() => {
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
  log = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await settle();
  log.mockRestore();
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
});

/** Two teams that each sync project 10000 of one site, each holding issue 10001, and then alpha removes its source. */
async function twoTeams() {
  const w = await world();
  const a = await w.mk("alpha", undefined, "10000", false);
  const b = await w.mk("beta", undefined, "10000", false);
  await w.apply(a.source, issue({}, { summary: "Alpha item", updated: jt(NOW) }));
  await w.apply(b.source, issue({}, { summary: "Beta item", updated: jt(NOW) }));
  const titles = async () => (await w.tasks()).map((t) => `${t.team_id === a.team ? "alpha" : "beta"}:${t.title}`).sort();
  const remove = () => w.t.run(async (ctx: any) => { await ctx.db.delete(a.source); });
  expect(await titles()).toEqual(["alpha:Alpha item", "beta:Beta item"]);
  return { w, a, b, titles, remove };
}

describe("a Jira read for a source that is gone", () => {
  test("applies to nothing, and no other team's task takes it", async () => {
    const { w, a, titles, remove } = await twoTeams();
    await remove();
    const out = await w.apply(a.source, issue({}, { summary: "Renamed in Jira", updated: jt(NOW + 60_000) }));
    expect(out).toEqual({ skipped: "no_source" });
    expect(await titles()).toEqual(["alpha:Alpha item", "beta:Beta item"]);
  });

  test("a pull whose source is removed while it reads leaves both teams' tasks as they were", async () => {
    const { w, a, titles, remove } = await twoTeams();
    const fake = fakeJira(alive((c) => (c.path.endsWith("/search/jql") ? { body: { issues: [issue({}, { summary: "Renamed in Jira", updated: jt(NOW + 60_000) })], isLast: true } } : undefined)));
    let removed = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!removed && new URL(String(input)).pathname.endsWith("/search/jql")) { removed = true; await remove(); }
      return await fake.fetch(input, init);
    }) as typeof fetch;
    await w.t.action(internal.issueSync.importSource, { source_id: a.source, since: NOW - 1000 });
    expect(removed).toBe(true);
    expect(await titles()).toEqual(["alpha:Alpha item", "beta:Beta item"]);
  });

  test("a delivery whose source is removed while it reads leaves both teams' tasks as they were", async () => {
    const { w, a, titles, remove } = await twoTeams();
    const fake = fakeJira(alive((c) => (c.method === "GET" && c.path === "/rest/api/3/issue/10001" ? { body: issue({}, { summary: "Renamed in Jira", updated: jt(NOW + 60_000) }) } : undefined)));
    let removed = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!removed && new URL(String(input)).pathname === "/rest/api/3/issue/10001") { removed = true; await remove(); }
      return await fake.fetch(input, init);
    }) as typeof fetch;
    await w.t.action(refs().onJiraDelivery, { source_id: a.source, event: "jira:issue_updated", issue_id: "10001", deferred: true });
    expect(removed).toBe(true);
    expect(await titles()).toEqual(["alpha:Alpha item", "beta:Beta item"]);
  });

  test("a read with no source at all names no workspace, so on a site that teams share it finds no task", async () => {
    const { w, titles } = await twoTeams();
    const out = await w.t.mutation(internal.issueSync.applyRemote, {
      issue: normalizeJiraIssue(issue({}, { summary: "Renamed in Jira", updated: jt(NOW + 60_000) }), { now: Date.now(), site: "https://acme.atlassian.net" }),
    } as any);
    expect(out).toEqual({ skipped: "no_source" });
    expect(await titles()).toEqual(["alpha:Alpha item", "beta:Beta item"]);
  });
});

describe("the same for a provider whose ids are one row each, whatever the workspace", () => {
  const CTX: KaneoContext = { projectId: "proj_k1", projectSlug: "KAN", workspaceId: "ws_1", columns: COLUMNS, memberEmails: new Map() };
  const read = (over: Record<string, any>) => normalizeKaneoTask(kaneoTask(over), { ...CTX, now: Date.now() });

  test("a source that is gone applies to nothing: the lookup by id alone is not made for it", async () => {
    const t = tracked(convexTest(schema, allModules));
    const a = await t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "alpha", created_at: NOW, invite_code: "alpha" });
      const user = await ctx.db.insert("users", { name: "alpha", email: "alpha@acme.dev", active_team_id: team });
      await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" });
      const project = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: "pj-a", title: "alpha", status: "active" });
      const source = await ctx.db.insert("issue_sync_sources", {
        provider: "kaneo", kind: "kaneo_project", external_id: "proj_k1", external_key: "ws_1", name: "alpha", project_id: project, user_id: user, team_id: team,
        workspace: `team:${team}`, status: "active", auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
      });
      return { team, source };
    });
    const apply = (title: string) => t.mutation(internal.issueSync.applyRemote, { source_id: a.source, issue: read({ title }) } as any);
    await apply("Alpha item");
    await t.run(async (ctx: any) => { await ctx.db.delete(a.source); });
    expect(await apply("Renamed on Kaneo")).toEqual({ skipped: "no_source" });
    const titles = ((await t.run(async (ctx: any) => await ctx.db.query("tasks").collect())) as any[]).map((r) => r.title);
    expect(titles).toEqual(["Alpha item"]);
  });
});
