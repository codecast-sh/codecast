// Asking GitHub with the app's own token whether a person may push, for the machines on the fixed list
// (lib/hostPushAccess.ts). The answer hands a push login to a machine, so most cases are refusals. GitHub is a stub
// here and the listed machine, person and repository are invented.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getFunctionName } from "convex/server";
import { isMachineSetting, snippetBySlug } from "@codecast/shared/contracts";
import { makeFakeDb } from "./testDb";
import { hashToken } from "./apiTokens";
import { hostGitAnswer, hostGitCredential } from "./cloud";
import { performSetDeviceSnippet, setDeviceSnippet } from "./devices";
import { forgetRevokedGithubToken } from "./githubApi";
import { APP_PUSH_MACHINES, setAppPush, setAppPushOn, type AppPushEntry } from "./lib/hostPushAccess";
import { sha256Hex } from "./lib/hash";
import { unlinkGitHub } from "./users";

const USER = "users_1" as any;
const OTHER = "users_2" as any;
const TEAM = "teams_1" as any;
const HOST = "box-0001-full-device-id";
const REPO = "acme/widgets";
const BASIC = "gho_basic";
const READ_TOKEN = "ghs_metadata_only";
const PUSH_TOKEN = "ghs_push";
let ENTRIES: AppPushEntry[] = [];

const SIGN_IN = "Sign in with GitHub once in codecast (the basic sign-in is enough, no repo access needed), then retry";
const UNCLEAR = `GitHub could not confirm that you may push to ${REPO}. Retry in a moment`;
const CANNOT = `your GitHub account (mona) cannot push to ${REPO}, so the acme installation will not push for you`;
const TODAY_BASIC = `the acme installation covers ${REPO}, but GitHub could not confirm that you may push there. Allow repo access in Settings > Accounts and retry`;

const person = (over: Record<string, any> = {}) => ({
  _id: USER, email: "a@example.com", github_id: "77", github_username: "stored-login",
  github_access_token: BASIC, github_scopes: ["read:user", "user:email"], ...over,
});
const host = (over: Record<string, any> = {}) => ({ _id: "dev_host", user_id: USER, device_id: HOST, is_remote: true, last_seen: 1, app_push: true, ...over });
const installation = (over: Record<string, any> = {}) => ({
  _id: "install_1", installation_id: 4242, account_login: "acme", account_type: "Organization", account_id: 1,
  repository_selection: "all", created_at: 0, updated_at: 0, team_id: TEAM, ...over,
});

async function database(over: Record<string, any[]> = {}) {
  return makeFakeDb({
    users: [person(), person({ _id: OTHER })],
    api_tokens: [
      { _id: "tok_1", user_id: USER, token_hash: await hashToken("cast-one") },
      { _id: "tok_2", user_id: OTHER, token_hash: await hashToken("cast-two") },
      { _id: "tok_3", user_id: USER, token_hash: await hashToken("cast-bound-here"), device_id: HOST },
      { _id: "tok_4", user_id: USER, token_hash: await hashToken("cast-bound-elsewhere"), device_id: "box-2" },
    ],
    devices: [host()],
    team_memberships: [{ _id: "mem_1", user_id: USER, team_id: TEAM, role: "member" }, { _id: "mem_2", user_id: OTHER, team_id: TEAM, role: "member" }],
    github_app_installations: [installation()],
    ...over,
  });
}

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
const asked = () => seen.map((r) => r.question);

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;
const env = { GITHUB_APP_ID: process.env.GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY: process.env.GITHUB_APP_PRIVATE_KEY };
const printed: string[] = [];
const spies = (["log", "warn", "error", "info", "debug"] as const).map((k) => spyOn(console, k).mockImplementation((...a: any[]) => { printed.push(a.map(String).join(" ")); }));

