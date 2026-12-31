// GitHub org sync invites; it never writes another person's membership, role,
// team pointer or account. Each invited person joins through joinTeam.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { githubConnectOffer } from "@codecast/shared/contracts/githubScopes";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

let requests: string[] = [];
beforeEach(() => { requests = []; });

const MEMBERS = [
  { id: 1, login: "ada" },
  { id: 2, login: "ben" },
  { id: 3, login: "cy" },
  { id: 4, login: "dee" },
];

/** GitHub, answering the org routes for a caller whose own membership in the organization is `mine`. */
function stubGitHub(mine: { state: string; role: string } | null, members = MEMBERS) {
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    if (url.pathname.startsWith("/user/memberships/orgs/")) return mine ? Response.json(mine) : new Response("{}", { status: 404 });
    if (url.pathname === "/orgs/acme/members") return Response.json(url.searchParams.get("page") === "1" ? members : []);
    // What the sync used to read per member; answered so the old code runs too.
    if (url.pathname.startsWith("/orgs/acme/memberships/")) return Response.json({ role: "admin" });
    return Response.json(MEMBERS);
  }) as any;
}

async function world(limits: { documentsRead: number } | false = false) {
  const t = convexTest({ schema, modules: allModules, transactionLimits: limits });
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada", email: "ada@acme.test", github_id: "1", github_access_token: ["ada", "token"].join("-"), github_scopes: ["repo", "read:org"] } as any);
    const ben = await ctx.db.insert("users", { name: "Ben", email: "ben@home.test", emailVerificationTime: 1, github_id: "2" } as any);
    const cy = await ctx.db.insert("users", { name: "Cy", email: "cy@home.test", github_id: "3" } as any); // address never proven
    return { ada, ben, cy };
  });
  const as = (id: any) => t.withIdentity({ subject: `${id}|session` } as any);
  await as(ids.ada).mutation(api.teams.createTeam, { name: "Acme" } as any);
  const teamId = await t.run(async (ctx) => (await ctx.db.query("teams").first())!._id);
  const sync = (org_name = "acme") => as(ids.ada).action(api.teams.syncGithubOrg, { requesting_user_id: ids.ada, org_name });
  const snapshot = () => t.run(async (ctx) => ({
    users: (await ctx.db.query("users").collect()).map((u) => ({ id: u._id, team_id: u.team_id, active_team_id: u.active_team_id, role: u.role })),
    memberships: (await ctx.db.query("team_memberships").collect()).map((m) => ({ user: m.user_id, role: m.role })),
  }));
  const invites = () => t.run((ctx) => ctx.db.query("team_invites").collect());
  return { t, ids, as, teamId, sync, snapshot, invites };
}

