// Asking GitHub with the app's own token whether a person may push, for the machines on the fixed list
// (lib/hostPushAccess.ts). The answer hands a push login to a machine, so most cases are refusals. The registered
// functions run against the schema; GitHub is a stub, and the listed machine, person and repository are invented.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { convexTest } from "convex-test";
import { isMachineSetting, snippetBySlug } from "@codecast/shared/contracts";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { APP_PUSH_MACHINES, type AppPushEntry } from "./lib/hostPushAccess";
import { sha256Hex } from "./lib/hash";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const HOST = "box-0001-full-device-id";
const BOX_2 = "box-0002-full-device-id";
const REPO = "acme/widgets";
// A bound login travels with the device it is bound to. UNBOUND is the same person's, bound to none.
const BOUND = `cast-bound-here.${HOST}`;
const BOUND_2 = `cast-bound-to-2.${BOX_2}`;
const UNBOUND = "cast-one";
const BASIC = "gho_basic";
const READ_TOKEN = "ghs_metadata_only";
const PUSH_TOKEN = "ghs_push";

const SIGN_IN = "Sign in with GitHub once in codecast (the basic sign-in is enough, no repo access needed), then retry";
const UNCLEAR = `GitHub could not confirm that you may push to ${REPO}. Retry in a moment`;
const CANNOT = `your GitHub account (mona) cannot push to ${REPO}, so the acme installation will not push for you`;
const TODAY_BASIC = `the acme installation covers ${REPO}, but GitHub could not confirm that you may push there. Allow repo access in Settings > Accounts and retry`;

// The fixed list, which a test fills with its invented machine and hands back as it was.
const list = APP_PUSH_MACHINES as AppPushEntry[];
const shipped = [...list];
const listOnly = (...entries: AppPushEntry[]) => { list.splice(0, list.length, ...entries); };

/**
 * A person with a listed cloud host (switched on), a second one that is on no list, a teammate, and their team's
 * installation. `person`, `host` and `installation` change the rows; `own` makes the installation the person's own.
 */
async function world(over: { person?: Record<string, any>; host?: Record<string, any>; installation?: Record<string, any>; own?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const signedIn = {
      email: "a@example.com", github_id: "77", github_username: "stored-login",
      github_access_token: BASIC, github_scopes: ["read:user", "user:email"],
    };
    const user = await ctx.db.insert("users", { ...signedIn, ...over.person });
    const other = await ctx.db.insert("users", { ...signedIn, email: "b@example.com" });
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" });
    for (const id of [user, other]) await ctx.db.insert("team_memberships", { user_id: id, team_id: team, role: "member", joined_at: 1 });
    const token = async (user_id: typeof user, secret: string, device_id?: string) =>
      ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(secret), name: "cli", created_at: 1, last_used_at: 1, ...(device_id ? { device_id } : {}) });
    await token(user, UNBOUND);
    await token(user, "cast-bound-here", HOST);
    await token(user, "cast-bound-to-2", BOX_2);
    await token(other, "cast-two");
    await token(other, "cast-two-bound", HOST);
    const device = { user_id: user, label: "Box", platform: "linux", is_remote: true, last_seen: 1 };
    const host = await ctx.db.insert("devices", { ...device, device_id: HOST, app_push: true, ...over.host });
    const second = await ctx.db.insert("devices", { ...device, device_id: BOX_2 });
    await ctx.db.insert("github_app_installations", {
      installation_id: 4242, account_login: "acme", account_type: "Organization", account_id: 1,
      repository_selection: "all", created_at: 0, updated_at: 0,
      ...(over.own ? { scope_user_id: user } : { team_id: team }), ...over.installation,
    });
    return { user, other, host, second };
  });
  listOnly({ repository: REPO, hash: await sha256Hex(`${HOST}:${ids.user}`) });
  const row = (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;
  return {
    t, ...ids,
    person: () => row(ids.user),
    device: (id = ids.host) => row(id),
    /** `cast devices set <device> app_push on|off`. */
    turn: (enabled: boolean, args: Record<string, any> = {}) =>
      t.mutation(api.devices.setDeviceSnippet, { api_token: UNBOUND, device_id: HOST, snippet: "app_push", enabled, ...args }),
    /** The push logins the server kept. */
    kept: () => t.run(async (ctx) => (await ctx.db.query("github_installation_tokens").collect()).map((r) => r.token)),
  };
}
type World = Awaited<ReturnType<typeof world>>;