beforeAll(async () => {
  ENTRIES = [{ repository: REPO, hash: await sha256Hex(`${HOST}:${USER}`) }];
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
    if (reply === "hang") return new Promise((_ok, fail) => init.signal?.addEventListener("abort", () => fail(init.signal.reason)));
    return new Response(JSON.stringify(reply.json ?? { message: `no ${READ_TOKEN}` }), { status: reply.status ?? 200 });
  }) as any;
});
afterEach(() => { AbortSignal.timeout = realTimeout; });
afterAll(() => {
  globalThis.fetch = realFetch;
  spies.forEach((s) => s.mockRestore());
  for (const [name, value] of Object.entries(env)) value === undefined ? delete process.env[name] : (process.env[name] = value);
});

/** One request of a machine's git helper, with the invented list in place of the fixed one. */
async function login(db: any, args: Record<string, any> = {}, entries = ENTRIES) {
  const writes: { name: string; args: any }[] = [];
  const answer: any = await (hostGitCredential as any)._handler({
    runQuery: async (ref: any, a: any) => {
      const name = getFunctionName(ref);
      if (name === "cloud:hostGitInstallation") return hostGitAnswer({ db, auth: { getUserIdentity: async () => null } }, a, entries);
      if (name === "githubApp:getCachedToken") return null;
      throw new Error(`unexpected query ${name}`);
    },
    runMutation: async (ref: any, a: any) => {
      const name = getFunctionName(ref);
      writes.push({ name, args: a });
      if (name === "githubApi:forgetRevokedGithubToken") return (forgetRevokedGithubToken as any)._handler({ db }, a);
      if (name === "githubApp:cacheToken") return null;
      throw new Error(`unexpected mutation ${name}`);
    },
  }, { api_token: "cast-one", device_id: HOST, repository: REPO, ...args });
  return { answer, writes };
}
const reasonOf = async (db: any, args?: Record<string, any>) => {
  const { answer } = await login(db, args);
  expect(answer.password).toBeUndefined();
  expect(asked()).not.toContain("push");
  return answer.reason as string;
};
const user = (db: any) => db.get(USER);

