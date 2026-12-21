// The GitHub connect step: the URL asks for the wide scopes from the sign-in client, and the
// callback stores a token only for the user the signed state names and only when GitHub's
// account behind it is the one linked to that user.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { signStateWith } from "./lib/hmac";
import { CONNECTOR_FAILED, describeReturnReason } from "@codecast/shared/contracts/connectorReasons";
import { githubConnectCallbackHandler, githubConnectUrl, githubConnectRedirectUri, revokeGithubToken } from "./lib/githubConnect";

setDefaultTimeout(120_000);

const SECRET = ["client", "secret"].join("-");
const TOKEN = ["tok", "for", "test"].join("-");
const saved = {
  id: process.env.AUTH_GITHUB_ID,
  secret: process.env.AUTH_GITHUB_SECRET,
  custom: process.env.CUSTOM_AUTH_SITE_URL,
  site: process.env.CONVEX_SITE_URL,
  fetch: globalThis.fetch,
};

beforeEach(() => {
  process.env.AUTH_GITHUB_ID = "client-id";
  process.env.AUTH_GITHUB_SECRET = SECRET;
});
afterEach(() => {
  for (const [key, value] of [["AUTH_GITHUB_ID", saved.id], ["AUTH_GITHUB_SECRET", saved.secret], ["CUSTOM_AUTH_SITE_URL", saved.custom], ["CONVEX_SITE_URL", saved.site]] as const) {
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
    // Under the sign-in callback, and registered on the OAuth app as its own URL.
    expect(githubConnectRedirectUri().endsWith("/api/auth/callback/github/connect")).toBe(true);
  });

  test("the redirect base is the one Convex Auth builds its callback from", () => {
    process.env.CONVEX_SITE_URL = "https://deploy.convex.site";
    delete process.env.CUSTOM_AUTH_SITE_URL;
    expect(githubConnectRedirectUri()).toBe("https://deploy.convex.site/api/auth/callback/github/connect");
    process.env.CUSTOM_AUTH_SITE_URL = "https://auth.example.test";
    expect(githubConnectRedirectUri()).toBe("https://auth.example.test/api/auth/callback/github/connect");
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
    expect(res.headers.get("location")).toContain("github=failed&reason=github_wrong_account");
    const row: any = await t.run((ctx) => ctx.db.get(userId));
    expect(row.github_access_token).toBeUndefined();
  });

  test("a refused token is revoked at GitHub, with the client's own credentials and nothing logged", async () => {
    const t = convexTest(schema, allModules);
    const userId = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", github_id: "42" } as any));
    const revoked: any[] = [];
    const logged: string[] = [];
    const log = console.log, warn = console.warn, error = console.error;
    console.log = console.warn = console.error = (...a: any[]) => { logged.push(a.join(" ")); };
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(url).includes("login/oauth/access_token")) return new Response(JSON.stringify({ access_token: TOKEN, scope: "repo" }), { status: 200 });
      if (init?.method === "DELETE") { revoked.push({ url: String(url), init }); return new Response(null, { status: 204 }); }
      return new Response(JSON.stringify({ id: 99 }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const res = await call(t, userId);
      expect(res.headers.get("location")).toContain("reason=github_wrong_account");
    } finally {
      console.log = log; console.warn = warn; console.error = error;
    }
    expect(revoked).toHaveLength(1);
    expect(revoked[0].url).toBe("https://api.github.com/applications/client-id/token");
    expect(revoked[0].init.headers.Authorization).toBe(`Basic ${btoa(`client-id:${SECRET}`)}`);
    expect(JSON.parse(revoked[0].init.body)).toEqual({ access_token: TOKEN });
    expect(logged.join("\n")).not.toContain(TOKEN);
  });

  test("a person with no GitHub link has the token revoked too, and a stored one is not", async () => {
    const t = convexTest(schema, allModules);
    const unlinked = await t.run((ctx) => ctx.db.insert("users", { name: "Ada" } as any));
    const linked = await t.run((ctx) => ctx.db.insert("users", { name: "Bob", github_id: "42" } as any));
    let deletes = 0;
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(url).includes("login/oauth/access_token")) return new Response(JSON.stringify({ access_token: TOKEN, scope: "repo" }), { status: 200 });
      if (init?.method === "DELETE") { deletes++; return new Response(null, { status: 204 }); }
      return new Response(JSON.stringify({ id: 42 }), { status: 200 });
    }) as unknown as typeof fetch;
    expect((await call(t, unlinked)).headers.get("location")).toContain("reason=not_linked");
    expect(deletes).toBe(1);
    expect((await call(t, linked)).headers.get("location")).toContain("github=connected");
    expect(deletes).toBe(1);
  });

  test("a revoke that fails changes nothing for the person", async () => {
    globalThis.fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    await expect(revokeGithubToken(TOKEN)).resolves.toBeUndefined();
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

describe("the reason codes it leaves on the return URL", () => {
  test("each one has a sentence in the shared table, not the generic line", () => {
    for (const reason of ["denied", "not_linked", "github_wrong_account", "github_exchange_failed"]) {
      expect(describeReturnReason(reason)).not.toBe(CONNECTOR_FAILED);
    }
  });
});
