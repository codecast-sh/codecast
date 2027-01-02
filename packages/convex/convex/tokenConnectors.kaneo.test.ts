// Connecting Kaneo: the base URL is required, the key is checked against the
// instance through the guarded request, and the card learns only whether the
// address and the headers are set, never what they are (issue-sync.md S13).
import { connectionDec } from "./credentials.testkit";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { tokenFor } from "./tokenConnectors";
import { parseStoredEndpoint } from "./lib/issueEndpoint";
import { BASE, GATEWAY_ID, GATEWAY_SECRET, HEADERS, SECRETS, TOKEN, fakeKaneo } from "./lib/issueProviders/kaneo.testkit";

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
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev", active_team_id: team } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1, visibility: "full" } as any);
    return { team, user };
  });
  const me = t.withIdentity({ subject: `${ids.user}|sess` });
  const rows = () => t.run(async (ctx) => await ctx.db.query("app_installations").collect());
  return { t, me, ids, rows };
}

const workspaces = () => fakeKaneo((call) => (call.path === "/api/workspace" ? { body: [{ id: "ws_1", name: "Acme Inc", slug: "acme" }] } : undefined));
const args = (ids: { team: unknown }, over: Record<string, unknown> = {}) => ({
  provider: "kaneo",
  token: TOKEN,
  team: String(ids.team),
  endpoint: { base_url: BASE, headers: HEADERS },
  ...over,
});

describe("connecting Kaneo", () => {
  test("a base URL is required, and nothing is called or stored without one", async () => {
    const w = await world();
    const fake = workspaces();
    globalThis.fetch = fake.fetch;
    for (const endpoint of [undefined, { base_url: "" }, { headers: HEADERS }]) {
      const res = await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids, { endpoint }) as any);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/needs the address/);
    }
    expect(fake.calls).toEqual([]);
    expect(await w.rows()).toEqual([]);
  });

  test("the key is checked against the instance's own API with the headers, then stored encrypted", async () => {
    const w = await world();
    const fake = workspaces();
    globalThis.fetch = fake.fetch;
    const res = await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids) as any);
    expect(res.ok).toBe(true);
    // One validation read, through the guard, carrying the credential and the gateway headers.
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].path).toBe("/api/workspace");
    expect(fake.calls[0].headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(fake.calls[0].headers.get("cf-access-client-id")).toBe(GATEWAY_ID);
    expect(fake.dohQueries).toContain("kaneo.example.com");

    const [row] = await w.rows();
    expect(row).toMatchObject({ provider: "kaneo", endpoint_has: { base_url: true, headers: true } });
    const stored = JSON.stringify(row);
    for (const secret of SECRETS) expect(stored).not.toContain(secret);
    expect(await connectionDec(row.access_token_enc, KEY)).toBe(TOKEN);
    expect(parseStoredEndpoint((await connectionDec(row.endpoint_enc!, KEY))!)).toEqual({ base_url: BASE, headers: HEADERS });
  });

  test("a rejected key is reported without the token or any header value, and nothing is stored", async () => {
    const w = await world();
    const fake = fakeKaneo(() => ({ status: 401, text: `unauthorized ${TOKEN} ${GATEWAY_SECRET} at ${BASE}` }));
    globalThis.fetch = fake.fetch;
    const res = await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids) as any);
    expect(res.ok).toBe(false);
    for (const secret of SECRETS) expect(JSON.stringify(res)).not.toContain(secret);
    expect(await w.rows()).toEqual([]);
  });

  test("a base URL that is not Kaneo's API is refused", async () => {
    const w = await world();
    globalThis.fetch = fakeKaneo(() => ({ text: "<html>login</html>", headers: { "content-type": "text/html" } })).fetch;
    const res = await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids) as any);
    expect(res.ok).toBe(false);
    expect(await w.rows()).toEqual([]);
  });

  test("an address inside our network is refused at save, with no call to it", async () => {
    const w = await world();
    const fake = workspaces();
    globalThis.fetch = fake.fetch;
    for (const base_url of ["https://127.0.0.1", "https://10.0.0.5", "http://kaneo.example.com", "https://[fd00::1]"]) {
      const res = await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids, { endpoint: { base_url, headers: HEADERS } }) as any);
      expect(res.ok, base_url).toBe(false);
      for (const secret of SECRETS) expect(JSON.stringify(res)).not.toContain(secret);
    }
    expect(fake.calls).toEqual([]);
    expect(await w.rows()).toEqual([]);
  });

  test("the card learns whether the address and headers are set, never what they are", async () => {
    const w = await world();
    globalThis.fetch = workspaces().fetch;
    await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids) as any);
    const listed = await w.me.query(api.appConnections.listConnections, {} as any);
    const kaneo = (listed as any).apps.find((a: any) => a.id === "kaneo" && a.status === "connected");
    expect(kaneo.endpoint).toEqual({ base_url: true, headers: true });
    const text = JSON.stringify(listed);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  });

  test("a connection without headers says so, and a reconnect replaces the address and the headers together", async () => {
    const w = await world();
    globalThis.fetch = workspaces().fetch;
    await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids, { endpoint: { base_url: BASE } }) as any);
    expect((await w.rows())[0].endpoint_has).toEqual({ base_url: true, headers: false });
    await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids) as any);
    const rows = await w.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0].endpoint_has).toEqual({ base_url: true, headers: true });
  });

  test("the adapter reads the credential back with its endpoint, for the engine only", async () => {
    const w = await world();
    globalThis.fetch = workspaces().fetch;
    await w.me.action(api.tokenConnectors.connectWithToken, args(w.ids) as any);
    const id = String((await w.rows())[0]._id);
    const cred = await w.t.action(internal.tokenConnectors.getTokenCredential, { connection_id: id });
    expect(cred).toMatchObject({ ok: true, provider: "kaneo", token: TOKEN, endpoint: { base_url: BASE, headers: HEADERS } });
  });

  test("a source with no Kaneo connection is pointed at Settings, not at a CLI command that cannot supply a base URL", async () => {
    const res = await tokenFor({ runQuery: async () => null }, null, "kaneo");
    expect(res.ok).toBe(false);
    expect((res as any).error).toMatch(/Settings/);
    expect((res as any).error).not.toMatch(/cast integrations/);
    const linear = await tokenFor({ runQuery: async () => null }, null, "linear" as any);
    expect((linear as any).error).toMatch(/cast integrations connect linear/);
  });
});