describe("a listed machine asks GitHub with the app's own token", () => {
  test("a person who may write gets a login for that one repository", async () => {
    const { answer, writes } = await login(await database());
    expect(answer).toEqual({ username: "x-access-token", password: PUSH_TOKEN, expires_at: Date.parse("2030-01-01T00:00:00Z"), installation_id: 4242 });
    expect(asked()).toEqual(["user", "read", "access", "push"]);
    const [me, read, access, push] = seen;
    expect(me.init.headers.Authorization).toBe(`Bearer ${BASIC}`);
    expect(read.url).toBe("https://api.github.com/app/installations/4242/access_tokens");
    expect(JSON.parse(read.init.body)).toEqual({ repositories: ["widgets"], permissions: { metadata: "read" } });
    expect(access.url).toBe(`https://api.github.com/repos/${REPO}/collaborators/mona/permission`);
    expect(access.init.headers.Authorization).toBe(`Bearer ${READ_TOKEN}`);
    expect(JSON.parse(push.init.body).repositories).toEqual(["widgets"]);
    // The push login is the only token that is kept.
    expect(writes.map((w) => [w.name, w.args.token])).toEqual([["githubApp:cacheToken", PUSH_TOKEN]]);
  });

  test("admin is a yes; read, none, triage and a missing answer are not", async () => {
    github.access = { json: { permission: "admin", user: { id: 77 } } };
    expect((await login(await database())).answer.password).toBe(PUSH_TOKEN);
    for (const permission of ["read", "none", "triage", "WRITE", ""]) {
      seen = [];
      github.access = { json: { permission, user: { id: 77 } } };
      expect(await reasonOf(await database())).toBe(CANNOT);
    }
    for (const json of [{ user: { id: 77 } }, { user: { id: 77 }, permission: true }, { user: { id: 77 }, role_name: "admin" }]) {
      seen = [];
      github.access = { json };
      expect(await reasonOf(await database())).toBe(CANNOT);
    }
  });

  test("the account's id decides, in both answers", async () => {
    for (const id of [78, "77", null, undefined, 7.7]) {
      seen = [];
      github = { ...yes(), user: { json: { id, login: "mona" } } };
      expect(await reasonOf(await database())).toContain("is not the account linked to you");
      expect(asked()).toEqual(["user"]);
    }
    for (const [id, reason] of [[78, CANNOT], [7.7, CANNOT], ["mona", CANNOT], [null, UNCLEAR], [undefined, UNCLEAR]] as const) {
      seen = [];
      github = { ...yes(), access: { json: { permission: "admin", user: { id, login: "mona" } } } };
      expect(await reasonOf(await database())).toBe(reason);
    }
    github = { ...yes(), access: { json: { permission: "admin" } } };
    expect(await reasonOf(await database())).toBe(UNCLEAR);
  });

  test("a renamed login is asked about under its new name, and an answer without one asks nothing", async () => {
    github.user = { json: { id: 77, login: "new/name" } };
    expect((await login(await database())).answer.password).toBe(PUSH_TOKEN);
    expect(seen[2].url).toBe(`https://api.github.com/repos/${REPO}/collaborators/new%2Fname/permission`);
    for (const loginName of [undefined, "", 5]) {
      seen = [];
      github.user = { json: { id: 77, login: loginName } };
      expect(await reasonOf(await database())).toBe(UNCLEAR);
      expect(asked()).toEqual(["user"]);
    }
  });

  test("a sign-in GitHub refuses is forgotten, and the next request is refused too", async () => {
    github.user = { status: 401 };
    const db = await database();
    expect(await reasonOf(db)).toBe(`GitHub no longer accepts the sign-in codecast holds for you, so it cannot confirm you may push to ${REPO}. ${SIGN_IN}`);
    expect((await user(db)).github_access_token).toBeUndefined();
    expect((await user(db)).github_id).toBe("77");
    seen = [];
    github = yes();
    expect(await reasonOf(db)).toBe(`codecast holds no GitHub sign-in of yours, so GitHub cannot confirm that you may push to ${REPO}. ${SIGN_IN}`);
    expect(asked()).toEqual([]);
  });

  test("an error, a rate limit, a redirect or no connection is a no at every step, and the sign-in stays", async () => {
    for (const step of ["user", "read", "access"] as const) {
      const bad: Reply[] = ["down", { status: 500 }, { status: 403 }, { status: 404 }, { status: 429 }, { status: 302 }, { status: 204 }];
      if (step !== "user") bad.push({ status: 401 });
      for (const reply of bad.map((r) => (typeof r === "object" && r.status === 204 ? { json: null } : r))) {
        seen = [];
        github = { ...yes(), [step]: reply };
        const db = await database();
        // No such collaborator, or a repository the app cannot see: GitHub's 404 there is a plain no.
        const no = step === "access" && typeof reply === "object" && reply.status === 404 ? CANNOT : UNCLEAR;
        expect(await reasonOf(db)).toBe(no);
        expect((await user(db)).github_access_token).toBe(BASIC);
      }
    }
  });

  test("requests that hang end at one shared limit, which leaves the helper time for the login", async () => {
    const limits: number[] = [];
    AbortSignal.timeout = (ms) => { limits.push(ms); return realTimeout.call(AbortSignal, 20); };
    for (const step of ["user", "read", "access"] as const) {
      github = { ...yes(), [step]: "hang" };
      const db = await database();
      expect(await reasonOf(db)).toBe(UNCLEAR);
      expect((await user(db)).github_access_token).toBe(BASIC);
      seen = [];
    }
    expect(limits).toEqual([9_000, 9_000, 9_000]);
  }, 2_000);

  test("redirects are not followed", async () => {
    await login(await database());
    expect(seen.slice(0, 3).map((r) => r.init.redirect)).toEqual(["manual", "manual", "manual"]);
  });

  test("an app that cannot sign asks nothing with its own token", async () => {
    const id = process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_ID;
    try {
      expect(await reasonOf(await database())).toBe(UNCLEAR);
      expect(asked()).toEqual(["user"]);
    } finally {
      process.env.GITHUB_APP_ID = id;
    }
  });

  test("somebody who unlinked GitHub is refused without a request", async () => {
    const db = await database();
    await (unlinkGitHub as any)._handler({ db, auth: { getUserIdentity: async () => ({ subject: `${USER}|session` }) } }, {});
    expect((await user(db)).github_id).toBeUndefined();
    expect(await reasonOf(db)).toContain(SIGN_IN);
    expect(asked()).toEqual([]);
  });

  test("neither the token that reads access nor the person's sign-in shows in an answer, a log, an error or the cache", async () => {
    const said: string[] = [];
    for (const step of ["user", "read", "access", "push"] as const) {
      for (const reply of [undefined, "down", { status: 500 }, { status: 401 }] as const) {
        github = { ...yes(), ...(reply ? { [step]: reply } : {}) };
        if (step === "push" && reply) continue; // GitHub's own words on the push login are today's path.
        const { answer, writes } = await login(await database());
        said.push(JSON.stringify([answer, writes.filter((w) => w.name === "githubApp:cacheToken")]));
      }
    }
    for (const text of [...said, ...printed]) {
      expect(text).not.toContain(READ_TOKEN);
      expect(text).not.toContain(BASIC);
    }
  });
});