describe("GitHub org sync", () => {
  test("invites into the team the caller named, not the one their account points at", async () => {
    const w = await world();
    await w.as(w.ids.ada).mutation(api.teams.createTeam, { name: "Rockets" } as any);
    const teams = await w.t.run((ctx) => ctx.db.query("teams").collect());
    const pointer = (await w.snapshot()).users.find((u) => u.id === w.ids.ada)!.team_id;
    const named = teams.find((team) => team._id !== pointer)!._id;
    stubGitHub({ state: "active", role: "admin" });
    await w.as(w.ids.ada).action(api.teams.syncGithubOrg, { requesting_user_id: w.ids.ada, org_name: "acme", team_id: named });
    const invites = await w.invites();
    expect(invites.length).toBeGreaterThan(0);
    expect(invites.every((i) => i.team_id === named)).toBe(true);
    // Naming a team is no way into one: the caller must administer it.
    const other = await w.t.run((ctx) => ctx.db.insert("teams", { name: "Theirs", invite_code: "theirs1", created_at: 1 } as any));
    await expect(w.as(w.ids.ada).action(api.teams.syncGithubOrg, { requesting_user_id: w.ids.ada, org_name: "acme", team_id: other })).rejects.toThrow("Only admins");
  });

  test("writes no account, membership, role or team pointer, and leaves one invite", async () => {
    const w = await world();
    stubGitHub({ state: "active", role: "admin" });
    const before = await w.snapshot();
    const out = await w.sync();
    expect(await w.snapshot()).toEqual(before);
    expect(out.invited).toEqual([{ github_username: "ben" }]);
    expect(out.imported).toEqual([]);
    expect(out.total).toBe(4);
    expect(out.skipped.map((s) => s.github_username)).toEqual(["ada", "cy", "dee"]);
    expect(await w.invites()).toMatchObject([{ email: "ben@home.test", team_id: w.teamId, invited_by: w.ids.ada }]);
    // The caller learns who was invited by GitHub login, never at which address.
    expect(JSON.stringify(out)).not.toContain("home.test");
  });

  test("an invited person joins as a member when they accept", async () => {
    const w = await world();
    stubGitHub({ state: "active", role: "admin" });
    await w.sync();
    const code = (await w.invites())[0].invite_code;
    await w.as(w.ids.ben).mutation(api.teams.joinTeam, { invite_code: code } as any);
    expect((await w.snapshot()).memberships).toContainEqual({ user: w.ids.ben, role: "member" });
    expect((await w.invites())[0].accepted_at).toBeNumber();
  });

  test("a second sync does not send the same person another invite", async () => {
    const w = await world();
    stubGitHub({ state: "active", role: "admin" });
    await w.sync();
    const first = (await w.invites())[0].created_at;
    const again = await w.sync();
    expect(again.invited).toEqual([]);
    expect(again.skipped).toContainEqual({ github_username: "ben", reason: "Already invited" });
    expect((await w.invites())[0].created_at).toBe(first);
  });

  test("a person an admin removed is not invited back by a sync", async () => {
    const w = await world();
    stubGitHub({ state: "active", role: "admin" });
    await w.sync();
    await w.as(w.ids.ben).mutation(api.teams.joinTeam, { invite_code: (await w.invites())[0].invite_code } as any);
    await w.as(w.ids.ada).mutation(api.teams.removeMember, { member_user_id: w.ids.ben, team_id: w.teamId, requesting_user_id: w.ids.ada } as any);
    const out = await w.sync();
    expect(out.invited).toEqual([]);
  });

  // Every invite counts the team's seats, so one transaction takes only a few members.
  test("a whole page of members fits, on a team of forty with seat billing on", async () => {
    const billing = ["STRIPE_PRICE_TEAM_SEAT", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"];
    const before = billing.map((name) => process.env[name]);
    for (const name of billing) process.env[name] = "set";
    try {
      const w = await world({ documentsRead: 1500 });
      await w.t.run(async (ctx) => {
        for (let i = 0; i < 40; i++) {
          const user = await ctx.db.insert("users", { name: `m${i}`, email: `m${i}@acme.test` } as any);
          await ctx.db.insert("team_memberships", { user_id: user, team_id: w.teamId, role: "member", joined_at: 1 } as any);
        }
        for (let i = 0; i < 100; i++) await ctx.db.insert("users", { name: `o${i}`, email: `o${i}@home.test`, emailVerificationTime: 1, github_id: String(1000 + i) } as any);
      });
      stubGitHub({ state: "active", role: "admin" }, Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, login: `o${i}` })));
      const out = await w.sync();
      expect(out.invited).toHaveLength(30); // the hour's allowance of one sender
      expect(out.skipped).toHaveLength(70);
    } finally {
      billing.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
    }
  });

  test.each([
    ["a plain member", { state: "active", role: "member" }],
    ["a pending owner", { state: "pending", role: "admin" }],
    ["someone outside it", null],
  ])("%s of the organization is refused", async (_who, mine) => {
    const w = await world();
    stubGitHub(mine);
    await expect(w.sync()).rejects.toThrow(/owner of the GitHub organization/);
    expect(await w.invites()).toEqual([]);
    expect(requests).toEqual(["/user/memberships/orgs/acme"]);
  });

  test.each([
    ["restricts outside apps", () => new Response("{}", { status: 403 }), /did not confirm that you own acme/],
    ["is asked during an outage", () => new Response("{}", { status: 503 }), /did not confirm that you own acme/],
    ["cannot be reached", () => { throw new TypeError("fetch failed"); }, /did not confirm that you own acme/],
    ["is asked with a revoked sign-in", () => new Response("{}", { status: 401 }), /connect GitHub again/],
  ])("an owner whose organization %s is told so, and nobody is invited", async (_what, answer, said) => {
    const w = await world();
    globalThis.fetch = (async (input: any) => { requests.push(new URL(String(input)).pathname); return answer(); }) as any;
    await expect(w.sync()).rejects.toThrow(said);
    expect(await w.invites()).toEqual([]);
    expect(requests).toEqual(["/user/memberships/orgs/acme"]);
  });

  test("a sign-in GitHub refuses is forgotten, so Settings offers to connect again", async () => {
    const w = await world();
    // What Settings reads to decide whether to show the connect step.
    const offer = async () => githubConnectOffer(await w.as(w.ids.ada).query(api.users.getCurrentUser), "read:org");
    globalThis.fetch = (async () => new Response("{}", { status: 503 })) as any;
    await expect(w.sync()).rejects.toThrow(/did not confirm/);
    expect(await offer()).toBeNull(); // an outage forgets nothing
    globalThis.fetch = (async () => new Response("{}", { status: 401 })) as any;
    await expect(w.sync()).rejects.toThrow(/connect GitHub again/);
    expect(await offer()).toBe("connect");
    expect((await w.t.run((ctx) => ctx.db.get(w.ids.ada)))!.github_access_token).toBeUndefined();
  });

  test.each(["", "a/b", "acme?x=1", "acme#", "..", "-acme", "a".repeat(40)])("the name %p is refused before any request", async (name) => {
    const w = await world();
    stubGitHub({ state: "active", role: "admin" });
    await expect(w.sync(name)).rejects.toThrow(/not a GitHub organization name/);
    expect(requests).toEqual([]);
  });
});
