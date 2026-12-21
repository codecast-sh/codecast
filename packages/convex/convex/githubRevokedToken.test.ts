// A person's GitHub token that GitHub refuses as revoked (401 "Bad credentials") is forgotten on their row, so the
// PR-comment and thread-resolution paths stop failing on it every time (about 100 failures a day on prod, 2026-12-05).
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { isRevokedGithubToken } from "./lib/githubRest";

setDefaultTimeout(120_000);

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function answer(status: number, body: unknown) {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

describe("isRevokedGithubToken", () => {
  test("reads REST and GraphQL refusals, wrapped or not", () => {
    expect(isRevokedGithubToken(new Error('GitHub API error: 401 {"message":"Bad credentials"}'))).toBe(true);
    expect(isRevokedGithubToken(new Error('Uncaught Error: GitHub GraphQL error: 401 {\r\n  "message": "Bad credentials"}'))).toBe(true);
    expect(isRevokedGithubToken(new Error('GitHub API error: 403 {"message":"Resource not accessible by integration"}'))).toBe(false);
    expect(isRevokedGithubToken(new Error("GitHub returned 404 for https://api.github.com/x"))).toBe(false);
  });
});

describe("postPRComment with a revoked token", () => {
  test("forgets the token and reports it instead of throwing", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", github_username: "ada", github_access_token: "gho_dead" } as any));
    answer(401, { message: "Bad credentials" });
    const out = await t.action(internal.githubApi.postPRComment, { repository: "o/r", pr_number: 1, comment_body: "hi", github_access_token: "gho_dead", user_id: userId });
    expect(out).toEqual({ success: false, reason: "token_revoked" });
    const user: any = await t.run((ctx) => ctx.db.get(userId));
    expect(user.github_access_token).toBeUndefined();
    expect(user.github_username).toBe("ada");
  });

  test("keeps a token a fresh sign-in stored after the failing one", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", github_access_token: "gho_fresh" } as any));
    expect(await t.mutation(internal.githubApi.forgetRevokedGithubToken, { user_id: userId, token: "gho_dead" })).toBe(false);
    const user: any = await t.run((ctx) => ctx.db.get(userId));
    expect(user.github_access_token).toBe("gho_fresh");
  });

  test("other failures still throw and leave the token", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", github_access_token: "gho_live" } as any));
    answer(422, { message: "Validation Failed" });
    await expect(t.action(internal.githubApi.postPRComment, { repository: "o/r", pr_number: 1, comment_body: "hi", github_access_token: "gho_live", user_id: userId })).rejects.toThrow(/422/);
    const user: any = await t.run((ctx) => ctx.db.get(userId));
    expect(user.github_access_token).toBe("gho_live");
  });
});
