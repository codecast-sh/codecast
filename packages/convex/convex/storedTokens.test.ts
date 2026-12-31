// Slack and GitHub tokens under the key service: sealed in every row and every
// function argument, opened where the request is made, and never stored any
// other way while the key service is away.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { codecastAuthConfig } from "./auth";
import { fakeKms, type FakeKms } from "./keyService.testkit";
import { getInstallationToken } from "./lib/githubAppToken";
import { githubConnectCallbackHandler } from "./lib/githubConnect";
import { signStateWith } from "./lib/hmac";
import { forgetDataKeys, openToken, sealToken } from "./lib/sealed";
import { githubUserPlace, slackBotPlace, slackUserPlace } from "./lib/sealedPlaces";
import { slackApi } from "./lib/slackApi";
import { signState } from "./lib/slackOAuth";
import { api } from "./secrets.testkit";
import { allModules } from "./testModules.testkit";
import { sealWhiskToken, whiskAccessFor } from "./whisk";

setDefaultTimeout(120_000);

const BOT = "xo" + "xb-bot-token";
const PERSON = "xo" + "xp-person-token";
const GITHUB = "gh" + "o_person_token";
const APP = "gh" + "s_installation_token";
const ENV = { SLACK_CLIENT_ID: "c", SLACK_CLIENT_SECRET: "s", AUTH_GITHUB_ID: "c", AUTH_GITHUB_SECRET: "gs", SITE_URL: "https://codecast.sh", WHISK_APP_SECRET_CODECAST: "ws", WHISK_CONVEX_URL: "https://whisk.example.test" };

let kms: FakeKms;
let sent: { url: string; authorization: string | null }[];
let answers: Record<string, () => Response>;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries([...Object.keys(ENV), "GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"].map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  sent = [];
  answers = {};
  kms = fakeKms(async (url, init) => {
    sent.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    const at = Object.keys(answers).find((part) => url.includes(part));
    if (!at) throw new Error(`unexpected request to ${url}`);
    return answers[at]();
  });
});
afterEach(() => {
  kms.restore();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
});
const away = () => { forgetDataKeys(); kms.fail = () => new Response(JSON.stringify({ __type: "AccessDeniedException" }), { status: 400 }); };
const everything = (t: any) => t.run(async (ctx: any) => JSON.stringify(await Promise.all(["users", "slack_installations", "slack_user_tokens", "github_installation_tokens", "_scheduled_functions"].map((n) => (n[0] === "_" ? ctx.db.system.query(n) : ctx.db.query(n)).collect()))));

describe("Slack", () => {
  async function install(before: () => void = () => {}) {
    const t = convexTest(schema, allModules);
    const { ana, team } = await t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "i" });
      const ana = await ctx.db.insert("users", { name: "Ana", email: "ana@example.test", active_team_id: team });
      await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "admin", joined_at: 1 });
      return { ana, team };
    });
    answers["oauth.v2.access"] = () => Response.json({ ok: true, access_token: BOT, bot_user_id: "B", team: { id: "T1", name: "W" }, authed_user: { id: "U1", access_token: PERSON, scope: "chat:write" } });
    const state = await signState({ user_id: ana, team_id: team, scope_type: "team", return_to: "/settings", ts: Date.now() });
    before();
    const out = await t.withIdentity({ subject: `${ana}|s` }).action(api.slack.completeSlackInstall, { code: "c", state });
    return { t, out, ana, team };
  }

  test("an install stores both tokens sealed, and a call opens the one it sends", async () => {
    const { t, out, ana, team } = await install();
    expect(out).toMatchObject({ ok: true });
    const [storedBot, storedPerson] = await t.run(async (ctx: any) => [(await ctx.db.query("slack_installations").first()).bot_token, (await ctx.db.query("slack_user_tokens").first()).token]);
    for (const token of [storedBot, storedPerson]) expect(token).toStartWith("k1.");
    const all = await everything(t);
    for (const token of [BOT, PERSON]) expect(all).not.toContain(token);
    const { bot_token: bot, user_token: person } = await t.withIdentity({ subject: `${ana}|s` }).query(internal.slackSync.teamSlackContext, { team_id: team }) as any;
    answers["auth.test"] = () => Response.json({ ok: true });
    expect(await slackApi(bot, "auth.test")).toMatchObject({ ok: true });
    expect(await slackApi(person, "auth.test")).toMatchObject({ ok: true });
    expect(await slackApi(BOT, "auth.test")).toMatchObject({ ok: true }); // a row from before
    expect(sent.slice(-3).map((s) => s.authorization)).toEqual([BOT, PERSON, BOT].map((x) => `Bearer ${x}`));
    away();
    const asked = sent.length;
    expect(await slackApi(bot, "auth.test")).toMatchObject({ ok: false });
    expect(sent).toHaveLength(asked);
  });

  test("copied bot and personal tokens never reach Slack", async () => {
    const { t, ana, team } = await install();
    const bot = await sealToken(null, BOT, slackBotPlace("T2"));
    const person = await sealToken(null, PERSON, slackUserPlace("T1", "U2"));
    await t.run(async (ctx: any) => {
      await ctx.db.patch((await ctx.db.query("slack_installations").first())._id, { bot_token: bot });
      await ctx.db.patch((await ctx.db.query("slack_user_tokens").first())._id, { token: person });
    });
    const auth: any = await t.withIdentity({ subject: `${ana}|s` }).query(internal.slackSync.teamSlackContext, { team_id: team });
    expect(auth.ok).toBe(true);
    const before = sent.length;
    for (const token of [auth.bot_token, auth.user_token, bot]) expect((await slackApi(token, "auth.test")).ok).toBe(false);
    expect(sent).toHaveLength(before);
  });

  test("with the key service away an install fails and stores no token", async () => {
    const { t, out } = await install(away);
    expect(out).toMatchObject({ ok: false, error: "store_failed" });
    const all = await everything(t);
    for (const token of [BOT, PERSON]) expect(all).not.toContain(token);
  });
});

