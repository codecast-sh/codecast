// ct-114576: a checkout cloned as https://user:pass@host/... reports that URL
// as its origin. Whatever an older CLI sends, the server stores the remote
// without userinfo (lib/remoteAddressDb.ts at the write boundary), matches
// an incoming address the way it stores it, and the backfill strips rows
// written before: dry by default, idempotent, counting rows, owners and hosts.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { makeRemoteAddressDb } from "./lib/remoteAddressDb";
import { makeFakeDb } from "./testDb";
import { computeAnalysisInputs } from "./orgInit";

setDefaultTimeout(60_000);

const fn = { api: api as any, internal: internal as any };
const PART = "r".repeat(24);
const DIRTY = `https://dev:${PART}@github.com/acme/app.git`;
const CLEAN = "https://github.com/acme/app.git";
const TOKEN = "remote-address-api-token";

const insertConv = (ctx: any, user: any, sid: string, extra: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
  user_id: user, agent_type: "claude_code", session_id: sid, started_at: 1, updated_at: 1, message_count: 1, status: "active", ...extra,
} as any);

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" });
    const ben = await ctx.db.insert("users", { name: "Ben" });
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "Test", created_at: 1, last_used_at: 1 });
    return { ana, ben, fresh: await insertConv(ctx, ana, "s-fresh", { git_root: "/w/app" }) };
  });
  return { t, ids };
}

describe("the write boundary", () => {
  test("strips every address field on insert, patch and replace, a folder move's included", async () => {
    const writes: any[][] = [];
    const db = makeRemoteAddressDb({ insert: (...a: any[]) => writes.push(a), patch: (...a: any[]) => writes.push(a), replace: (...a: any[]) => writes.push(a) });
    await db.insert("conversations", { git_remote_url: DIRTY, title: "t" });
    await db.patch("id", { git_remote_url: DIRTY });
    await db.patch("repo_sources", "id", { remote_url: DIRTY });
    await db.replace("id", { folder_move: { from_git_remote_url: DIRTY, to_git_remote_url: "git@github.com:acme/app.git" } });
    expect(writes).toEqual([
      ["conversations", { git_remote_url: CLEAN, title: "t" }],
      ["id", { git_remote_url: CLEAN }],
      ["repo_sources", "id", { remote_url: CLEAN }],
      ["id", { folder_move: { from_git_remote_url: CLEAN, to_git_remote_url: "git@github.com:acme/app.git" } }],
    ]);
  });

  test("a session an older CLI creates with its raw origin is stored stripped", async () => {
    const { t, ids } = await world();
    const id = await t.mutation(fn.api.conversations.createConversation, {
      user_id: ids.ana, agent_type: "claude_code", session_id: "s-created", project_path: "/w/app", git_root: "/w/app", git_remote_url: DIRTY, api_token: TOKEN,
    });
    const row: any = await t.run((ctx) => ctx.db.get(id));
    expect(row.git_remote_url).toBe(CLEAN);
  });

  test("an older CLI's raw origin is stored stripped, and sending it again changes nothing", async () => {
    const { t, ids } = await world();
    const send = () => t.mutation(fn.api.conversations.updateGitState, { api_token: TOKEN, conversation_id: ids.fresh, git_remote_url: DIRTY, git_branch: "main" });
    expect(await send()).toEqual({ updated: true });
    const row: any = await t.run((ctx) => ctx.db.get(ids.fresh));
    expect(row.git_remote_url).toBe(CLEAN);
    expect(await send()).toEqual({ updated: false });
  });

  test("a raw origin still finds the checkouts stored under the stripped one", async () => {
    const { t, ids } = await world();
    await t.run((ctx) => ctx.db.patch(ids.fresh, { git_remote_url: CLEAN } as any));
    const found = await t.query(fn.api.conversations.findUserLocalCheckouts, { api_token: TOKEN, git_remote_url: DIRTY });
    expect(found.map((c: any) => c.git_root)).toEqual(["/w/app"]);
  });
});

