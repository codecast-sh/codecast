// Issue sync feed rows follow the task's workspace: a row lands in a team's
// feed only when the task is filed in that team's workspace. Runs the real
// inbound path (applyRemote) for every provider, then the backfill.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { getFunctionName } from "convex/server";
import schema from "./schema";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { maybeDelegate, recordFeedEvent } from "./lib/issueSyncDelegation";

setDefaultTimeout(30_000);

const NOW = Date.parse("2026-12-01T12:00:00Z");
const PROVIDERS = [
  { provider: "linear", kind: "linear_team", external_id: "team_abc" },
  { provider: "github", kind: "github_repo", external_id: "acme/widgets" },
  { provider: "kaneo", kind: "kaneo_project", external_id: "proj_k1" },
] as const;
type Provider = (typeof PROVIDERS)[number]["provider"];

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const other = await ctx.db.insert("teams", { name: "Other", created_at: NOW, invite_code: "other" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev", active_team_id: team } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1, visibility: "full" } as any);
    const project = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: "pj-1", title: "Widgets", status: "active" } as any);
    return { team, other, user, project };
  });
  let n = 0;
  const task = (fields: Record<string, unknown>) => t.run((ctx) => ctx.db.insert("tasks", {
    user_id: ids.user, short_id: `ct-${++n}`, title: "Old title", task_type: "task", status: "open", priority: "medium",
    source: "import", attempt_count: 0, retry_count: 0, max_retries: 3, created_at: NOW, updated_at: NOW, ...fields,
  } as any));
  const source = (provider: Provider, scope: Record<string, unknown>) => t.run((ctx) => ctx.db.insert("issue_sync_sources", {
    ...PROVIDERS.find((p) => p.provider === provider)!, name: "Widgets", project_id: ids.project, user_id: ids.user,
    status: "active", auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW, ...scope,
  } as any));
  return { t, ids, task, source, events: () => t.run((ctx) => ctx.db.query("external_events").collect()) };
}

const issueOf = (provider: Provider) => ({
  provider, id: "i_1", identifier: "ISS-1", url: "https://example.dev/ISS-1", title: "New title", description: "",
  status: "open", priority: "medium", labels: [], remote_updated_at: NOW + 1_000,
});
const externalOf = (provider: Provider) => ({
  provider, id: "i_1", identifier: "ISS-1", url: "https://example.dev/ISS-1", remote_updated_at: NOW, synced_at: NOW,
});

/** One inbound edit of a task filed as `fields`, through a source scoped as `scope`: the feed rows it leaves. */
async function inbound(
  provider: Provider,
  shape: (ids: { team: Id<"teams">; user: Id<"users"> }) => { task: Record<string, unknown>; source: Record<string, unknown> },
) {
  const w = await world();
  const { task, source } = shape(w.ids);
  await w.task({ ...task, external: externalOf(provider) });
  const source_id = await w.source(provider, source);
  await w.t.mutation(internal.issueSync.applyRemote, { source_id, issue: issueOf(provider), event_kind: "issue_edited" } as any);
  await new Promise((r) => setTimeout(r, 0));
  await w.t.finishInProgressScheduledFunctions();
  return { ...w, rows: await w.events() };
}

describe.each(PROVIDERS.map((p) => p.provider))("an inbound %s event", (provider) => {
  test("on a personal task routed to a team writes no feed row", async () => {
    const { rows } = await inbound(provider, ({ team, user }) => ({
      task: { team_id: team, workspace: `user:${user}` },
      source: { workspace: `user:${user}` },
    }));
    expect(rows).toEqual([]);
  });

  test("on a personal task from a team's source writes no feed row", async () => {
    const { rows } = await inbound(provider, ({ team, user }) => ({
      task: { workspace: `user:${user}` },
      source: { team_id: team, workspace: `team:${team}` },
    }));
    expect(rows).toEqual([]);
  });

  test("on a team task writes the team's feed row", async () => {
    const { rows, ids } = await inbound(provider, ({ team }) => ({
      task: { team_id: team, workspace: `team:${team}` },
      source: { team_id: team, workspace: `team:${team}` },
    }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ team_id: ids.team, source: provider, kind: "issue_edited", title: "New title" });
  });
});

