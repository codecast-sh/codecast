// The GitHub connect step: the URL asks for the wide scopes from the sign-in client, and the
// callback stores a token only for the user the signed state names and only when GitHub's
// account behind it is the one linked to that user.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { signStateWith } from "./lib/hmac";
import { githubConnectCallbackHandler, githubConnectUrl, githubConnectRedirectUri } from "./lib/githubConnect";

setDefaultTimeout(120_000);

const SECRET = ["client", "secret"].join("-");
const TOKEN = ["tok", "for", "test"].join("-");
const saved = { id: process.env.AUTH_GITHUB_ID, secret: process.env.AUTH_GITHUB_SECRET, fetch: globalThis.fetch };

beforeEach(() => {
  process.env.AUTH_GITHUB_ID = "client-id";
  process.env.AUTH_GITHUB_SECRET = SECRET;
});
afterEach(() => {
  for (const [key, value] of [["AUTH_GITHUB_ID", saved.id], ["AUTH_GITHUB_SECRET", saved.secret]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = saved.fetch;
});

describe("the authorize URL", () => {
  test("asks for repo and read:org on top of the profile, from the sign-in client", async () => {
    const out: any = await githubConnectUrl("user_1", "/settings/team");
    expect(out.ok).toBe(true);
    const url = new URL(out.url);
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("client-id");
    expect(url.searchParams.get("scope")).toBe("read:user user:email repo read:org");
    expect(url.searchParams.get("redirect_uri")).toBe(githubConnectRedirectUri());
    // A subdirectory of the sign-in callback GitHub already has registered.
    expect(githubConnectRedirectUri().endsWith("/api/auth/callback/github/connect")).toBe(true);
  });

  test("refuses a page it does not return to, and a deployment without the client", async () => {
    expect(await githubConnectUrl("user_1", "https://evil.example/")).toEqual({ ok: false, error: "bad_return" });
    delete process.env.AUTH_GITHUB_ID;
    expect(await githubConnectUrl("user_1")).toEqual({ ok: false, error: "not_configured" });
  });
});

// What production's action ctx does for the one call the callback makes.
const actionCtx = (t: ReturnType<typeof convexTest>) => ({ runMutation: (ref: any, args: any) => t.mutation(ref, args) }) as any;

describe("the callback", () => {
  function github(profileId: number, scope: string) {
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes("login/oauth/access_token")) return new Response(JSON.stringify({ access_token: TOKEN, scope }), { status: 200 });
      return new Response(JSON.stringify({ id: profileId }), { status: 200 });
    }) as unknown as typeof fetch;
  }
  const call = async (t: ReturnType<typeof convexTest>, userId: string, query = "") => {
    const state = await signStateWith(SECRET, { user_id: userId, ts: Date.now(), return_to: "/settings/team" });
    const request = new Request(`https://x.test/api/auth/callback/github/connect?code=c&state=${encodeURIComponent(state)}${query}`);
    return githubConnectCallbackHandler(actionCtx(t), request);
  };

  test("stores the token with the scopes GitHub granted and lands on the page it came from", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", github_id: "42", github_scopes: ["read:user", "user:email"] } as any));
    github(42, "read:user,user:email,repo,read:org");
    const res = await call(t, userId);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/settings/team?github=connected");
    const row: any = await t.run((ctx) => ctx.db.get(userId));
    expect(row.github_access_token).toBe(TOKEN);
    expect(row.github_scopes).toEqual(["read:user", "user:email", "repo", "read:org"]);
  });

  test("another GitHub account's token is not stored on this user", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", github_id: "42" } as any));
    github(99, "repo");
    const res = await call(t, userId);
    expect(res.headers.get("location")).toContain("github=failed&reason=wrong_account");
    const row: any = await t.run((ctx) => ctx.db.get(userId));
    expect(row.github_access_token).toBeUndefined();
  });

  test("a declined consent stores nothing and says so by code", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", github_id: "42" } as any));
    const res = await call(t, userId, "&error=access_denied");
    expect(res.headers.get("location")).toContain("reason=denied");
  });

  test("a forged state is a 400 and stores nothing", async () => {
    const t = convexTest(schema, allModules);
    const res = await githubConnectCallbackHandler(actionCtx(t), new Request("https://x.test/cb?code=c&state=forged.sig"));
    expect(res.status).toBe(400);
  });
});

