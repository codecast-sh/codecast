// Replacing an app's secret without reconnecting: while <NAME>_PREVIOUS is set,
// a token stored under it is read, a login begun under it finishes and a
// webhook signed under it is taken. Writes and provider calls use the current one.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHmac } from "node:crypto";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { whiskDec, whiskEnc } from "./credentials.testkit";
import { decryptRefreshToken, encryptRefreshToken } from "./googleOAuth";
import { signStateWith } from "./lib/hmac";
import { GOOGLE_CALLBACK_PATH, CONNECTOR_CALLBACK_PATH } from "./lib/httpPaths";
import { previousSecret, readUnder } from "./lib/previousSecret";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { whiskAccessFor } from "./whisk";

setDefaultTimeout(120_000);
const api = anyApi as any;
const OLD = "invented-old-secret";
const NEW = "invented-new-secret";
const THIRD = "invented-third-secret";

const APPS = {
  google: "GOOGLE_OAUTH_CLIENT_SECRET",
  linear: "LINEAR_OAUTH_CLIENT_SECRET",
  notion: "NOTION_OAUTH_CLIENT_SECRET",
  whisk: "WHISK_APP_SECRET_CODECAST",
} as const;
type App = keyof typeof APPS;
const HOOKS = ["LINEAR_WEBHOOK_SECRET", "SLACK_SIGNING_SECRET", "GITHUB_APP_WEBHOOK_SECRET", "WHISK_APP_SECRET_CODECAST"] as const;

const SECRETS = [...new Set([...Object.values(APPS), ...HOOKS])];
const PLAIN: Record<string, string | undefined> = {
  GOOGLE_OAUTH_CLIENT_ID: "id", LINEAR_OAUTH_CLIENT_ID: "id", NOTION_OAUTH_CLIENT_ID: "id",
  WHISK_CONVEX_URL: "https://fox.convex.cloud", SITE_URL: "https://codecast.sh", VAULT_KEY_SOURCE: undefined,
};
const set = (name: string, value?: string) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
const saved = Object.fromEntries([...Object.keys(PLAIN), ...SECRETS, ...SECRETS.map((n) => `${n}_PREVIOUS`)].map((n) => [n, process.env[n]]));
const realFetch = globalThis.fetch;
let sent: string[] = [];

beforeEach(() => {
  for (const [name, value] of Object.entries(PLAIN)) set(name, value);
  for (const name of SECRETS) { set(name, NEW); set(`${name}_PREVIOUS`); }
  sent = [];
  // Every provider at once: each token endpoint mints a pair, everything else answers a profile.
  globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
    const url = String(input?.url ?? input);
    const basic = new Headers(init.headers).get("authorization")?.match(/^Basic (.+)$/)?.[1];
    if (/token$/.test(new URL(url).pathname)) {
      sent.push(`${init.body} ${basic ? atob(basic) : ""}`);
      return Response.json({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600, token: "fresh-access", user_id: "w1", email: "a@example.test", scopes: ["mail.read"], connection_id: "c1", scope: "https://www.googleapis.com/auth/gmail.readonly" });
    }
    return Response.json({ emailAddress: "a@example.test", status: "success", value: {} });
  }) as any;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [name, value] of Object.entries(saved)) set(name, value);
});

async function setup() {
  const t = convexTest(schema, allModules);
  const me = await t.run((ctx) => ctx.db.insert("users", {}));
  return { t, me };
}
const enc = (app: App, token: string, secret: string) => (app === "whisk" ? whiskEnc(token, secret) : encryptRefreshToken(token, secret));
const dec = (app: App, stored: string, secret: string) => (app === "whisk" ? whiskDec(stored, secret) : decryptRefreshToken(stored, secret));
const table = (app: App) => (app === "google" ? "google_installations" : "app_installations");
const rowOf = async (t: any, app: App) => (await t.run((ctx: any) => ctx.db.query(table(app)).collect()))[0];

/** The person's stored sign-in, its token as its own reader opens it. */
async function connected(app: App, secret: string) {
  const { t, me } = await setup();
  const row = {
    scope_user_id: me, granted_scopes: [], created_at: 1, updated_at: 1,
    access_token_enc: await enc(app, "stored-access", secret),
    ...(app === "whisk" ? {} : { access_expires_at: Date.now() + 3_600_000, refresh_token_enc: await enc(app, "stored-refresh", secret) }),
    ...(app === "google" ? { email: "a@example.test" } : { provider: app, connected_by: me }),
  };
  const id = await t.run((ctx: any) => ctx.db.insert(table(app), row));
  const read = async (force = false): Promise<string | null> => {
    if (app === "google") return (await t.withIdentity({ subject: me }).action(api.googleOAuth.getFreshAccessToken, { installation_id: id, force })).access_token ?? null;
    if (app !== "whisk") return (await t.action(api.oauthConnectors.getFreshAccessToken, { provider: app, user_id: me, force })).token ?? null;
    return t.run(async (ctx: any) => (await whiskAccessFor({ runQuery: ctx.runQuery }, me as any)).state === "connected" ? "stored-access" : null);
  };
  return { t, me, read };
}

