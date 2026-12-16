// A source that reads only part of itself on each pull (Kaneo's comments)
// rotates by its own count of completed pulls, not by the clock, so the step
// is one per round however the pulls are spaced or overlap (issue-sync.md S13).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { encryptConnectionSecret } from "./tokenConnectors";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { roundFor } from "./lib/issueMapping";
import { TOKEN, board, fakeKaneo, task } from "./lib/issueProviders/kaneo.testkit";

const NOW = Date.parse("2026-10-13T12:00:00Z");

async function world() {
  const t = convexTest(schema, allModules);
  const source = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev", active_team_id: team } as any);
    const project = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: "pj-1", title: "Kanban", status: "active" } as any);
    return await ctx.db.insert("issue_sync_sources", {
      provider: "kaneo", kind: "kaneo_project", external_id: "proj_k1", name: "Kanban", project_id: project, user_id: user, team_id: team,
      workspace: `team:${team}`, status: "active", auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
    } as any);
  });
  const row = () => t.run(async (ctx) => (await ctx.db.get(source)) as any);
  const synced = (args: Record<string, unknown> = {}) => t.mutation(internal.issueSync.markSourceSynced, { source_id: source, ...args } as any);
  return { row, synced };
}

describe("a source's pull count", () => {
  test("each completed pull counts one, and a failed pull counts none", async () => {
    const w = await world();
    expect((await w.row()).comment_round).toBeUndefined();
    // A pull reads the round when it starts and hands it back when it ends: the first ever reads 0 (roundFor).
    const pull = async (args: Record<string, unknown> = {}) => w.synced({ round: (await w.row()).comment_round ?? 0, ...args });
    await pull();
    await pull();
    expect((await w.row()).comment_round).toBe(2);
    await pull({ error: "Kaneo: 503" });
    expect((await w.row()).comment_round).toBe(2);
    await pull();
    expect((await w.row()).comment_round).toBe(3);
  });

  test("pulls that read the same round step it once, whichever finishes first", async () => {
    // A manual Sync over the reconcile, a chain of continuations across a cron tick.
    const w = await world();
    await w.synced({ round: 0 });
    await w.synced({ round: 0 });
    expect((await w.row()).comment_round).toBe(1);
    // A pull that read the next round steps it, and a late finisher from the old one does not take it back.
    await w.synced({ round: 1 });
    await w.synced({ round: 0 });
    expect((await w.row()).comment_round).toBe(2);
  });
});

describe("a source of another provider", () => {
  test("a completed pull leaves comment_round unset when it carries no round", async () => {
    const t = convexTest(schema, allModules);
    const id = await t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
      const user = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev", active_team_id: team } as any);
      const project = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: "pj-1", title: "Repo", status: "active" } as any);
      return await ctx.db.insert("issue_sync_sources", {
        provider: "github", kind: "github_repo", external_id: "acme/app", name: "app", project_id: project, user_id: user, team_id: team,
        workspace: `team:${team}`, status: "active", auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
      } as any);
    });
    await t.mutation(internal.issueSync.markSourceSynced, { source_id: id } as any);
    const row = await t.run(async (ctx) => (await ctx.db.get(id)) as any);
    expect(row.last_synced_at).toBeGreaterThan(0);
    expect(row.comment_round).toBeUndefined();
  });
});

describe("the round a chain of continuations reads", () => {
  const KEY = "test-connection-secrets-key";
  // A host of its own: the guard keeps a host's resolved address for a minute, and another file reads the first one resolved.
const HOST = "kaneo-round.example.com";
const realFetch = globalThis.fetch;
const playKaneo = (handler: Parameters<typeof fakeKaneo>[0]) => fakeKaneo(handler, HOST);
  beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS; });
  afterEach(() => { globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

  test("a Kaneo source that never synced counts from 0, any other provider leaves it unset", () => {
    expect(roundFor({ provider: "kaneo" })).toBe(0);
    expect(roundFor({ provider: "kaneo", comment_round: 7 })).toBe(7);
    expect(roundFor({ provider: "linear" })).toBeUndefined();
    expect(roundFor({ provider: "github", comment_round: 2 })).toBe(2);
  });

  test("the first run of a never-synced Kaneo source hands its continuation round 0, so the chain cannot move windows when another pull finishes", async () => {
    const t = convexTest(schema, allModules);
    const source = await t.run(async (ctx) => {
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
      return await ctx.db.insert("issue_sync_sources", {
        provider: "kaneo", kind: "kaneo_project", external_id: "proj_k1", external_key: "ws_1", name: "Kanban", project_id: project, user_id: user, team_id: team,
        workspace: `team:${team}`, status: "active", auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
      } as any);
    });
    globalThis.fetch = playKaneo((call) => {
      if (call.path === "/api/task/tasks/proj_k1") return { body: board([task()], {}, { page: 1, totalPages: 30 }) };
      if (call.path === "/api/workspace/ws_1/members") return { body: [] };
      return undefined;
    }).fetch;
    await t.action(internal.issueSync.importSource, { source_id: source });
    const next = await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => String(f.name).includes("issueSync:importSource")));
    expect(next).toHaveLength(1);
    expect((next[0] as any).args[0]).toMatchObject({ source_id: source, hop: 1, round: 0 });
  });
});