describe("the switch", () => {
  test("a listed machine without it is refused, and the reason says whom to ask", async () => {
    for (const app_push of [undefined, false]) {
      const db = await database({ devices: [host({ app_push })] });
      const reason = await reasonOf(db);
      expect(reason).toBe(`push to ${REPO} through the codecast GitHub App is switched off for this machine. Ask the machine's person to switch it on`);
      expect(asked()).toEqual([]);
    }
  });

  test("switched off between two requests, the second is refused", async () => {
    const db = await database();
    expect((await login(db)).answer.password).toBe(PUSH_TOKEN);
    await setAppPushOn({ db }, USER, HOST, false, ENTRIES);
    seen = [];
    expect(await reasonOf(db)).toContain("switched off for this machine");
    await setAppPushOn({ db }, USER, HOST, true, ENTRIES);
    expect((await login(db)).answer.password).toBe(PUSH_TOKEN);
  });

  const setting = (db: any, handed: any[] = []) => ({
    db,
    auth: { getUserIdentity: async () => null },
    runMutation: async (ref: any, a: any) => {
      expect(getFunctionName(ref)).toBe("lib/hostPushAccess:setAppPush");
      handed.push(a);
      return setAppPushOn({ db }, a.user_id, a.device_id, a.enabled, ENTRIES);
    },
  });

  test("`cast devices set <device> app_push` writes the field, sends the machine nothing and leaves its settings alone", async () => {
    const db = await database({ devices: [host({ app_push: undefined, settings: { hooks_enabled: true } })] });
    await (setDeviceSnippet as any)._handler(setting(db), { api_token: "cast-one", device_id: HOST, snippet: "app_push", enabled: true });
    expect(await db.get("dev_host")).toMatchObject({ app_push: true, settings: { hooks_enabled: true } });
    await performSetDeviceSnippet(setting(db), USER, HOST, { snippet: "app_push", enabled: false } as any);
    expect(await db.get("dev_host")).toMatchObject({ app_push: false, settings: { hooks_enabled: true } });
    expect(await db.query("daemon_commands").collect()).toEqual([]);
  });

  test("another account cannot set it, on the machine or on its own row with the same id", async () => {
    const db = await database({ devices: [host({ app_push: undefined })] });
    const set = () => (setDeviceSnippet as any)._handler(setting(db), { api_token: "cast-two", device_id: HOST, snippet: "app_push", enabled: true });
    await expect(set()).rejects.toThrow("Unknown device");
    await expect(setAppPushOn({ db }, OTHER, HOST, true, ENTRIES)).rejects.toThrow("Unknown device");
    await db.insert("devices", { user_id: OTHER, device_id: HOST, is_remote: true, last_seen: 1 });
    await expect(set()).rejects.toThrow("app_push is not available for this machine");
    expect((await db.query("devices").collect()).map((d: any) => d.app_push)).toEqual([undefined, undefined]);
  });

  test("a machine on no list has no switch", async () => {
    const db = await database({ devices: [host({ app_push: undefined }), host({ _id: "dev_2", device_id: "box-2", app_push: undefined })] });
    for (const enabled of [true, false]) {
      await expect(setAppPushOn({ db }, USER, "box-2", enabled, ENTRIES)).rejects.toThrow("app_push is not available for this machine");
      // The registered function knows the fixed list alone.
      await expect((setAppPush as any)._handler({ db }, { user_id: USER, device_id: HOST, enabled })).rejects.toThrow("app_push is not available");
    }
    expect((await db.get("dev_2")).app_push).toBeUndefined();
  });

  test("no daemon knows the name, and no other backend file touches the field", () => {
    expect(isMachineSetting("app_push")).toBe(false);
    expect(snippetBySlug("app_push")).toBeUndefined();
    const files = (readdirSync(import.meta.dir, { recursive: true }) as string[])
      .filter((f) => f.endsWith(".ts") && !/\.test\.ts$/.test(f) && readFileSync(join(import.meta.dir, f), "utf8").includes("app_push"));
    expect(files.sort()).toEqual(["cloud.ts", "devices.ts", "lib/hostPushAccess.ts", "schema.ts"]);
  }, 60_000);
});

