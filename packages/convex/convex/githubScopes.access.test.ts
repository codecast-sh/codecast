// Sign-in asks GitHub for the basic profile only, so a stored token carries the
// scopes it was granted and every feature that acts as the person checks for its
// scope. A basic-only user gets the answer a user with no token gets; a user whose
// token predates scopes (so holds the wide grant it was given) loses nothing.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { makeFakeDb } from "./testDb";
import { codecastAuthConfig } from "./auth";
import { reviewerFor, submitReviewWithNotes } from "./reviews";
import { getAuthorTokenForPR, postPRCommentIfNeeded } from "./githubWebhooks";

setDefaultTimeout(120_000);

// Built from pieces: no token-shaped literal in the repo.
const TOKEN = ["tok", "for", "test"].join("-");
const BASIC = ["read:user", "user:email"];
const WIDE = ["read:user", "user:email", "repo", "read:org"];

const USER = "user_1" as any;
const TEAM = "team_1" as any;
const PR = "pr_1" as any;
const CONV = "conv_1" as any;

/** One user holding `holder`'s token fields, with a pull request linked to their session. */
function world(holder: Record<string, unknown>, members = true) {
  const scheduled: any[] = [];
  const db = makeFakeDb({
    users: [{ _id: USER, name: "Ada", github_username: "ada", ...holder }],
    team_memberships: members ? [{ _id: "m1", user_id: USER, team_id: TEAM }] : [],
    github_app_installations: [],
    conversations: [{ _id: CONV, user_id: USER, title: "Work" }],
    pull_requests: [{
      _id: PR, team_id: TEAM, repository: "o/r", number: 3, title: "PR", state: "open", head_sha: "abc",
      head_ref: "b", author_github_username: "ada", linked_session_ids: [CONV], created_at: 1, updated_at: 2,
    }],
  });
  return {
    db,
    auth: { async getUserIdentity() { return { subject: `${USER}|session` }; } },
    scheduler: { async runAfter(delay: number, reference: any, args: any) { scheduled.push({ delay, reference, args }); } },
    _scheduled: scheduled,
  } as any;
}

const basic = { github_access_token: TOKEN, github_scopes: BASIC };
const legacy = { github_access_token: TOKEN };
const connected = { github_access_token: TOKEN, github_scopes: WIDE };

describe("a basic-only user", () => {
  test("a PR comment answers 'No GitHub access token available'", async () => {
    const ctx = world(basic);
    const out = await (postPRCommentIfNeeded as any)._handler(ctx, { pr_id: PR, conversation_id: CONV, repository: "o/r", pr_number: 3 });
    expect(out).toEqual({ posted: false, reason: "No GitHub access token available" });
    expect(ctx._scheduled).toEqual([]);
  });

  test("a user with no token at all gets the same answer", async () => {
    const out = await (postPRCommentIfNeeded as any)._handler(world({}), { pr_id: PR, conversation_id: CONV, repository: "o/r", pr_number: 3 });
    expect(out).toEqual({ posted: false, reason: "No GitHub access token available" });
  });

  test("a review has no token to go out under", async () => {
    const reviewer = await (reviewerFor as any)._handler(world(basic), { user_id: USER, pull_request_id: PR });
    expect(reviewer.github_token).toBeNull();
    expect(reviewer.github_username).toBe("ada");
  });

  test("their own PR is not read with their token", async () => {
    // The author fallback: Ada authored the PR and owns the linked session.
    expect(await (getAuthorTokenForPR as any)._handler(world(basic), { pr_id: PR })).toBeNull();
  });

  test("org sync asks for read:org, and a basic token does not hold it", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", github_id: "1", github_access_token: TOKEN, github_scopes: BASIC } as any));
    const me = t.withIdentity({ subject: `${userId}|session` } as any);
    expect(await me.query(internal.users.githubTokenForCaller, {})).toBeNull();
    expect(await me.query(internal.users.githubTokenForCaller, { need: "read:org" })).toBeNull();
    // An admin of a real team, so the call reaches the scope check.
    await me.mutation(api.teams.createTeam, { name: "Acme" } as any);
    await expect(
      me.action(api.teams.syncGithubOrg, { requesting_user_id: userId, org_name: "acme" }),
    ).rejects.toThrow(/organization access/);
  });

  test("the app is told the profile-only scopes, never the token", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", github_id: "1", github_access_token: TOKEN, github_scopes: BASIC } as any));
    const row: any = await t.withIdentity({ subject: `${userId}|session` } as any).query(api.users.getCurrentUser, {});
    expect(row.github_scopes).toEqual(BASIC);
    expect(row.github_access_token).toBeUndefined();
  });
});