type Reply = { status?: number; json?: any } | "hang" | "down";
/** GitHub's side: one reply per question, and every request it got. */
const yes = (): Record<"user" | "read" | "access" | "push", Reply> => ({
  user: { json: { id: 77, login: "mona" } },
  read: { status: 201, json: { token: READ_TOKEN } },
  access: { json: { permission: "write", user: { id: 77, login: "mona" } } },
  push: { status: 201, json: { token: PUSH_TOKEN, expires_at: "2030-01-01T00:00:00Z", permissions: { contents: "write" } } },
});
let github = yes();
let seen: { url: string; init: any; question: string }[] = [];
/** The limit the asked requests share. It runs out once a request hangs, never on a clock a busy machine can outrun. */
let limit = new AbortController();
const asked = () => seen.map((r) => r.question);

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;
const env = { GITHUB_APP_ID: process.env.GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY: process.env.GITHUB_APP_PRIVATE_KEY };
const printed: string[] = [];
const spies = (["log", "warn", "error", "info", "debug"] as const).map((k) => spyOn(console, k).mockImplementation((...a: any[]) => { printed.push(a.map(String).join(" ")); }));

beforeAll(() => {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = btoa(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string);
});
beforeEach(() => {
  github = yes();
  seen = [];
  printed.length = 0;
  globalThis.fetch = (async (url: any, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    const question = String(url).endsWith("/user") ? "user"
      : String(url).endsWith("/access_tokens") ? (body?.permissions?.metadata ? "read" : "push")
      : String(url).endsWith("/permission") ? "access" : "repository";
    seen.push({ url: String(url), init, question });
    const reply = (github as any)[question] as Reply | undefined;
    if (!reply) throw new Error(`unexpected request ${url}`);
    if (reply === "down") throw new Error(`connect failed ${BASIC} ${READ_TOKEN}`);
    if (reply === "hang") return new Promise((_ok, fail) => {
      init.signal?.addEventListener("abort", () => fail(init.signal.reason));
      limit.abort(new DOMException("The operation timed out.", "TimeoutError"));
    });
    return new Response(JSON.stringify(reply.json ?? { message: `no ${READ_TOKEN}` }), { status: reply.status ?? 200 });
  }) as any;
});
afterEach(() => {
  AbortSignal.timeout = realTimeout;
  listOnly(...shipped);
});
afterAll(() => {
  globalThis.fetch = realFetch;
  spies.forEach((s) => s.mockRestore());
  for (const [name, value] of Object.entries(env)) value === undefined ? delete process.env[name] : (process.env[name] = value);
});

/** One request of a machine's git helper. */
const login = (w: World, args: Record<string, any> = {}): Promise<any> =>
  w.t.action(api.cloud.hostGitCredential, { api_token: BOUND, device_id: HOST, repository: REPO, ...args });
const reasonOf = async (w: World, args?: Record<string, any>) => {
  const answer = await login(w, args);
  expect(answer.password).toBeUndefined();
  expect(asked()).not.toContain("push");
  return answer.reason as string;
};
/** What the credential's query says about a request, before GitHub is asked. */
const resolved = (w: World, args: Record<string, any> = {}, as: { query: World["t"]["query"] } = w.t): Promise<any> =>
  as.query(internal.cloud.hostGitInstallation, { device_id: HOST, repository: REPO, ...args });