describe("the machine is the one its login is bound to", () => {
  // A bound login travels with the device it is bound to, here not the one the request names.
  const BOUND_ELSEWHERE = "cast-bound-elsewhere.box-2";
  const session = (id: string) => ({ getUserIdentity: async () => ({ subject: `${id}|session` }) });
  const answer = async (app_push: boolean | undefined, args: Record<string, any>, auth: any = { getUserIdentity: async () => null }): Promise<any> =>
    hostGitAnswer({ db: await database({ devices: [host({ app_push })] }), auth }, { device_id: HOST, repository: REPO, ...args }, ENTRIES);

  test("a login bound to another machine gets the answer from before, whatever the switch says", async () => {
    for (const app_push of [true, undefined]) {
      expect(await answer(app_push, { api_token: BOUND_ELSEWHERE })).not.toHaveProperty("app_push");
      const db = await database({ devices: [host({ app_push })] });
      expect(await reasonOf(db, { api_token: BOUND_ELSEWHERE })).toBe(TODAY_BASIC);
      expect(asked()).toEqual([]);
    }
  });

  test("a browser session, alone or beside somebody else's login, gets the answer from before", async () => {
    for (const app_push of [true, undefined]) {
      for (const args of [{}, { api_token: "cast-two" }, { api_token: "no-such-login" }]) {
        const got = await answer(app_push, args, session(USER));
        expect(got).toMatchObject({ viewer_user_id: USER, viewer_github_token: null, viewer_github_gap: "connect" });
        expect(got).not.toHaveProperty("app_push");
      }
    }
  });

  test("a login bound to the listed machine, and one bound to none, go on", async () => {
    for (const api_token of [`cast-bound-here.${HOST}`, "cast-one"]) {
      expect((await answer(true, { api_token })).app_push).toEqual({ on: true, github_id: "77", token: BASIC });
      expect((await answer(undefined, { api_token })).app_push.on).toBe(false);
      expect((await login(await database(), { api_token })).answer.password).toBe(PUSH_TOKEN);
    }
  });
});

