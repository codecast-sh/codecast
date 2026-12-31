// The cloud host's git credential: who may ask, which installation answers,
// and what the token path refuses.
//
// The endpoint hands a bearer credential to a machine, so the interesting
// cases are all refusals: a token that authenticates nobody, a device that is
// not a cloud host of the caller, a repository no installation the caller can
// reach covers, and an App whose contents permission is not write. Each of
// them must come back as a reason the helper can act on rather than a
// credential, because a wrong yes here pushes to somebody else's repository.

import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { getFunctionName } from "convex/server";
import { makeFakeDb } from "./testDb";
import { hostGitCredential, hostGitInstallation } from "./cloud";
import { getInstallationToken, HOST_TOKEN_PERMISSIONS, mintRepositoryName } from "./lib/githubAppToken";
import { hashToken } from "./apiTokens";

const USER = "users_1" as any;
const OTHER = "users_2" as any;
const TEAM = "teams_1" as any;
const TOKEN = "cast-token";

async function fixture(extra: Record<string, any[]> = {}) {
  return makeFakeDb({
    users: [{ _id: USER, github_id: "1", github_username: "ashot" }, { _id: OTHER }],
    api_tokens: [{ _id: "tok_1", user_id: USER, token_hash: await hashToken(TOKEN) }],
    devices: [
      { _id: "dev_host", user_id: USER, device_id: "box", is_remote: true, last_seen: Date.now() },
      { _id: "dev_laptop", user_id: USER, device_id: "mac", is_remote: false, last_seen: Date.now() },
      { _id: "dev_theirs", user_id: OTHER, device_id: "theirs", is_remote: true, last_seen: Date.now() },
    ],
    team_memberships: [{ _id: "mem_1", user_id: USER, team_id: TEAM, role: "member" }],
    github_app_installations: [],
    ...extra,
  });
}

const install = (over: Record<string, any> = {}) => ({
  _id: "install_1",
  installation_id: 4242,
  account_login: "ashot",
  account_type: "User",
  account_id: 1,
  repository_selection: "all",
  created_at: 0,
  updated_at: 0,
  ...over,
});

/** The endpoint's query half, called the way the action calls it. */
const resolve = (db: any, args: Record<string, any> = {}, token: string | null = TOKEN) =>
  (hostGitInstallation as any)._handler(
    { db, auth: { getUserIdentity: async () => null } },
    { ...(token ? { api_token: token } : {}), device_id: "box", repository: "ashot/codecast", ...args },
  );

/** The query's answer for the fixture's installation. */
const answered = (over: Record<string, any> = {}) => ({
  installation_id: 4242,
  account_login: "ashot",
  repository: "ashot/codecast",
  viewer_user_id: USER,
  viewer_github_token: null,
  viewer_github_gap: "connect",
  viewer_github_login: "ashot",
  viewer_github_id: "1",
  ...over,
});