describe("a listed machine asks GitHub with the app's own token", () => {
  test("a person who may write gets a login for that one repository", async () => {
    const w = await world();
    expect(await login(w)).toEqual({ username: "x-access-token", password: PUSH_TOKEN, expires_at: Date.parse("2030-01-01T00:00:00Z"), installation_id: 4242 });
    expect(asked()).toEqual(["user", "read", "access", "push"]);
    const [me, read, access, push] = seen;
    expect(me.init.headers.Authorization).toBe(`Bearer ${BASIC}`);
    expect(read.url).toBe("https://api.github.com/app/installations/4242/access_tokens");
    expect(JSON.parse(read.init.body)).toEqual({ repositories: ["widgets"], permissions: { metadata: "read" } });
    expect(access.url).toBe(`https://api.github.com/repos/${REPO}/collaborators/mona/permission`);
    expect(access.init.headers.Authorization).toBe(`Bearer ${READ_TOKEN}`);
    expect(JSON.parse(push.init.body).repositories).toEqual(["widgets"]);
    // The push login is the only token that is kept.
    expect(await w.kept()).toEqual([PUSH_TOKEN]);
  });

  test("admin is a yes; read, none, triage and a missing answer are not", async () => {
    github.access = { json: { permission: "admin", user: { id: 77 } } };
    expect((await login(await world())).password).toBe(PUSH_TOKEN);
    for (const permission of ["read", "none", "triage", "WRITE", ""]) {
      seen = [];
      github.access = { json: { permission, user: { id: 77 } } };
      expect(await reasonOf(await world())).toBe(CANNOT);
    }
    for (const json of [{ user: { id: 77 } }, { user: { id: 77 }, permission: true }, { user: { id: 77 }, role_name: "admin" }]) {
      seen = [];
      github.access = { json };
      expect(await reasonOf(await world())).toBe(CANNOT);
    }
  });

  test("the account's id decides, in both answers", async () => {
    for (const id of [78, "77", null, undefined, 7.7]) {
      seen = [];
      github = { ...yes(), user: { json: { id, login: "mona" } } };
      expect(await reasonOf(await world())).toContain("is not the account linked to you");
      expect(asked()).toEqual(["user"]);
    }
    for (const [id, reason] of [[78, CANNOT], [7.7, CANNOT], ["mona", CANNOT], [null, UNCLEAR], [undefined, UNCLEAR]] as const) {
      seen = [];
      github = { ...yes(), access: { json: { permission: "admin", user: { id, login: "mona" } } } };
      expect(await reasonOf(await world())).toBe(reason);
    }
    github = { ...yes(), access: { json: { permission: "admin" } } };
    expect(await reasonOf(await world())).toBe(UNCLEAR);
  });

  test("a renamed login is asked about under its new name, and an answer without one asks nothing", async () => {
    github.user = { json: { id: 77, login: "new/name" } };
    expect((await login(await world())).password).toBe(PUSH_TOKEN);
    expect(seen[2].url).toBe(`https://api.github.com/repos/${REPO}/collaborators/new%2Fname/permission`);
    for (const loginName of [undefined, "", 5]) {
      seen = [];
      github.user = { json: { id: 77, login: loginName } };
      expect(await reasonOf(await world())).toBe(UNCLEAR);
      expect(asked()).toEqual(["user"]);
    }
  });

  test("a sign-in GitHub refuses is forgotten, and the next request is refused too", async () => {
    github.user = { status: 401 };
    const w = await world();
    expect(await reasonOf(w)).toBe(`GitHub no longer accepts the sign-in codecast holds for you, so it cannot confirm you may push to ${REPO}. ${SIGN_IN}`);
    expect((await w.person()).github_access_token).toBeUndefined();
    expect((await w.person()).github_id).toBe("77");
    seen = [];
    github = yes();
    expect(await reasonOf(w)).toBe(`codecast holds no GitHub sign-in of yours, so GitHub cannot confirm that you may push to ${REPO}. ${SIGN_IN}`);
    expect(asked()).toEqual([]);
  });

  test("an error, a rate limit, a redirect or no connection is a no at every step, and the sign-in stays", async () => {
    for (const step of ["user", "read", "access"] as const) {
      const bad: Reply[] = ["down", { status: 500 }, { status: 403 }, { status: 404 }, { status: 429 }, { status: 302 }, { status: 204 }];
      if (step !== "user") bad.push({ status: 401 });
      for (const reply of bad.map((r) => (typeof r === "object" && r.status === 204 ? { json: null } : r))) {
        seen = [];
        github = { ...yes(), [step]: reply };
        const w = await world();
        // No such collaborator, or a repository the app cannot see: GitHub's 404 there is a plain no.
        const no = step === "access" && typeof reply === "object" && reply.status === 404 ? CANNOT : UNCLEAR;
        expect(await reasonOf(w)).toBe(no);
        expect((await w.person()).github_access_token).toBe(BASIC);
      }
    }
  });

  test("requests that hang end at one shared limit, which leaves the helper time for the login", async () => {
    const limits: number[] = [];
    AbortSignal.timeout = (ms) => { limits.push(ms); return (limit = new AbortController()).signal; };
    for (const step of ["user", "read", "access"] as const) {
      github = { ...yes(), [step]: "hang" };
      const w = await world();
      expect(await reasonOf(w)).toBe(UNCLEAR);
      expect((await w.person()).github_access_token).toBe(BASIC);
      seen = [];
    }
    expect(limits).toEqual([9_000, 9_000, 9_000]);
  });

  test("redirects are not followed", async () => {
    await login(await world());
    expect(seen.slice(0, 3).map((r) => r.init.redirect)).toEqual(["manual", "manual", "manual"]);
  });

  test("an app that cannot sign asks nothing with its own token", async () => {
    const id = process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_ID;
    try {
      expect(await reasonOf(await world())).toBe(UNCLEAR);
      expect(asked()).toEqual(["user"]);
    } finally {
      process.env.GITHUB_APP_ID = id;
    }
  });

  test("somebody who unlinked GitHub is refused without a request", async () => {
    const w = await world();
    await w.t.withIdentity({ subject: `${w.user}|session` }).mutation(api.users.unlinkGitHub, {});
    expect((await w.person()).github_id).toBeUndefined();
    expect(await reasonOf(w)).toContain(SIGN_IN);
    expect(asked()).toEqual([]);
  });

  test("neither the token that reads access nor the person's sign-in shows in an answer, a log, an error or the cache", async () => {
    const said: string[] = [];
    for (const step of ["user", "read", "access", "push"] as const) {
      for (const reply of [undefined, "down", { status: 500 }, { status: 401 }] as const) {
        github = { ...yes(), ...(reply ? { [step]: reply } : {}) };
        if (step === "push" && reply) continue; // GitHub's own words on the push login are today's path.
        const w = await world();
        said.push(JSON.stringify([await login(w), await w.kept()]));
      }
    }
    for (const text of [...said, ...printed]) {
      expect(text).not.toContain(READ_TOKEN);
      expect(text).not.toContain(BASIC);
    }
  });
});