describe("a user holding today's wide token (stored before scopes were recorded)", () => {
  test("a PR comment goes out with their token", async () => {
    const ctx = world(legacy);
    const out = await (postPRCommentIfNeeded as any)._handler(ctx, { pr_id: PR, conversation_id: CONV, repository: "o/r", pr_number: 3 });
    expect(out.posted).toBe(true);
    expect(ctx._scheduled[0].args.github_access_token).toBe(TOKEN);
  });

  test("reviews, the session's PR read and the caller's token all work", async () => {
    expect((await (reviewerFor as any)._handler(world(legacy), { user_id: USER, pull_request_id: PR })).github_token).toBe(TOKEN);
    expect(await (getAuthorTokenForPR as any)._handler(world(legacy), { pr_id: PR })).toBe(TOKEN);
  });

  test("org sync's token is theirs, with no re-auth, and the app is told the wide scopes", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", github_id: "1", github_access_token: TOKEN } as any));
    const me = t.withIdentity({ subject: `${userId}|session` } as any);
    expect(await me.query(internal.users.githubTokenForCaller, {})).toBe(TOKEN);
    expect(await me.query(internal.users.githubTokenForCaller, { need: "read:org" })).toBe(TOKEN);
    const row: any = await me.query(api.users.getCurrentUser, {});
    expect(row.github_scopes).toEqual(WIDE);
  });

  test("org sync runs with their token, no re-auth", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", github_id: "1", github_access_token: TOKEN } as any));
    const me = t.withIdentity({ subject: `${userId}|session` } as any);
    await me.mutation(api.teams.createTeam, { name: "Acme" } as any);
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      seen.push(String(init?.headers?.Authorization));
      return Response.json(String(url).includes("/user/memberships/orgs/") ? { state: "active", role: "admin" } : []);
    }) as unknown as typeof fetch;
    try {
      const out = await me.action(api.teams.syncGithubOrg, { requesting_user_id: userId, org_name: "acme" });
      expect(out.total).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
  });

  test("a user connected through the connect step holds the same", async () => {
    expect((await (reviewerFor as any)._handler(world(connected), { user_id: USER, pull_request_id: PR })).github_token).toBe(TOKEN);
  });
});

describe("the connect step stores the grant", () => {
  const seed = (t: ReturnType<typeof convexTest>, extra: Record<string, unknown> = {}) =>
    t.run((ctx) => ctx.db.insert("users", { name: "Ada", github_id: "42", github_access_token: TOKEN, github_scopes: BASIC, ...extra } as any));
  const wider = ["new", "token"].join("-");

  test("the token and the scopes GitHub reported replace the basic ones", async () => {
    const t = convexTest(schema, allModules);
    const userId = await seed(t);
    expect(await t.mutation(internal.githubApi.storeGithubGrant, { user_id: userId, github_id: "42", token: wider, scopes: WIDE })).toEqual({ ok: true });
    const row: any = await t.run((ctx) => ctx.db.get(userId));
    expect(row.github_access_token).toBe(wider);
    expect(row.github_scopes).toEqual(WIDE);
  });

  test("a token from another GitHub account is refused, so a relayed link binds nothing", async () => {
    const t = convexTest(schema, allModules);
    const userId = await seed(t);
    expect(await t.mutation(internal.githubApi.storeGithubGrant, { user_id: userId, github_id: "99", token: wider, scopes: WIDE })).toEqual({ ok: false, error: "github_wrong_account" });
    const row: any = await t.run((ctx) => ctx.db.get(userId));
    expect(row.github_access_token).toBe(TOKEN);
    expect(row.github_scopes).toEqual(BASIC);
  });

  test("an account with no GitHub linked is asked to link first", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada" } as any));
    expect(await t.mutation(internal.githubApi.storeGithubGrant, { user_id: userId, github_id: "42", token: wider, scopes: WIDE })).toEqual({ ok: false, error: "not_linked" });
  });

  test("a revoked token is forgotten with its scopes", async () => {
    const t = convexTest(schema, allModules);
    const userId = await seed(t, { github_scopes: WIDE });
    expect(await t.mutation(internal.githubApi.forgetRevokedGithubToken, { user_id: userId, token: TOKEN })).toBe(true);
    const row: any = await t.run((ctx) => ctx.db.get(userId));
    expect(row.github_access_token).toBeUndefined();
    expect(row.github_scopes).toBeUndefined();
  });
});