describe("a person's GitHub token", () => {
  const callback = async (t: any, userId: string) => {
    answers["login/oauth/access_token"] = () => Response.json({ access_token: GITHUB, scope: "repo" });
    answers["api.github.com/user"] = () => Response.json({ id: 7, login: "ada" });
    answers["applications/"] = () => new Response(null, { status: 204 });
    const state = await signStateWith("gs", { user_id: userId, ts: Date.now(), return_to: "/settings/team" });
    const ctx: any = { runMutation: (r: any, a: any) => t.mutation(r, a), runQuery: (r: any, a: any) => t.query(r, a) };
    return (await githubConnectCallbackHandler(ctx, new Request(`https://x.test/cb?code=c&state=${encodeURIComponent(state)}`))).headers.get("location")!;
  };
  const ada = (t: any) => t.run((ctx: any) => ctx.db.insert("users", { name: "Ada", github_id: "7" }));
  const row = (t: any, id: string): Promise<any> => t.run((ctx: any) => ctx.db.get(id));

  test("connecting stores it sealed; a call sends it opened; a revoked one is forgotten by what is stored", async () => {
    const t = convexTest(schema, allModules);
    const id = await ada(t);
    expect(await callback(t, id)).toContain("github=connected");
    const stored = (await row(t, id)).github_access_token;
    expect(stored).toStartWith("k1.");
    expect(await openToken(stored, githubUserPlace("7"))).toBe(GITHUB);
    answers["api.github.com/repos"] = () => new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
    const selected = await t.withIdentity({ subject: `${id}|s` }).query(internal.users.githubTokenForCaller, {});
    const out = await t.action(internal.githubApi.postPRComment, { repository: "o/r", pr_number: 1, comment_body: "hi", github_access_token: selected!, user_id: id });
    expect(sent.at(-1)!.authorization).toBe(`Bearer ${GITHUB}`);
    expect(out).toEqual({ success: false, reason: "token_revoked" });
    expect((await row(t, id)).github_access_token).toBeUndefined();
  });

  test("a different account or provider cannot supply a GitHub comment token", async () => {
    const t = convexTest(schema, allModules);
    const id = await ada(t);
    for (const place of [githubUserPlace("8"), slackBotPlace("T1")]) {
      const stored = await sealToken(null, GITHUB, place);
      await t.run((ctx: any) => ctx.db.patch(id, { github_access_token: stored }));
      const selected = await t.withIdentity({ subject: `${id}|s` }).query(internal.users.githubTokenForCaller, {});
      await expect(t.action(internal.githubApi.postPRComment, { repository: "o/r", pr_number: 1, comment_body: "hi", github_access_token: selected!, user_id: id })).rejects.toThrow("no longer opens");
    }
    expect(sent).toHaveLength(0);
  });

  test("with the key service away connecting fails, stores nothing and ends the token at GitHub", async () => {
    const t = convexTest(schema, allModules);
    const id = await ada(t);
    away();
    expect(await callback(t, id)).toContain("github=failed");
    expect(await everything(t)).not.toContain(GITHUB);
    expect(sent.some((s) => s.url.includes("applications/"))).toBe(true);
  });

  test("a sign-in hands over a sealed token, and without the key service signs in without one", async () => {
    const provider = (codecastAuthConfig().providers as any[]).find((p) => (p.options?.id ?? p.id) === "github");
    const profile = () => (provider.options ?? provider).profile({ id: 7, login: "ada", avatar_url: "u" }, { access_token: GITHUB, scope: "read:user" });
    const signedIn = await profile();
    expect(await openToken(signedIn.github_access_token, githubUserPlace("7"))).toBe(GITHUB);
    expect(JSON.stringify(signedIn)).not.toContain(GITHUB);
    expect(signedIn).toMatchObject({ id: "7", github_username: "ada", github_scopes: ["read:user"] });
    away();
    const without = await profile();
    expect(without).toMatchObject({ id: "7", github_username: "ada" });
    expect(without.github_access_token).toBeUndefined();
    expect(without.github_scopes).toBeUndefined();
  });
});