describe("the switch", () => {
  test("`cast devices set <device> app_push on|off` decides whether the machine's next request gets a login", async () => {
    const w = await world({ host: { app_push: undefined, settings: { hooks_enabled: true } } });
    const OFF = `push to ${REPO} through the codecast GitHub App is switched off for this machine. Ask the machine's person to switch it on`;
    expect(await reasonOf(w)).toBe(OFF);
    await w.turn(true);
    expect((await login(w)).password).toBe(PUSH_TOKEN);
    seen = [];
    await w.turn(false);
    expect(await reasonOf(w)).toBe(OFF);
    expect(asked()).toEqual([]);
    // The server's own field: the machine is sent nothing and its settings stay as they are.
    expect(await w.device()).toMatchObject({ app_push: false, settings: { hooks_enabled: true } });
    expect(await w.t.run((ctx) => ctx.db.query("daemon_commands").collect())).toEqual([]);
  });

  test("the web's switch writes the same field", async () => {
    const w = await world({ host: { app_push: undefined } });
    const web = w.t.withIdentity({ subject: `${w.user}|session` });
    for (const enabled of [true, false]) {
      await web.mutation(api.dispatch.dispatch, { action: "setDeviceSnippet", args: [HOST, { snippet: "app_push", enabled }] });
      expect((await w.device()).app_push).toBe(enabled);
    }
  });

  test("a second machine of the same person has no switch and gets the answer from before", async () => {
    const w = await world();
    for (const enabled of [true, false]) {
      await expect(w.turn(enabled, { device_id: BOX_2 })).rejects.toThrow("app_push is not available for this machine");
    }
    expect((await w.device(w.second)).app_push).toBeUndefined();
    // Not even with the field set on its row.
    await w.t.run((ctx) => ctx.db.patch(w.second, { app_push: true }));
    expect(await reasonOf(w, { api_token: BOUND_2, device_id: BOX_2 })).toBe(TODAY_BASIC);
    expect(asked()).toEqual([]);
  });

  test("another account cannot set it, on the machine or on its own row with the same id", async () => {
    const w = await world({ host: { app_push: undefined } });
    await expect(w.turn(true, { api_token: "cast-two" })).rejects.toThrow("Unknown device");
    const theirs = await w.t.run((ctx) => ctx.db.insert("devices", { user_id: w.other, device_id: HOST, label: "Box", platform: "linux", is_remote: true, last_seen: 1 }));
    await expect(w.turn(true, { api_token: "cast-two" })).rejects.toThrow("app_push is not available for this machine");
    expect([(await w.device()).app_push, (await w.device(theirs)).app_push]).toEqual([undefined, undefined]);
  });

  test("no daemon knows the name, and no other backend file touches the field", () => {
    expect(isMachineSetting("app_push")).toBe(false);
    expect(snippetBySlug("app_push")).toBeUndefined();
    const files = (readdirSync(import.meta.dir, { recursive: true }) as string[])
      .filter((f) => f.endsWith(".ts") && !/\.test\.ts$/.test(f) && readFileSync(join(import.meta.dir, f), "utf8").includes("app_push"));
    expect(files.sort()).toEqual(["cloud.ts", "devices.ts", "lib/hostPushAccess.ts", "schema.ts"]);
  });
});