describe.each(Object.keys(APPS) as App[])("a stored %s sign-in", (app) => {
  const name = APPS[app];

  test("is read under the previous secret while it is set, and refused without it or under a third", async () => {
    const old = await connected(app, OLD);
    set(`${name}_PREVIOUS`, OLD);
    expect(await old.read()).toBe("stored-access");
    set(`${name}_PREVIOUS`, THIRD);
    expect(await old.read()).toBeNull();
    const without = await connected(app, OLD);
    set(`${name}_PREVIOUS`);
    expect(await without.read()).toBeNull();
    expect(await (await connected(app, NEW)).read()).toBe("stored-access");
  });

  test("a login begun under the previous secret finishes; the provider gets the current one and the token is stored under it", async () => {
    const { t, me } = await setup();
    const finish = async (secret: string) => {
      const state = await signStateWith(secret, { user_id: me, ts: Date.now(), provider: app, scope: "personal", return_to: app === "google" ? "/settings/integrations" : "/welcome" });
      if (app === "whisk") return (await t.withIdentity({ subject: me }).action(api.whisk.finishConnect, { state, code: "c" })).ok;
      return (await t.fetch(`${app === "google" ? GOOGLE_CALLBACK_PATH : CONNECTOR_CALLBACK_PATH}?${new URLSearchParams({ state, code: "c" })}`)).status !== 400;
    };
    expect(await finish(OLD)).toBe(false);
    set(`${name}_PREVIOUS`, OLD);
    expect(await finish(THIRD)).toBe(false);
    expect(sent).toEqual([]);
    expect(await finish(OLD)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(NEW);
    expect(sent[0]).not.toContain(OLD);
    const row = await rowOf(t, app);
    const stored = app === "google" ? row.refresh_token_enc : row.access_token_enc;
    expect(await dec(app, stored, NEW)).toStartWith("fresh-");
    expect(await dec(app, stored, OLD)).toBeNull();
  });

  if (app !== "whisk") {
    test("a refresh spends the token stored under the previous secret, calls with the current one and writes under it", async () => {
      const { t, read } = await connected(app, OLD);
      set(`${name}_PREVIOUS`, OLD);
      expect(await read(true)).toBe("fresh-access");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("stored-refresh");
      expect(sent[0]).toContain(NEW);
      expect(sent[0]).not.toContain(OLD);
      const row = await rowOf(t, app);
      expect(await dec(app, row.access_token_enc, NEW)).toBe("fresh-access");
      expect(await dec(app, row.refresh_token_enc, NEW)).toBe("fresh-refresh");
    });
  }
});

describe.each([...HOOKS])("a webhook signed under %s", (name) => {
  const hmac = (secret: string, text: string) => createHmac("sha256", secret).update(text).digest("hex");
  async function deliver(t: any, secret: string): Promise<number> {
    const seconds = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ type: "none", webhookTimestamp: Date.now() });
    const [path, headers]: [string, Record<string, string>] =
      name === "LINEAR_WEBHOOK_SECRET" ? ["/api/webhooks/linear", { "Linear-Signature": hmac(secret, body) }]
      : name === "SLACK_SIGNING_SECRET" ? ["/api/webhooks/slack", { "X-Slack-Request-Timestamp": seconds, "X-Slack-Signature": `v0=${hmac(secret, `v0:${seconds}:${body}`)}` }]
      : name === "GITHUB_APP_WEBHOOK_SECRET" ? ["/api/webhooks/github-app", { "X-GitHub-Delivery": "d1", "X-GitHub-Event": "ping", "X-Hub-Signature-256": `sha256=${hmac(secret, body)}` }]
      : ["/whisk/events", { "X-Whisk-Timestamp": seconds, "X-Whisk-Signature": `sha256=${hmac(secret, `${seconds}.${body}`)}` }];
    return (await t.fetch(path, { method: "POST", headers, body })).status;
  }
  // Past the signature, Whisk's route refuses this body as no envelope.
  const taken = name === "WHISK_APP_SECRET_CODECAST" ? 400 : 200;

  test("is taken under either secret, refused under a third, and refused outright without a current one", async () => {
    const { t } = await setup();
    expect(await deliver(t, NEW)).toBe(taken);
    expect(await deliver(t, OLD)).toBe(401);
    set(`${name}_PREVIOUS`, OLD);
    expect(await deliver(t, NEW)).toBe(taken);
    expect(await deliver(t, OLD)).toBe(taken);
    expect(await deliver(t, THIRD)).toBe(401);
    for (const missing of [undefined, ""]) {
      set(name, missing);
      expect(await deliver(t, OLD)).toBeGreaterThanOrEqual(500);
      expect(await deliver(t, NEW)).toBeGreaterThanOrEqual(500);
    }
  });
});

test("a previous secret counts only beside a different current one", async () => {
  const name = APPS.google;
  const read = async (s: string) => s;
  set(`${name}_PREVIOUS`, NEW);
  expect(previousSecret(name)).toBeNull();
  set(`${name}_PREVIOUS`, "");
  expect(previousSecret(name)).toBeNull();
  set(`${name}_PREVIOUS`, OLD);
  expect(previousSecret(name)).toBe(OLD);
  set(name);
  expect(previousSecret(name)).toBeNull();
  expect(await readUnder(name, read)).toBeNull();
});