describe("hostGitInstallation — who may ask for a push credential", () => {
  test("an unauthenticated call is refused before anything is read", async () => {
    const db = await fixture({ github_app_installations: [install({ scope_user_id: USER })] });
    await expect(resolve(db, {}, null)).rejects.toThrow("Authentication required");
    await expect(resolve(db, {}, "not-a-token")).rejects.toThrow("Authentication required");
  });

  test("the caller's own cloud host resolves their personal installation", async () => {
    const db = await fixture({ github_app_installations: [install({ scope_user_id: USER })] });
    expect(await resolve(db)).toEqual(answered({ personal: true }));
  });

  test("a personal installation on an organization, or on another user account, is not taken as the caller's own access", async () => {
    const org = await fixture({ github_app_installations: [install({ scope_user_id: USER, account_type: "Organization" })] });
    expect(await resolve(org)).toEqual(answered({ personal: false, own_install: true }));
    const other = await fixture({ github_app_installations: [install({ scope_user_id: USER, account_id: 2 })] });
    expect(await resolve(other)).toEqual(answered({ personal: false, own_install: true }));
  });

  test("a team installation answers for a member of that team, marked as not the caller's own", async () => {
    const db = await fixture({ github_app_installations: [install({ team_id: TEAM })] });
    expect(await resolve(db)).toEqual(answered({ personal: false }));
  });

  test("a laptop, another user's host, and an unknown device all get nothing", async () => {
    const db = await fixture({ github_app_installations: [install({ scope_user_id: USER })] });
    expect(await resolve(db, { device_id: "mac" })).toEqual({ reason: "device mac is not a cloud host of yours" });
    expect(await resolve(db, { device_id: "theirs" })).toEqual({ reason: "device theirs is not a cloud host of yours" });
    expect(await resolve(db, { device_id: "ghost" })).toEqual({ reason: "device ghost is not a cloud host of yours" });
  });

  test("the caller's own user on a team machine counts as a host; a member row still joining, or someone else's, does not", async () => {
    const members = [
      { _id: "m1", host_id: "h1", user_id: USER, linux_user: "me", device_id: "mac", status: "ready", requested_at: 0 },
      { _id: "m2", host_id: "h1", user_id: OTHER, linux_user: "them", device_id: "theirs_peer", status: "ready", requested_at: 0 },
      { _id: "m3", host_id: "h2", user_id: USER, linux_user: "me", device_id: "pending", status: "joining", requested_at: 0 },
    ];
    const db = await fixture({
      github_app_installations: [install({ scope_user_id: USER })],
      team_hosts: [
        { _id: "h1", team_id: TEAM, name: "box", host_key: "k1" },
        { _id: "h2", team_id: TEAM, name: "box2", host_key: "k2" },
        { _id: "h3", team_id: "teams_9", name: "not my team", host_key: "k3" },
      ],
      team_host_members: [...members, { _id: "m4", host_id: "h3", user_id: USER, linux_user: "me", device_id: "elsewhere", status: "ready", requested_at: 0 }],
      devices: [
        { _id: "dev_elsewhere", user_id: USER, device_id: "elsewhere", is_remote: false, last_seen: Date.now() },
        { _id: "dev_laptop", user_id: USER, device_id: "mac", is_remote: false, last_seen: Date.now() },
        { _id: "dev_pending", user_id: USER, device_id: "pending", is_remote: false, last_seen: Date.now() },
        { _id: "dev_tp", user_id: OTHER, device_id: "theirs_peer", is_remote: false, last_seen: Date.now() },
      ],
    });
    expect(await resolve(db, { device_id: "mac" })).toEqual(answered({ personal: true }));
    expect((await resolve(db, { device_id: "pending" })).reason).toContain("not a cloud host of yours");
    expect((await resolve(db, { device_id: "theirs_peer" })).reason).toContain("not a cloud host of yours");
    // A member row on a machine of a team they have since left no longer counts.
    expect((await resolve(db, { device_id: "elsewhere" })).reason).toContain("not a cloud host of yours");
  });

  test("an installation belonging to somebody else is not reachable", async () => {
    const db = await fixture({ github_app_installations: [install({ scope_user_id: OTHER })] });
    expect((await resolve(db)).reason).toContain("not installed on ashot/codecast");
  });

  test("an installation of a team the caller is not in is not reachable", async () => {
    const db = await fixture({ github_app_installations: [install({ team_id: "teams_9" as any })] });
    expect((await resolve(db)).reason).toContain("not installed on ashot/codecast");
  });

  test("a suspended installation, and one that does not list the repository, are both misses", async () => {
    const suspended = await fixture({ github_app_installations: [install({ scope_user_id: USER, suspended_at: 1 })] });
    expect((await resolve(suspended)).reason).toContain("not installed");
    const elsewhere = await fixture({
      github_app_installations: [install({
        scope_user_id: USER,
        repository_selection: "selected",
        repositories: [{ id: 1, name: "other", full_name: "ashot/other" }],
      })],
    });
    expect((await resolve(elsewhere)).reason).toContain("not installed");
    expect(await resolve(elsewhere, { repository: "ashot/other" })).toEqual(answered({ personal: true, repository: "ashot/other" }));
  });

  test("the repository is read as owner/name, case and .git aside; anything else is refused", async () => {
    const db = await fixture({ github_app_installations: [install({ scope_user_id: USER })] });
    expect(await resolve(db, { repository: "Ashot/Codecast.git" })).toEqual(answered({ personal: true }));
    expect((await resolve(db, { repository: "codecast" })).reason).toContain("is not an owner/name repository");
    expect((await resolve(db, { repository: "ashot/codecast/extra" })).reason).toContain("is not an owner/name repository");
  });

  test("a git host other than github.com has no installation to mint from", async () => {
    const db = await fixture({ github_app_installations: [install({ scope_user_id: USER })] });
    expect((await resolve(db, { host: "gitlab.com" })).reason).toContain("is not github.com");
    expect(await resolve(db, { host: "github.com" })).toEqual(answered({ personal: true }));
  });
});