describe("the machine is the one its login is bound to", () => {
  test("a login bound to another machine, and one bound to none, get the answer from before, whatever the switch says", async () => {
    for (const app_push of [true, undefined]) {
      for (const api_token of [BOUND_2, UNBOUND]) {
        const w = await world({ host: { app_push } });
        expect(await resolved(w, { api_token })).not.toHaveProperty("app_push");
        expect(await reasonOf(w, { api_token })).toBe(TODAY_BASIC);
        expect(asked()).toEqual([]);
      }
    }
  });

  test("a browser session, alone or beside somebody else's login, gets the answer from before", async () => {
    for (const app_push of [true, undefined]) {
      const w = await world({ host: { app_push } });
      for (const args of [{}, { api_token: "cast-two" }, { api_token: "no-such-login" }]) {
        const got = await resolved(w, args, w.t.withIdentity({ subject: `${w.user}|session` }));
        expect(got).toMatchObject({ viewer_user_id: w.user, viewer_github_token: null, viewer_github_gap: "connect" });
        expect(got).not.toHaveProperty("app_push");
      }
    }
  });

  test("a login bound to the listed machine goes on", async () => {
    expect((await resolved(await world(), { api_token: BOUND })).app_push).toEqual({ on: true, github_id: "77", token: BASIC });
    expect((await resolved(await world({ host: { app_push: undefined } }), { api_token: BOUND })).app_push.on).toBe(false);
  });
});