describe("remoteAddressBackfill", () => {
  async function seeded() {
    const w = await world();
    const rows = await w.t.run(async (ctx) => {
      // Raw rows as a pre-fix write left them: inserted through the unwrapped test db.
      const a = await insertConv(ctx, w.ids.ana, "s-a", { git_remote_url: DIRTY });
      const b = await insertConv(ctx, w.ids.ben, "s-b", { git_remote_url: `https://${PART}@gitlab.example.com/x/y` });
      const scp = await insertConv(ctx, w.ids.ben, "s-scp", { git_remote_url: "git@github.com:acme/app.git" });
      const plain = await insertConv(ctx, w.ids.ben, "s-plain", { git_remote_url: CLEAN });
      const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
      const source = await ctx.db.insert("repo_sources", {
        user_id: w.ids.ana, team_id: team, repository: "acme/app", root: "/w/app", remote_url: DIRTY, enabled: true, last_synced_at: 1, created_at: 1, updated_at: 1,
      } as any);
      const action = await ctx.db.insert("sync_actions", {
        scope_key: `team:${team}`, position: 1, entity_type: "conversations", entity_id: String(a), op: "upsert", ts: 1,
        patch: { git_remote_url: DIRTY, title: "x" }, access_owner: String(w.ids.ana),
      } as any);
      return { a, b, scp, plain, source, action };
    });
    return { ...w, rows };
  }

  test("a dry run counts what it would strip and writes nothing", async () => {
    const { t, rows } = await seeded();
    const conv = await t.mutation(fn.internal.remoteAddressBackfill.run, { table: "conversations" });
    expect(conv).toMatchObject({ table: "conversations", dryRun: true, done: true, totals: { rows: 2, owners: 2, hosts: 2 } });
    const a: any = await t.run((ctx) => ctx.db.get(rows.a));
    expect(a.git_remote_url).toBe(DIRTY);
  });

  test("a real auto run strips every table, leaves ssh and plain addresses alone, and a second run finds nothing", async () => {
    const { t, rows } = await seeded();
    await t.mutation(fn.internal.remoteAddressBackfill.run, { dryRun: false, auto: true });
    // Each page schedules the next one (the next table after the last page).
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 0));
      await t.finishInProgressScheduledFunctions();
    }
    const read = (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;
    expect((await read(rows.a)).git_remote_url).toBe(CLEAN);
    expect((await read(rows.b)).git_remote_url).toBe("https://gitlab.example.com/x/y");
    expect((await read(rows.scp)).git_remote_url).toBe("git@github.com:acme/app.git");
    expect((await read(rows.plain)).git_remote_url).toBe(CLEAN);
    expect((await read(rows.source)).remote_url).toBe(CLEAN);
    expect((await read(rows.action)).patch).toEqual({ git_remote_url: CLEAN, title: "x" });
    for (const table of ["repo_sources", "conversations", "sync_actions", "sync_outbox"]) {
      const again = await t.mutation(fn.internal.remoteAddressBackfill.run, { table, dryRun: false });
      expect(again.totals.rows).toBe(0);
    }
  });
});

describe("reads that pass the address on", () => {
  test("org init's git roots carry it without userinfo, as the root key too when a session has none", async () => {
    const ME = "u".repeat(31) + "m";
    const TEAM = "teams_acme" as any;
    const NOW = 1_800_000_000_000;
    const db = makeFakeDb({
      users: [{ _id: ME, name: "Me", email: "me@x.ai" }],
      team_memberships: [{ _id: "m1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 }],
      teams: [{ _id: TEAM, name: "Acme" }],
      conversations: [{
        _id: "conversations_s1", user_id: ME, team_id: TEAM, workspace: `team:${TEAM}`, status: "active", agent_type: "claude", title: "Growth", short_id: "jx1", session_id: "s1",
        project_path: "/repo/growth", git_remote_url: `https://dev:${PART}@github.com/acme/growth.git`, updated_at: NOW - 3_600_000, created_at: 1, message_count: 3,
      }],
    });
    const r = await computeAnalysisInputs({ db } as any, ME as any, TEAM, NOW);
    expect(r.git_roots).toEqual([{ git_root: "https://github.com/acme/growth.git", remote_url: "https://github.com/acme/growth.git", repo: "acme/growth", sessions: 1 }]);
  });
});
