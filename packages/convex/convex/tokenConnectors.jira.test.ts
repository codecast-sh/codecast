// Connecting Jira: the site address is required, the email and API token are checked against the site
// through the guarded request, and the card learns only whether the address and the headers are set,
// never what they are (issue-sync.md S15).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { tokenFor } from "./tokenConnectors";
import { connectionDec } from "./credentials.testkit";
import { parseStoredEndpoint } from "./lib/issueEndpoint";
import { BASE, BASIC, EMAIL, GATEWAY_ID, GATEWAY_SECRET, HEADERS, SECRETS, TOKEN, fakeJira } from "./lib/issueProviders/jira.testkit";

const KEY = "test-connection-secrets-key";
const realFetch = globalThis.fetch;

beforeEach(() => {
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
});

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: EMAIL, active_team_id: team } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1, visibility: "full" } as any);
    return { team, user };
  });
  const me = t.withIdentity({ subject: `${ids.user}|sess` });
  const rows = () => t.run(async (ctx) => await ctx.db.query("app_installations").collect());
  return { t, me, ids, rows };
}

const jira = () => fakeJira((call) => (call.path === "/rest/api/3/myself" ? { body: { accountId: "acc1", displayName: "Ana Lee", emailAddress: EMAIL } } : undefined));
const args = (ids: { team: unknown }, over: Record<string, unknown> = {}) => ({
  provider: "jira",
  token: TOKEN,
  config: { email: EMAIL },
  team: String(ids.team),
  endpoint: { base_url: BASE, headers: HEADERS },
  ...over,
});

describe("connecting Jira", () => {
  test("a site address is required, and nothing is called or stored without one", async () => {
    const w = await world();
    const fake = jira();
    globalThis.fetch = fake.fetch;
    for (const endpoint of [undefined, { base_url: "" }, { headers: HEADERS }]) {
      const res = await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids, { endpoint }) as any);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/needs the address/);
    }
    expect(fake.calls).toEqual([]);
    expect(await w.rows()).toEqual([]);
  });

  test("an account email that is not an email is refused before any call", async () => {
    const w = await world();
    const fake = jira();
    globalThis.fetch = fake.fetch;
    for (const config of [{ email: "not an email" }, { email: "" }, {}]) {
      const res = await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids, { config }) as any);
      expect(res.ok).toBe(false);
    }
    expect(fake.calls).toEqual([]);
    expect(await w.rows()).toEqual([]);
  });

  test("the pair is checked against the site's own API with the headers, then stored encrypted", async () => {
    const w = await world();
    const fake = jira();
    globalThis.fetch = fake.fetch;
    const res = await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids) as any);
    expect(res.ok).toBe(true);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].path).toBe("/rest/api/3/myself");
    expect(fake.calls[0].headers.get("authorization")).toBe(BASIC);
    expect(fake.calls[0].headers.get("cf-access-client-id")).toBe(GATEWAY_ID);

    const [row] = await w.rows();
    expect(row).toMatchObject({ provider: "jira", config: { email: EMAIL }, endpoint_has: { base_url: true, headers: true } });
    const stored = JSON.stringify(row);
    for (const secret of SECRETS.filter((s) => s !== "acme.atlassian.net")) expect(stored).not.toContain(secret);
    expect(await connectionDec(row.access_token_enc, KEY)).toBe(TOKEN);
    expect(parseStoredEndpoint((await connectionDec(row.endpoint_enc!, KEY))!)).toEqual({ base_url: BASE, headers: HEADERS });
  });

  test("a rejected token is reported without the token or any header value, and nothing is stored", async () => {
    const w = await world();
    globalThis.fetch = fakeJira(() => ({ status: 401, text: `unauthorized ${TOKEN} ${GATEWAY_SECRET} at ${BASE}` })).fetch;
    const res = await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids) as any);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/refused/);
    for (const secret of SECRETS) expect(JSON.stringify(res)).not.toContain(secret);
    expect(await w.rows()).toEqual([]);
  });

  test("a site that does not answer like Jira is refused", async () => {
    const w = await world();
    globalThis.fetch = fakeJira(() => ({ text: "<html>login</html>", headers: { "content-type": "text/html" } })).fetch;
    const res = await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids) as any);
    expect(res.ok).toBe(false);
    expect(await w.rows()).toEqual([]);
  });

  test("an address inside our network, or over plain http, is refused at save, with no call to it", async () => {
    const w = await world();
    const fake = jira();
    globalThis.fetch = fake.fetch;
    for (const base_url of ["https://127.0.0.1", "https://10.0.0.5", "http://acme.atlassian.net", "https://[fd00::1]"]) {
      const res = await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids, { endpoint: { base_url, headers: HEADERS } }) as any);
      expect(res.ok, base_url).toBe(false);
      for (const secret of SECRETS) expect(JSON.stringify(res)).not.toContain(secret);
    }
    expect(fake.calls).toEqual([]);
    expect(await w.rows()).toEqual([]);
  });

  test("headers with no site address are refused", async () => {
    const w = await world();
    const fake = jira();
    globalThis.fetch = fake.fetch;
    const res = await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids, { endpoint: { headers: HEADERS } }) as any);
    expect(res.ok).toBe(false);
    expect(fake.calls).toEqual([]);
  });

  test("the card learns whether the address and headers are set, never what they are, nor the token", async () => {
    const w = await world();
    globalThis.fetch = jira().fetch;
    await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids) as any);
    const listed = await w.me.query(api.appConnections.listConnections, {} as any);
    const found = (listed as any).apps.find((a: any) => a.id === "jira" && a.status === "connected");
    expect(found.endpoint).toEqual({ base_url: true, headers: true });
    const text = JSON.stringify(listed);
    for (const secret of SECRETS.filter((s) => s !== "acme.atlassian.net")) expect(text).not.toContain(secret);
  });

  test("a reconnect replaces the address, the headers and the token together", async () => {
    const w = await world();
    globalThis.fetch = jira().fetch;
    await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids) as any);
    await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids, { endpoint: { base_url: BASE } }) as any);
    const rows = await w.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0].endpoint_has).toEqual({ base_url: true, headers: false });
  });

  test("the adapter reads the credential back with its email and endpoint, for the engine only", async () => {
    const w = await world();
    globalThis.fetch = jira().fetch;
    await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids) as any);
    const id = String((await w.rows())[0]._id);
    const cred = await w.t.action(internal.tokenConnectors.getTokenCredential, { connection_id: id });
    expect(cred).toMatchObject({ ok: true, provider: "jira", token: TOKEN, config: { email: EMAIL }, endpoint: { base_url: BASE, headers: HEADERS } });
  });

  test("a source with no Jira connection is pointed at Settings, not at a CLI command that cannot supply a site address", async () => {
    const res = await tokenFor({ runQuery: async () => null }, null, "jira");
    expect(res.ok).toBe(false);
    expect((res as any).error).toMatch(/Settings/);
    expect((res as any).error).not.toMatch(/cast integrations/);
  });
});