describe("everyone else gets the answer they got before", () => {
  test("the same device id under another account is not the listed machine", async () => {
    const w = await world();
    await w.t.run((ctx) => ctx.db.insert("devices", { user_id: w.other, device_id: HOST, label: "Box", platform: "linux", is_remote: true, last_seen: 1, app_push: true }));
    expect(await reasonOf(w, { api_token: `cast-two-bound.${HOST}` })).toBe(TODAY_BASIC);
    expect(asked()).toEqual([]);
  });

  test("another repository, and a list that names the machine by less than its full id or not at all", async () => {
    const w = await world();
    expect(await reasonOf(w, { repository: "acme/other" })).toBe(TODAY_BASIC.replace(REPO, "acme/other"));
    listOnly({ repository: REPO, hash: await sha256Hex(`${HOST.slice(0, 8)}:${w.user}`) });
    expect(await reasonOf(w)).toBe(TODAY_BASIC);
    listOnly();
    expect(await reasonOf(w)).toBe(TODAY_BASIC);
    await expect(w.turn(true)).rejects.toThrow("app_push is not available for this machine");
    expect(asked()).toEqual([]);
  });

  test("a listed device that is not a cloud host is refused as before", async () => {
    expect(await reasonOf(await world({ host: { is_remote: false } }))).toBe(`device ${HOST.slice(0, 8)} is not a cloud host of yours`);
  });

  test("a sign-in with repo access keeps its own path, on a listed machine too and whatever the switch says", async () => {
    for (const github_scopes of [["read:user", "user:email", "repo", "read:org"], undefined]) {
      for (const app_push of [true, undefined]) {
        seen = [];
        (github as any).repository = { json: { permissions: { push: true } } };
        const w = await world({ person: { github_access_token: "gho_wide", github_scopes }, host: { app_push } });
        expect((await login(w)).password).toBe(PUSH_TOKEN);
        expect(asked()).toEqual(["repository", "push"]);
        expect(seen[0].init.headers.Authorization).toBe("Bearer gho_wide");
      }
    }
  });

  test("a person's own installation needs no question", async () => {
    expect((await login(await world({ own: true, installation: { account_type: "User", account_id: 77 } }))).password).toBe(PUSH_TOKEN);
    expect(asked()).toEqual(["push"]);
  });

  test("a person's own installation on an organization is not a team's: it keeps its own path, whatever the switch says", async () => {
    for (const account_type of ["Organization", "User"] as const) {
      for (const app_push of [undefined, false, true]) {
        const over = { own: true, host: { app_push }, installation: { account_type } };
        const got = await resolved(await world(over), { api_token: BOUND });
        expect(got).toMatchObject({ personal: false, own_install: true });
        expect(got).not.toHaveProperty("app_push");
        // The installation's token asks about the stored login; the person's own sign-in is not used.
        github = yes();
        seen = [];
        expect((await login(await world(over))).password).toBe(PUSH_TOKEN);
        expect(asked()).toEqual(["push", "access", "push"]);
        expect(seen[1].url).toBe(`https://api.github.com/repos/${REPO}/collaborators/stored-login/permission`);
        // And a no there is that path's own no.
        github.access = { json: { permission: "read", user: { id: 77 } } };
        expect((await login(await world(over))).reason).toBe(`your GitHub account (stored-login) cannot push to ${REPO}, so the acme installation will not push for you`);
      }
    }
  });
});

test("the fixed list holds one entry at most, by hash", () => {
  expect(APP_PUSH_MACHINES.length).toBeLessThanOrEqual(1);
  for (const { repository, hash } of APP_PUSH_MACHINES) {
    expect(repository).toBe(repository.toLowerCase());
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  }
});
