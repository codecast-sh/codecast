// Teams, connections and sources on Jira sites for the engine tests (jiraSeen, jiraRestricted, jiraSharedSites).
// Credentials are built at runtime and look like nothing real (lib/issueProviders/jira.testkit.ts).
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { encryptConnectionSecret } from "./tokenConnectors";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { normalizeJiraComment, normalizeJiraIssue, scopedId, siteKey } from "./lib/issueProviders/jiraMapping";
import { CONN, EMAIL, TOKEN } from "./lib/issueProviders/jira.testkit";
import { tracked } from "./jira.settle.testkit";
import { patchWithDigests, withDigests } from "./lib/issueDigests";

export const KEY = "test-connection-secrets-key";
export const NOW = Date.parse("2026-12-10T12:00:00Z");
export const ACME = "https://acme.atlassian.net";
export const jt = (ms: number) => new Date(ms).toISOString().replace("Z", "+0000");

export async function world() {
  const t = tracked(convexTest(schema, allModules));
  /** A team on the site at `base`, with a source for `project` of it and one more person, who is on the team and in the Jira account list by email. */
  const mk = async (name: string, base: string = ACME, project = "10000", push = true) => await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name, created_at: NOW, invite_code: name });
    const user = await ctx.db.insert("users", { name, email: `${name}-${EMAIL}`, active_team_id: team });
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" });
    const proj = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: `pj-${name}`, title: name, status: "active" });
    await ctx.db.insert("app_installations", {
      provider: "jira", team_id: team, connected_by: user, access_token_enc: await encryptConnectionSecret(TOKEN, KEY),
      endpoint_enc: await encryptConnectionSecret(serializeEndpoint({ ...CONN.endpoint!, base_url: base }), KEY),
      endpoint_has: { base_url: true, headers: true }, config: { email: EMAIL }, granted_scopes: [], created_at: NOW, updated_at: NOW,
    });
    const source = await ctx.db.insert("issue_sync_sources", {
      provider: "jira", kind: "jira_project", external_id: scopedId(siteKey(base), project), external_key: "ENG", name, project_id: proj, user_id: user,
      team_id: team, workspace: `team:${team}`, status: "active", auto_spawn: false, push_new_tasks: push, created_at: NOW, updated_at: NOW,
    });
    return { team, user, project: proj, source };
  });
  const person = async (who: { team: any }, name: string, email: string) => await t.run(async (ctx: any) => {
    const user = await ctx.db.insert("users", { name, email, active_team_id: who.team });
    await ctx.db.insert("team_memberships", { user_id: user, team_id: who.team, role: "member", joined_at: NOW - 1, visibility: "full" });
    return user;
  });
  // A task as the engine reads it, its digests on its `external` (`raw` is the record a client is sent).
  const tasks = async () => (await t.run(async (ctx: any) => await Promise.all((await ctx.db.query("tasks").collect()).map((x: any) => withDigests(ctx, x))))) as any[];
  const task = async (id: any) => (await t.run(async (ctx: any) => await withDigests(ctx, await ctx.db.get(id)))) as any;
  const raw = async (id: any) => (await t.run(async (ctx: any) => await ctx.db.get(id))) as any;
  const comments = async () => (await t.run(async (ctx: any) => await ctx.db.query("task_comments").collect())) as any[];
  const src = async (id: any) => (await t.run(async (ctx: any) => await ctx.db.get(id))) as any;
  const patch = (id: any, p: any) => t.run(async (ctx: any) => { await patchWithDigests(ctx, id, p); });
  const scheduled = async () => (await t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).map((x: any) => ({ name: x.name, args: x.args })))) as any[];
  const history = async () => (await t.run(async (ctx: any) => await ctx.db.query("task_history").collect())) as any[];
  // A restriction cleans the copies of the task in scheduled steps (`sweepCopies`). A test that looks at the copies right after a read runs the due steps itself,
  // each once (a world held by `holding` never runs them on its own, and one that does would run them twice, which is safe).
  const swept = new Set<string>();
  const sweep = async () => {
    for (;;) {
      const due = (await t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((x: any) => x.name.includes("sweepCopies") && x.state.kind === "pending" && !swept.has(String(x._id)));
      if (due.length === 0) return;
      for (const job of due) {
        swept.add(String(job._id));
        await t.mutation(internal.issuePush.sweepCopies, job.args[0]);
      }
    }
  };
  const applyBare = (source: any, raw: any, cs: any[] = [], base: string = ACME, extra: Record<string, unknown> = {}) => {
    const i = normalizeJiraIssue(raw, { now: Date.now(), site: base });
    return t.mutation(internal.issueSync.applyRemote, { source_id: source, issue: i, comments: cs.map((c) => normalizeJiraComment(c, i.id, { now: Date.now() })), ...extra } as any);
  };
  const apply = async (...args: Parameters<typeof applyBare>) => {
    const result = await applyBare(...args);
    await sweep();
    return result;
  };
  const local = (who: { user: any; team: any; project: any }, over: Record<string, unknown> = {}) => t.run(async (ctx: any) => await ctx.db.insert("tasks", {
    user_id: who.user, team_id: who.team, workspace: `team:${who.team}`, project_id: who.project, short_id: "ct-1", title: "Fix the sync", task_type: "task", status: "open",
    priority: "medium", source: "human", created_at: NOW, updated_at: NOW, attempt_count: 0, retry_count: 0, max_retries: 3, ...over,
  }));
  return { t, mk, person, tasks, task, raw, comments, src, patch, scheduled, history, apply, applyBare, local, sweep };
}
export type World = Awaited<ReturnType<typeof world>>;
