// What a person lends a team ends when they leave it: a mod they wrote and share, a connection of theirs that serves an
// issue source, their GitHub name on a pull request, and the alerts a target sends its publisher. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";
import { connectionForWork } from "./oauthConnectors";
import { githubDeliveryServesSource } from "./lib/issueSyncAccess";

setDefaultTimeout(60_000);

const ANA = "a".repeat(64);
const BEN = "b".repeat(64);
const NOW = Date.now();

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const db = ctx.db as any;
    const team = await db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "x" });
    const person = async (name: string, token: string) => {
      const id = await db.insert("users", { name, github_access_token: ["tok", name].join("-"), github_scopes: ["repo"] });
      await db.insert("team_memberships", { user_id: id, team_id: team, role: "member", joined_at: NOW });
      await db.insert("api_tokens", { user_id: id, token_hash: await hashToken(token), name: "cli", created_at: NOW, last_used_at: NOW });
      return id;
    };
    const ana = await person("Ana", ANA);
    const ben = await person("Ben", BEN);
    const mod = await db.insert("mods", {
      user_id: ana, team_id: team, shared: true, name: "union", title: "Union", manifest: { objects: [{ prefix: "bug", title: "Bug" }] }, code: "", local_code: "x", local_hash: "h",
      rev: 1, version: 0, enabled: true, created_at: NOW, updated_at: NOW,
    });
    return { team, ana, ben, mod };
  });
  const leaves = (user: string) => t.run(async (ctx) => {
    for (const m of await ctx.db.query("team_memberships").collect()) if (String(m.user_id) === String(user)) await ctx.db.delete(m._id);
  });
  return { t, ...ids, leaves, ben$: t.withIdentity({ subject: `${ids.ben}|test` } as any) };
}

describe("a shared mod whose author left the team", () => {
  const seen = async (w: Awaited<ReturnType<typeof world>>) => ({
    list: (await w.ben$.query(api.mods.webList, { team_id: w.team })).length,
    guide: ((await w.t.query(api.mods.cliGuide, { api_token: BEN })) as any).mods.length,
    kinds: ((await w.t.query(api.modObjects.cliKinds, { api_token: BEN })) as any).kinds.length,
    server: !!(await w.t.query(internal.modServer.modFor, { mod_id: w.mod, user_id: w.ben })),
    call: await w.ben$.mutation(api.modCalls.webCall, { mod_id: w.mod, method: "refs" }).then(() => true, () => false),
  });

  test("runs for nobody on the team, and again once they are back", async () => {
    const w = await world();
    const running = { list: 1, guide: 1, kinds: 1, server: true, call: true };
    expect(await seen(w)).toEqual(running);
    await w.leaves(w.ana);
    expect(await seen(w)).toEqual({ list: 0, guide: 0, kinds: 0, server: false, call: false });
    // The author keeps it as their own.
    expect(((await w.t.query(api.mods.cliList, { api_token: ANA })) as any).mods).toHaveLength(1);
    await w.t.run((ctx) => ctx.db.insert("team_memberships", { user_id: w.ana, team_id: w.team, role: "member", joined_at: NOW } as any));
    expect(await seen(w)).toEqual(running);
  });
});

describe("an issue source added by someone who left", () => {
  test("no longer reads through their own connection; the team's own still serves", async () => {
    const w = await world();
    const conn = (fields: any) => w.t.run((ctx) => ctx.db.insert("app_installations", { provider: "linear", connected_by: w.ana, access_token_enc: "enc", granted_scopes: [], created_at: NOW, updated_at: NOW, ...fields } as any));
    const mine = await conn({ scope_user_id: w.ana });
    const forWork = () => w.t.run(async (ctx) => (await connectionForWork(ctx, "linear", { team_id: w.team, user_id: w.ana }))?._id ?? null);
    expect(await forWork()).toBe(mine);
    await w.leaves(w.ana);
    expect(await forWork()).toBeNull();
    expect(await w.t.run(async (ctx) => (await connectionForWork(ctx, "linear", { user_id: w.ana }))?._id)).toBe(mine);
    const teams = await conn({ team_id: w.team });
    expect(await forWork()).toBe(teams);
  });

  test("their GitHub installation neither serves the source nor delivers to it", async () => {
    const w = await world();
    await w.t.run((ctx) => ctx.db.insert("github_app_installations", {
      installation_id: 7, account_login: "ana", account_type: "User", account_id: 1, scope_user_id: w.ana, installed_by_user_id: w.ana,
      repository_selection: "all", created_at: NOW, updated_at: NOW,
    } as any));
    const source = { user_id: w.ana, team_id: w.team, workspace: `team:${w.team}` };
    const serves = () => w.t.run((ctx) => githubDeliveryServesSource(ctx, source, { installation: { id: 7 } }, "ana/app"));
    const lent = () => w.t.query(internal.githubApp.getPersonalInstallationForRepo, { repository: "ana/app", user_id: w.ana, team_id: w.team });
    expect([await serves(), (await lent())?.installation_id]).toEqual([true, 7]);
    await w.leaves(w.ana);
    expect([await serves(), await lent()]).toEqual([false, null]);
    expect((await w.t.query(internal.githubApp.getPersonalInstallationForRepo, { repository: "ana/app", user_id: w.ana }))?.installation_id).toBe(7);
  });
});

test("a pull request comment goes out under a session owner's name only while they are on its team", async () => {
  const w = await world();
  const args = await w.t.run(async (ctx) => {
    const db = ctx.db as any;
    const conversation_id = await db.insert("conversations", { user_id: w.ana, agent_type: "claude_code", session_id: "s1", title: "Work", started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, status: "active" });
    const pr_id = await db.insert("pull_requests", { team_id: w.team, github_pr_id: 1, repository: "acme/app", number: 3, title: "PR", body: "", state: "open", author_github_username: "ana", head_ref: "b", base_ref: "main", linked_session_ids: [conversation_id], created_at: NOW, updated_at: NOW });
    return { pr_id, conversation_id, repository: "acme/app", pr_number: 3 };
  });
  await w.leaves(w.ana);
  expect(await w.t.mutation(internal.githubWebhooks.postPRCommentIfNeeded, args)).toMatchObject({ posted: false, reason: expect.stringContaining("not on this pull request's team") });
});