test("only the team's own key files a feed row: missing, unknown and another team's do not", async () => {
  const filed = async (workspace: string | undefined) => {
    const calls: any[] = [];
    const ctx = { scheduler: { runAfter: async (_ms: number, fn: any) => { calls.push(getFunctionName(fn)); } } };
    await recordFeedEvent(ctx, null, { _id: "task_1", team_id: "team_a", workspace }, issueOf("linear") as any, "issue_edited", NOW);
    return calls;
  };
  expect(await filed("team:team_a")).toEqual(["externalEvents:record"]);
  for (const key of [undefined, "", "restricted:x", "team:team_b"]) expect(await filed(key)).toEqual([]);
});

test("delegation starts a session only on a task the source's owner can open", async () => {
  const w = await world();
  const sourceId = await w.source("linear", { team_id: w.ids.team, workspace: `team:${w.ids.team}`, auto_spawn: true });
  const teammate = await w.t.run((ctx) => ctx.db.insert("users", { name: "Bo", email: "bo@acme.dev" } as any));
  const started = async (fields: Record<string, unknown>) => {
    const id = await w.task(fields);
    return await w.t.run(async (ctx) => {
      const calls: string[] = [];
      const scheduler = { runAfter: async (_ms: number, fn: any) => { calls.push(getFunctionName(fn)); } };
      await maybeDelegate({ db: ctx.db, scheduler }, (await ctx.db.get(sourceId)) as any, await ctx.db.get(id), { ...issueOf("linear"), labels: ["agent"] } as any);
      return calls.length;
    });
  };
  expect(await started({ user_id: teammate, workspace: `user:${teammate}` })).toBe(0);
  expect(await started({ user_id: teammate, workspace: `team:${w.ids.team}` })).toBe(1);
  expect(await started({ workspace: `user:${w.ids.user}` })).toBe(1);
});

describe("issueFeedWorkspaceBackfill", () => {
  async function seeded() {
    const w = await world();
    const { team, other, user } = w.ids;
    const gone = await w.task({ team_id: team, workspace: `team:${team}` });
    const tasks = {
      ours: await w.task({ team_id: team, workspace: `team:${team}` }),
      unstamped: await w.task({ team_id: team }),
      personal: await w.task({ team_id: team, workspace: `user:${user}` }),
      elsewhere: await w.task({ team_id: team, workspace: `team:${other}` }),
      gone,
    };
    const rows = await w.t.run(async (ctx) => {
      await ctx.db.delete(gone);
      let n = 0;
      const row = (fields: Record<string, unknown>) => ctx.db.insert("external_events", {
        team_id: team, kind: "issue_edited", title: "t", dedupe_key: `k${++n}`, created_at: NOW + n, ...fields,
      } as any);
      const issue = (provider: Provider, id: Id<"tasks">) => row({ source: provider, issue: { provider, key: "ISS-1" }, task_id: id, task_ids: [id] });
      return {
        ours: await issue("linear", tasks.ours),
        unstamped: await issue("github", tasks.unstamped),
        // A commit that names a personal task is git activity, not an issue row.
        commit: await row({ source: "github", kind: "commit", task_id: tasks.personal, task_ids: [tasks.personal] }),
        personal: await issue("linear", tasks.personal),
        elsewhere: await issue("kaneo", tasks.elsewhere),
        gone: await issue("github", tasks.gone),
      };
    });
    const run = (args: Record<string, unknown> = {}) => w.t.action(internal.issueFeedWorkspaceBackfill.run, { numItems: 2, ...args } as any);
    const left = async () => (await w.events()).map((e) => String(e._id)).sort();
    return { ...w, rows, run, left };
  }
  const kept = (rows: Record<string, unknown>) => [rows.ours, rows.unstamped, rows.commit].map(String).sort();

  test("defaults to a dry run: counts by team and provider across pages, and writes nothing", async () => {
    const { run, left, rows, ids } = await seeded();
    const out = await run();
    expect(out).toMatchObject({ dryRun: true, issueRows: 5, scanned: 6 });
    expect([...out.found].sort((a, b) => a.provider.localeCompare(b.provider))).toEqual([
      { team_id: ids.team, provider: "github", otherWorkspace: 0, taskGone: 1 },
      { team_id: ids.team, provider: "kaneo", otherWorkspace: 1, taskGone: 0 },
      { team_id: ids.team, provider: "linear", otherWorkspace: 1, taskGone: 0 },
    ]);
    expect(await left()).toEqual(Object.values(rows).map(String).sort());
  });

  test("the real run removes those rows only, and a second run finds none", async () => {
    const { run, left, rows } = await seeded();
    expect((await run({ dryRun: false })).found).toHaveLength(3);
    expect(await left()).toEqual(kept(rows));
    expect((await run({ dryRun: false })).found).toEqual([]);
    expect(await left()).toEqual(kept(rows));
  });
});