describe("sign-in", () => {
  const github = () => {
    const provider = (codecastAuthConfig().providers as any[]).find((p) => (p.options?.id ?? p.id) === "github");
    return provider.options ?? provider;
  };

  test("asks GitHub for the basic profile only", () => {
    expect(github().authorization.params.scope).toBe("read:user user:email");
  });

  test("stores the scopes GitHub reports (a comma list) beside the token", async () => {
    const row: any = await github().profile({ id: 7, login: "ada", avatar_url: "u" }, { access_token: TOKEN, scope: "read:user,user:email" });
    expect(row.github_access_token).toBe(TOKEN);
    expect(row.github_scopes).toEqual(BASIC);
  });

  test("a later sign-in leaves a token from before scopes were recorded as granted", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", email: "ada@x.io", github_id: "7", github_access_token: TOKEN } as any));
    const callbacks: any = codecastAuthConfig().callbacks;
    await t.run((ctx) => callbacks.createOrUpdateUser(ctx, {
      existingUserId: userId,
      type: "oauth",
      provider: { id: "github" },
      profile: { email: "ada@x.io", github_id: "7", github_access_token: "other", github_scopes: BASIC },
    }));
    const row: any = await t.run((ctx) => ctx.db.get(userId));
    expect(row.github_access_token).toBe(TOKEN);
    expect(row.github_scopes).toBeUndefined();
  });

  test("a first sign-in stores the token with the basic scopes", async () => {
    const t = convexTest(schema, allModules);
    const callbacks: any = codecastAuthConfig().callbacks;
    const userId = await t.run((ctx) => callbacks.createOrUpdateUser(ctx, {
      existingUserId: null,
      type: "oauth",
      provider: { id: "github" },
      profile: { email: "new@x.io", github_id: "8", github_access_token: TOKEN, github_scopes: BASIC },
    }));
    const row: any = await t.run((ctx) => ctx.db.get(userId));
    expect(row.github_scopes).toEqual(BASIC);
  });
});

// A refusal tells the person what to do about THEIR gap: a profile-only person
// has GitHub connected, so "connect GitHub" (or a Reconfigure button that no
// longer exists) would send them in a circle.
describe("what a refusal tells the person to do", () => {
  const reviewCtx = (holder: Record<string, unknown>) => {
    const w = world(holder);
    return { runQuery: (_ref: any, args: any) => (reviewerFor as any)._handler(w, args) } as any;
  };

  test("a review for a profile-only person says to allow repo access", async () => {
    const out = await submitReviewWithNotes(reviewCtx({ ...basic, github_id: "7" }), USER, PR, "APPROVE", undefined);
    expect(out.error).toBe("A review goes out under your own GitHub account. Allow repo access in Settings > Accounts, or review on github.com.");
    expect(out.github_gap).toBe("connect");
    expect(out.error).not.toMatch(/Connect GitHub|Reconfigure/);
  });

  test("a review for a person with no GitHub link says to connect GitHub", async () => {
    const out = await submitReviewWithNotes(reviewCtx({}), USER, PR, "APPROVE", undefined);
    expect(out.error).toBe("A review goes out under your own GitHub account. Connect GitHub in Settings > Accounts, or review on github.com.");
    expect(out.github_gap).toBe("link");
  });
});