describe("everyone else gets the answer they got before", () => {
  test("the same device id under another account is not the listed machine", async () => {
    const db = await database({ devices: [host(), host({ _id: "dev_theirs", user_id: OTHER })] });
    expect(await reasonOf(db, { api_token: "cast-two" })).toBe(TODAY_BASIC);
    expect(asked()).toEqual([]);
  });

  test("another machine of the same person, another repository, and a list without the machine", async () => {
    const db = await database({ devices: [host(), host({ _id: "dev_2", device_id: "box-2" })] });
    expect(await reasonOf(db, { device_id: "box-2" })).toBe(TODAY_BASIC);
    expect(await reasonOf(db, { repository: "acme/other" })).toBe(TODAY_BASIC.replace(REPO, "acme/other"));
    expect((await login(db, {}, [])).answer).toEqual({ reason: TODAY_BASIC });
    expect((await login(db, {}, undefined)).answer.password).toBe(PUSH_TOKEN);
    expect((await login(db, {}, [{ repository: REPO, hash: await sha256Hex(`${HOST.slice(0, 8)}:${USER}`) }])).answer).toEqual({ reason: TODAY_BASIC });
  });

  test("a listed device that is not a cloud host is refused as before", async () => {
    const db = await database({ devices: [host({ is_remote: false })] });
    expect(await reasonOf(db)).toBe(`device ${HOST.slice(0, 8)} is not a cloud host of yours`);
  });

  test("a sign-in with repo access keeps its own path, on a listed machine too and whatever the switch says", async () => {
    for (const github_scopes of [["read:user", "user:email", "repo", "read:org"], undefined]) {
      for (const app_push of [true, undefined]) {
        seen = [];
        (github as any).repository = { json: { permissions: { push: true } } };
        const db = await database({ users: [person({ github_access_token: "gho_wide", github_scopes })], devices: [host({ app_push })] });
        expect((await login(db)).answer.password).toBe(PUSH_TOKEN);
        expect(asked()).toEqual(["repository", "push"]);
        expect(seen[0].init.headers.Authorization).toBe("Bearer gho_wide");
      }
    }
  });

  test("a person's own installation needs no question", async () => {
    const db = await database({ github_app_installations: [installation({ team_id: undefined, scope_user_id: USER, account_type: "User", account_id: 77 })] });
    expect((await login(db)).answer.password).toBe(PUSH_TOKEN);
    expect(asked()).toEqual(["push"]);
  });

  test("a person's own installation on an organization is not a team's: it keeps its own path, whatever the switch says", async () => {
    for (const account_type of ["Organization", "User"]) {
      for (const app_push of [undefined, false, true]) {
        const over = { devices: [host({ app_push })], github_app_installations: [installation({ team_id: undefined, scope_user_id: USER, account_type })] };
        const got: any = await hostGitAnswer({ db: await database(over), auth: { getUserIdentity: async () => null } }, { api_token: "cast-one", device_id: HOST, repository: REPO }, ENTRIES);
        expect(got).toMatchObject({ personal: false, own_install: true });
        expect(got).not.toHaveProperty("app_push");
        // The installation's token asks about the stored login; the person's own sign-in is not used.
        github = yes();
        seen = [];
        expect((await login(await database(over))).answer.password).toBe(PUSH_TOKEN);
        expect(asked()).toEqual(["push", "access", "push"]);
        expect(seen[1].url).toBe(`https://api.github.com/repos/${REPO}/collaborators/stored-login/permission`);
        // And a no there is that path's own no.
        github.access = { json: { permission: "read", user: { id: 77 } } };
        expect((await login(await database(over))).answer.reason).toBe(`your GitHub account (stored-login) cannot push to ${REPO}, so the acme installation will not push for you`);
      }
    }
  });

  test("the query's answer has the extra field for the listed machine alone", async () => {
    const db = await database();
    const answer = (a: any, entries?: AppPushEntry[]) => hostGitAnswer({ db, auth: { getUserIdentity: async () => null } }, { api_token: "cast-one", device_id: HOST, repository: REPO, ...a }, entries);
    expect((await answer({}, ENTRIES)) as any).toMatchObject({ app_push: { on: true, github_id: "77", token: BASIC } });
    expect(Object.keys(await answer({}))).not.toContain("app_push");
  });
});

test("the fixed list holds two different entries, by hash", () => {
  expect(APP_PUSH_MACHINES).toHaveLength(2);
  for (const { repository, hash } of APP_PUSH_MACHINES) {
    expect(repository).toBe(repository.toLowerCase());
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  }
  expect(new Set(APP_PUSH_MACHINES.map((e) => `${e.repository} ${e.hash}`)).size).toBe(2);
});