const EXPIRES = Date.now() + 3_600_000;

/** Run with an App key set, so a token request gets as far as GitHub. */
async function withAppKey(run: () => Promise<void>) {
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = process.env;
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = btoa(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string);
  const realFetch = globalThis.fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = realFetch;
    for (const [name, value] of Object.entries({ GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("hostGitCredential — the credential the helper prints", () => {
  const act = (resolved: any, minted: any, args: Record<string, any> = {}) => {
    const calls: any[] = [];
    const ctx = {
      runQuery: async (ref: any, a: any) => {
        const mint = getFunctionName(ref) === "githubApp:getCachedToken";
        calls.push([mint ? "mint" : "query", a]);
        return mint ? minted : resolved;
      },
      runMutation: async (_ref: any, a: any) => { calls.push(["mutation", a]); return true; },
    };
    return {
      calls,
      result: (hostGitCredential as any)._handler(ctx, { api_token: TOKEN, device_id: "box", repository: "ashot/codecast", ...args }),
    };
  };

  test("a resolved installation becomes an x-access-token credential", async () => {
    const { result, calls } = act(
      answered({ personal: true }),
      { token: "ghs_secret", expires_at: EXPIRES, permissions: { contents: "write" } },
    );
    expect(await result).toEqual({
      username: "x-access-token",
      password: "ghs_secret",
      expires_at: EXPIRES,
      installation_id: 4242,
    });
    // One mint, through getInstallationToken and its shared cache,
    // asking for the one repository git named rather than the installation's
    // whole selection.
    expect(calls.filter((c) => c[0] === "mint")).toHaveLength(1);
    expect(calls.find((c) => c[0] === "mint")![1]).toEqual({ installation_id: 4242, repository: "ashot/codecast" });
  });

  test("a refusal from the query is passed through and mints nothing", async () => {
    const { result, calls } = act({ reason: "the codecast GitHub App is not installed on ashot/codecast for you" }, null);
    expect(await result).toEqual({ reason: "the codecast GitHub App is not installed on ashot/codecast for you" });
    expect(calls.filter((c) => c[0] === "mint")).toHaveLength(0);
  });

  test("an App that cannot write the repository's contents is refused, token or not", async () => {
    const { result } = act(
      answered({ personal: true }),
      { token: "ghs_secret", expires_at: EXPIRES, permissions: { contents: "read" } },
    );
    const answer = await result;
    expect(answer.reason).toContain("cannot write to ashot/codecast");
    expect(answer.reason).toContain("contents permission is read");
    expect(answer.password).toBeUndefined();
  });

  test("unknown permissions are a refusal, because this answer claims push access", async () => {
    // The host reports app.write from this answer, so a yes it cannot back
    // turns every push into a 403. The device key is the path meanwhile.
    const { result } = act(answered({ personal: true }), { token: "ghs_secret", expires_at: EXPIRES });
    const answer = await result;
    expect(answer.reason).toContain("contents permission is unknown");
    expect(answer.password).toBeUndefined();
  });

  test("a team installation mints only for somebody GitHub says may push", async () => {
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    try {
      // No linked GitHub account: the question cannot be asked, so nothing is minted.
      const unlinked = act(answered({ personal: false, viewer_github_gap: "link", viewer_github_login: null, viewer_github_id: null }), { token: "ghs_secret", expires_at: EXPIRES, permissions: { contents: "write" } });
      const unlinkedReason = (await unlinked.result).reason;
      expect(unlinkedReason).toContain("could not confirm that you may push");
      expect(unlinkedReason).toContain("Connect GitHub in Settings > Accounts and retry");
      // Linked with the profile only: GitHub is connected, so it is repo access that is missing.
      const profileOnly = act(answered({ personal: false, viewer_github_gap: "connect" }), { token: "ghs_secret", expires_at: EXPIRES, permissions: { contents: "write" } });
      const profileReason = (await profileOnly.result).reason;
      expect(profileReason).toContain("Allow repo access in Settings > Accounts and retry");
      expect(profileReason).not.toContain("Connect GitHub");
      expect(unlinked.calls.filter((c) => c[0] === "mint")).toHaveLength(0);

      // A linked account whose token GitHub no longer accepts (401) is told to sign in again, since it is already linked.
      globalThis.fetch = (async () => ({ ok: false, status: 401, json: async () => ({}) }) as any) as any;
      const revoked = act(answered({ personal: false, viewer_github_token: "gho_dead", viewer_github_login: "armen" }), { token: "ghs_secret", expires_at: EXPIRES, permissions: { contents: "write" } });
      const stale: any = await revoked.result;
      expect(stale.reason).toContain("no longer accepts the sign-in codecast holds for you (armen)");
      expect(stale.reason).toContain("Allow repo access in Settings > Accounts, then retry");
      expect(stale.reason).not.toMatch(/Reconfigure|Disconnect/);
      // The dead token is forgotten, so the control shows "Allow repo access" straight away.
      expect(revoked.calls.filter((c) => c[0] === "mutation")).toEqual([["mutation", { user_id: USER, token: "gho_dead" }]]);
      expect(revoked.calls.filter((c) => c[0] === "mint")).toHaveLength(0);

      globalThis.fetch = (async (url: any) => {
        seen.push(String(url));
        return { ok: true, status: 200, json: async () => ({ permissions: { push: false } }) } as any;
      }) as any;
      const reader = act(answered({ personal: false, viewer_github_token: "gho_x", viewer_github_login: "reader" }), { token: "ghs_secret", expires_at: EXPIRES, permissions: { contents: "write" } });
      const refused: any = await reader.result;
      expect(refused.reason).toContain("(reader) cannot push to ashot/codecast");
      expect(refused.password).toBeUndefined();
      expect(reader.calls.filter((c) => c[0] === "mint")).toHaveLength(0);
      expect(seen).toEqual(["https://api.github.com/repos/ashot/codecast"]);

      globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => ({ permissions: { push: true } }) }) as any) as any;
      const pusher = act(answered({ personal: false, viewer_github_token: "gho_x", viewer_github_login: "pusher" }), { token: "ghs_secret", expires_at: EXPIRES, permissions: { contents: "write" } });
      expect(await pusher.result).toEqual({ username: "x-access-token", password: "ghs_secret", expires_at: EXPIRES, installation_id: 4242 });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a personal installation on an organization mints for a person GitHub says may push, asked with the App's token when theirs cannot ask", async () => {
    const realFetch = globalThis.fetch;
    const minted = { token: "ghs_secret", expires_at: EXPIRES, permissions: { contents: "write" } };
    const asked: string[] = [];
    const answers = (permission: string, id: number) => {
      globalThis.fetch = (async (url: any) => { asked.push(String(url)); return Response.json({ permission, user: { id } }); }) as any;
    };
    const own = answered({ personal: false, own_install: true });
    try {
      answers("write", 1);
      expect((await act(own, minted).result).password).toBe("ghs_secret");
      expect(asked).toEqual(["https://api.github.com/repos/ashot/codecast/collaborators/ashot/permission"]);
      answers("read", 1);
      expect((await act(own, minted).result).reason).toContain("cannot push to ashot/codecast");
      // The login now belongs to somebody else's account.
      answers("admin", 2);
      expect((await act(own, minted).result).password).toBeUndefined();
      globalThis.fetch = (async () => new Response("", { status: 500 })) as any;
      expect((await act(own, minted).result).reason).toContain("could not confirm that you may push");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a mint GitHub refuses comes back as a reason, not a thrown action", async () => {
    // A scoped mint asks for `contents: write`; GitHub answers 422 when the
    // installation does not hold it.
    const ctx = { runQuery: async (ref: any) => (getFunctionName(ref) === "githubApp:getCachedToken" ? null : answered({ personal: true })) };
    let answer: any;
    await withAppKey(async () => {
      globalThis.fetch = (async () => new Response("permissions not granted", { status: 422 })) as any;
      answer = await (hostGitCredential as any)._handler(ctx, { api_token: TOKEN, device_id: "box", repository: "ashot/codecast" });
    });
    expect(answer.reason).toContain("could not mint a push token for ashot/codecast");
    expect(answer.reason).toContain("Failed to get installation token: 422 permissions not granted");
    expect(answer.password).toBeUndefined();
  });
});

describe("getInstallationToken — the one mint path, and its cache", () => {
  const ctx = (cached: any, minted?: any) => {
    const calls: string[] = [];
    const reads: any[] = [];
    return {
      calls,
      reads,
      ctx: {
        runQuery: async (_ref: any, a: any) => { calls.push("cache-read"); reads.push(a); return cached; },
        runMutation: async (_ref: any, a: any) => { calls.push("cache-write"); Object.assign(minted ?? {}, a); },
      },
    };
  };

  test("the installation-wide token and a repository's are separate cache rows", async () => {
    const wide = ctx({ token: "ghs_wide", expires_at: Date.now() + 30 * 60 * 1000, permissions: { contents: "write" } });
    await getInstallationToken(wide.ctx, { installation_id: 4242 });
    expect(wide.reads[0]).toEqual({ installation_id: 4242 });
    const scoped = ctx({ token: "ghs_scoped", expires_at: Date.now() + 30 * 60 * 1000, permissions: { contents: "write" } });
    await getInstallationToken(scoped.ctx, { installation_id: 4242, repository: "Ashot/Codecast.git" });
    expect(scoped.reads[0]).toEqual({ installation_id: 4242, repository: "ashot/codecast" });
  });

  test("a repository that is not owner/name never reaches GitHub", async () => {
    const { ctx: c, calls } = ctx(null);
    await expect(getInstallationToken(c, { installation_id: 4242, repository: "codecast" }))
      .rejects.toThrow("Not an owner/name repository");
    expect(calls).toEqual([]);
  });

  test("the name GitHub is asked to scope to is the bare repository name", () => {
    expect(mintRepositoryName("Ashot/Codecast.git")).toBe("codecast");
    expect(mintRepositoryName("ashot/code.cast")).toBe("code.cast");
    expect(mintRepositoryName("codecast")).toBeUndefined();
    expect(mintRepositoryName(undefined)).toBeUndefined();
  });

  test("a live cached token is reused, with its permissions, and no JWT is signed", async () => {
    const { ctx: c, calls } = ctx({
      token: "ghs_cached",
      expires_at: Date.now() + 30 * 60 * 1000,
      permissions: { contents: "write" },
    });
    expect(await getInstallationToken(c, { installation_id: 4242 })).toEqual({
      token: "ghs_cached",
      expires_at: expect.any(Number),
      permissions: { contents: "write" },
    });
    expect(calls).toEqual(["cache-read"]);
  });

  test("a scoped mint asks for workflows and pull requests too, and falls back to contents alone on a 422", async () => {
    const asked: any[] = [];
    await withAppKey(async () => {
      globalThis.fetch = (async (_url: any, init: any) => {
        const body = JSON.parse(init.body);
        asked.push(body.permissions);
        if (body.permissions.workflows) return { ok: false, status: 422, text: async () => "not granted" } as any;
        return { ok: true, status: 201, json: async () => ({ token: "ghs_push", expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { contents: "write", metadata: "read" } }) } as any;
      }) as any;
      const { ctx: c } = ctx(null);
      const minted = await getInstallationToken(c, { installation_id: 4242, repository: "codecast-sh/codecast" });
      expect(asked).toEqual([HOST_TOKEN_PERMISSIONS, { contents: "write" }]);
      expect(minted.token).toBe("ghs_push");
      expect(minted.permissions!.contents).toBe("write");
    });
  });

  test("a token about to expire is not reused", async () => {
    const { ctx: c } = ctx({ token: "ghs_cached", expires_at: Date.now() + 60 * 1000 });
    // It got past the cache and tried to sign a JWT (no GITHUB_APP_ID here).
    await expect(getInstallationToken(c, { installation_id: 4242 })).rejects.toThrow("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY must be set");
  });
});