describe("the GitHub App's token", () => {
  test("is cached sealed, read back from the cache, and with the key service away used once and not cached", async () => {
    process.env.GITHUB_APP_ID = "1";
    process.env.GITHUB_APP_PRIVATE_KEY = btoa(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    answers["access_tokens"] = () => Response.json({ token: APP, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    const t = convexTest(schema, allModules);
    const ctx: any = { runMutation: (r: any, a: any) => t.mutation(r, a), runQuery: (r: any, a: any) => t.query(r, a) };
    expect((await getInstallationToken(ctx, { installation_id: 5 })).token).toBe(APP);
    const cached = await t.run((ctx: any) => ctx.db.query("github_installation_tokens").unique());
    expect(cached.token).toStartWith("k1.");
    expect(await everything(t)).not.toContain(APP);
    expect((await getInstallationToken(ctx, { installation_id: 5 })).token).toBe(APP);
    expect(sent).toHaveLength(1);
    away();
    expect((await getInstallationToken(ctx, { installation_id: 6 })).token).toBe(APP);
    expect((await getInstallationToken(ctx, { installation_id: 5 })).token).toBe(APP);
    expect(await everything(t)).not.toContain(APP);
  });
});

test("with the key service away a person's mail stays connected and says why when it is used", async () => {
  const token_enc = await sealWhiskToken(null, "whisk-token", "ws", "u1");
  const access = () => whiskAccessFor({ runQuery: async () => ({ token_enc, scopes: ["mail.read"] }) }, "u1" as any, (async () => Response.json({})) as any);
  expect(await access()).toMatchObject({ state: "connected" });
  away();
  const without: any = await access();
  expect(without.state).toBe("connected");
  await expect(without.call("mail.search", {})).rejects.toThrow("key service did not answer");
});

// A stored Slack or GitHub token travels sealed, so whoever writes the header
// opens it. These headers carry something else: a file found with more of them
// than listed either sends a stored token still sealed, or is added here.
const OTHER_BEARERS: Record<string, number> = {
  // The GitHub App's token as getInstallationToken hands it out (opened), or the App's own JWT.
  "githubApp.ts": 2, "githubMissedDeliveries.ts": 1, "mainRed.ts": 1, "ciRuns.ts": 2, "ciPool.ts": 1, "ciBackfill.ts": 1,
  "githubIssuesApi.ts": 1, "lib/shipQueue.ts": 1, "lib/mainHistory.ts": 1, "deployDispatch.ts": 1, "lib/githubAppToken.ts": 2,
  // A token the provider has only just issued.
  "lib/githubInstallCallback.ts": 1, "lib/githubConnect.ts": 1, "googleOAuth.ts": 1, "oauthConnectors.ts": 1,
  // Opened by the connection's own reader (readTokenCredential, singleFlightRefresh, openModSecret).
  "modServer.ts": 1, "linearApi.ts": 1, "meetingCalendar.ts": 1, "lib/issueProviders/kaneoApi.ts": 1, "lib/tokenHttp.ts": 1,
  // The deployment's own keys.
  "pageClears.ts": 1, "mailKey.ts": 1, "callFace.ts": 1, "channels/linq.ts": 1, "lib/anthropic.ts": 1, "lib/pushRelay.ts": 2, "lib/speechWorker.ts": 1, "lib/openai.ts": 1, "lib/livekitServer.ts": 1,
};
test("whoever sends a stored token opens it", () => {
  const over: string[] = [];
  for (const file of readdirSync(import.meta.dir, { recursive: true }) as string[]) {
    if (!file.endsWith(".ts") || /\.(test|testkit|d)\.ts$/.test(file)) continue;
    const n = (readFileSync(join(import.meta.dir, file), "utf8").match(/Bearer \$\{(?!await openToken\()/g) ?? []).length;
    if (n > (OTHER_BEARERS[file] ?? 0)) over.push(`${file}: ${n}`);
  }
  expect(over).toEqual([]);
});
