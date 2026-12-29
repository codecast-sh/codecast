import { connectionDec, connectionEnc } from "./credentials.testkit";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { knowPublicHosts } from "./lib/publicDns.testkit";
import { makeFakeDb } from "./testDb";
import {
  connectTarget,
  connectWithToken,
  endpointSupported,
  getTokenCredential,
  prepareEndpoint,
  storeTokenConnection,
  tokenConnectionRow,
} from "./tokenConnectors";
import { ISSUE_ADAPTERS } from "./lib/issueProviders";
import { parseStoredEndpoint } from "./lib/issueEndpoint";
import { listConnections } from "./appConnections";

beforeEach(() => knowPublicHosts("sentry.io"));

// A connection's own endpoint (issue-sync.md S11): an optional base URL and
// extra headers, saved with the credential, encrypted, checked when saved,
// and never read back by a client.

const OWNER = "u_owner";
const TEAM = "team_1";
const KEY = "test-connection-secrets-key";
const underKey = (plain: string) => connectionEnc(plain, KEY);
const BASE = "https://tracker.example.com/api";
const HEADER_SECRET = "abc123-proxy-key";
const PUBLIC = ["93.184.216.34"];
const resolve = async (host: string) => (host === "tracker.example.com" ? PUBLIC : host === "evil.example.com" ? ["10.0.0.9"] : []);

const tables = () => ({
  users: [{ _id: OWNER }],
  teams: [{ _id: TEAM, name: "Acme" }],
  team_memberships: [{ _id: "tm_owner", user_id: OWNER, team_id: TEAM }],
  app_installations: [] as any[],
});
const dbCtx = (t: Record<string, any[]>) => ({ db: makeFakeDb(t) }) as any;

// These tests mean the default: the operator's allowlist unset.
beforeEach(() => { delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS; });

describe("endpointSupported", () => {
  test("only Kaneo takes a custom endpoint: Linear and GitHub are fixed, and the other token providers have no adapter", () => {
    expect(endpointSupported("kaneo")).toBe(true);
    for (const provider of ["linear", "github", "sentry", "posthog", "app", "toString"]) {
      expect(endpointSupported(provider), provider).toBe(false);
    }
  });
});

describe("prepareEndpoint", () => {
  test("nothing typed stores nothing", async () => {
    expect(await prepareEndpoint(undefined, underKey, { resolve })).toEqual({ ok: true });
    expect(await prepareEndpoint({ base_url: " ", headers: {} }, underKey, { resolve })).toEqual({ ok: true });
  });

  test("a public base url and headers come back as ciphertext that holds neither in the clear", async () => {
    const res = await prepareEndpoint({ base_url: `${BASE}/`, headers: { "CF-Access-Client-Secret": HEADER_SECRET } }, underKey, { resolve });
    expect(res.ok).toBe(true);
    if (!res.ok || !res.enc) throw new Error("no ciphertext");
    expect(res.enc).not.toContain("tracker.example.com");
    expect(res.enc).not.toContain(HEADER_SECRET);
    expect(parseStoredEndpoint((await connectionDec(res.enc, KEY))!)).toEqual({ base_url: BASE, headers: { "CF-Access-Client-Secret": HEADER_SECRET } });
    expect(await connectionDec(res.enc, "another-key")).toBeNull();
  });

  test("a base url inside our network is refused when it is saved, whether typed or resolved", async () => {
    for (const base_url of ["https://127.0.0.1", "https://169.254.169.254/x", "https://[::ffff:10.0.0.1]", "https://postgres:5432", "https://evil.example.com", "https://gone.example.com", "http://tracker.example.com"]) {
      const res = await prepareEndpoint({ base_url }, underKey, { resolve });
      expect(res.ok, base_url).toBe(false);
    }
  });

  test("the operator's allowlist applies at save: a listed private range is accepted, anything else still refused", async () => {
    const realWarn = console.warn;
    console.warn = () => {};
    process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS = "10.50.0.0/16,kaneo.save-test.lan";
    try {
      expect((await prepareEndpoint({ base_url: "https://10.50.3.4/api" }, underKey, { resolve })).ok).toBe(true);
      expect((await prepareEndpoint({ base_url: "https://kaneo.save-test.lan" }, underKey, { resolve })).ok).toBe(true);
      expect((await prepareEndpoint({ base_url: "https://evil.example.com" }, underKey, { resolve })).ok).toBe(false);
      expect((await prepareEndpoint({ base_url: "https://10.51.0.1" }, underKey, { resolve })).ok).toBe(false);
      expect((await prepareEndpoint({ base_url: "http://10.50.3.4" }, underKey, { resolve })).ok).toBe(false);
    } finally {
      console.warn = realWarn;
      delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
    }
  });

  test("a bad header is refused and its value is not echoed", async () => {
    const res = await prepareEndpoint({ headers: { Authorization: HEADER_SECRET } }, underKey, { resolve });
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).not.toContain(HEADER_SECRET);
  });
});

describe("storing and reading a connection's endpoint", () => {
  const base = { provider: "sentry", user_id: OWNER, team_id: TEAM, access_token_enc: "enc-1", config: { org: "acme", host: "https://sentry.io" }, account_label: "Acme", account_id: "42" };

  test("endpoint_enc is stored with the row and a reconnect without one clears it", async () => {
    const t = tables();
    await (storeTokenConnection as any)._handler(dbCtx(t), { ...base, endpoint_enc: "cipher-1" });
    expect(t.app_installations[0].endpoint_enc).toBe("cipher-1");
    await (storeTokenConnection as any)._handler(dbCtx(t), { ...base, access_token_enc: "enc-2" });
    expect(t.app_installations).toHaveLength(1);
    expect(t.app_installations[0].endpoint_enc).toBeUndefined();
  });

  test("the credential reader returns the decrypted endpoint beside the token, and omits it when there is none", async () => {
    process.env.CONNECTION_SECRETS_KEY = KEY;
    try {
      const prepared = await prepareEndpoint({ base_url: BASE, headers: { "X-Org": "7" } }, underKey, { resolve });
      if (!prepared.ok || !prepared.enc) throw new Error("not prepared");
      const rows = [
        { _id: "ai_with", provider: "sentry", team_id: TEAM, connected_by: OWNER, access_token_enc: await connectionEnc("tok_A", KEY), endpoint_enc: prepared.enc, config: { org: "a" }, granted_scopes: [], created_at: 1, updated_at: 1 },
        { _id: "ai_without", provider: "sentry", team_id: TEAM, connected_by: OWNER, access_token_enc: await connectionEnc("tok_B", KEY), config: { org: "a" }, granted_scopes: [], created_at: 1, updated_at: 1 },
        { _id: "ai_headers_only", provider: "sentry", team_id: TEAM, connected_by: OWNER, access_token_enc: await connectionEnc("tok_D", KEY), endpoint_enc: await connectionEnc(JSON.stringify({ headers: { "X-Org": "7" } }), KEY), config: { org: "a" }, granted_scopes: [], created_at: 1, updated_at: 1 },
        { _id: "ai_broken", provider: "sentry", team_id: TEAM, connected_by: OWNER, access_token_enc: await connectionEnc("tok_C", KEY), endpoint_enc: "not-a-ciphertext", config: { org: "a" }, granted_scopes: [], created_at: 1, updated_at: 1 },
      ];
      const inner = dbCtx({ app_installations: rows });
      const c = { runQuery: async (_ref: any, args: any) => (tokenConnectionRow as any)._handler(inner, args) } as any;
      expect(await (getTokenCredential as any)._handler(c, { connection_id: "ai_with" })).toEqual({ ok: true, provider: "sentry", token: "tok_A", config: { org: "a" }, endpoint: { base_url: BASE, headers: { "X-Org": "7" } } });
      expect(await (getTokenCredential as any)._handler(c, { connection_id: "ai_without" })).toEqual({ ok: true, provider: "sentry", token: "tok_B", config: { org: "a" } });
      // An endpoint that cannot be read is an error, never a silent fall back to the default host.
      const broken = await (getTokenCredential as any)._handler(c, { connection_id: "ai_broken" });
      expect(broken.ok).toBe(false);
      expect(broken.error).toMatch(/reconnect Sentry/);
      expect(broken.error).toMatch(/rotated/);
      // A blob that decrypts but is not a valid endpoint is said to be invalid, not blamed on the key.
      const invalid = await (getTokenCredential as any)._handler(c, { connection_id: "ai_headers_only" });
      expect(invalid.ok).toBe(false);
      expect(invalid.error).toMatch(/stored endpoint is invalid/);
      expect(invalid.error).not.toMatch(/rotated/);
      expect(invalid.error).toMatch(/reconnect Sentry/);
    } finally {
      delete process.env.CONNECTION_SECRETS_KEY;
    }
  });

  test("no client-facing query returns the endpoint or its ciphertext", async () => {
    const t = tables();
    (t as any).app_installations.push({ _id: "ai_1", provider: "sentry", scope_user_id: OWNER, connected_by: OWNER, access_token_enc: "enc-token", endpoint_enc: "enc-endpoint-blob", config: { org: "acme" }, account_label: "Acme", granted_scopes: [], created_at: 1, updated_at: 1 });
    const ctx = { db: makeFakeDb(t), auth: { getUserIdentity: async () => ({ subject: `${OWNER}|sess` }) } } as any;
    const listed = await (listConnections as any)._handler(ctx, {});
    const text = JSON.stringify(listed);
    expect(text).toContain("Acme");
    expect(text).not.toContain("enc-endpoint-blob");
    expect(text).not.toContain("enc-token");
  });
});

describe("connectWithToken with an endpoint", () => {
  const realFetch = globalThis.fetch;
  let fetched: string[] = [];
  beforeEach(() => {
    fetched = [];
    process.env.CONNECTION_SECRETS_KEY = KEY;
    globalThis.fetch = (async (url: string) => {
      fetched.push(String(url));
      if (String(url).includes("dns-query") || String(url).includes("dns.google")) {
        const name = new URL(String(url)).searchParams.get("name") ?? "";
        const type = new URL(String(url)).searchParams.get("type");
        const answers = (await resolve(name)) ?? [];
        return new Response(JSON.stringify({ Status: 0, Answer: type === "A" ? answers.map((data) => ({ type: 1, data, TTL: 60 })) : [] }));
      }
      return new Response(JSON.stringify({ id: "42", slug: "acme", name: "Acme Inc" }), { headers: { "content-type": "application/json" } });
    }) as any;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.CONNECTION_SECRETS_KEY;
    delete (ISSUE_ADAPTERS as any).sentry;
  });

  const actionCtx = (t: Record<string, any[]>) => {
    const inner = { db: makeFakeDb(t), auth: { getUserIdentity: async () => ({ subject: `${OWNER}|sess` }) } } as any;
    return {
      runQuery: async (_ref: any, args: any) => (connectTarget as any)._handler(inner, args),
      runMutation: async (_ref: any, args: any) => (storeTokenConnection as any)._handler(inner, args),
    } as any;
  };
  const args = { provider: "sentry", token: "sntrys_SECRET", config: { org: "acme" }, team: TEAM, endpoint: { base_url: BASE, headers: { "X-Org": "7" } } };

  test("a provider that takes no custom endpoint refuses one before anything is called or stored", async () => {
    const t = tables();
    const res = await (connectWithToken as any)._handler(actionCtx(t), args);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("takes no custom base URL or headers");
    expect(fetched).toEqual([]);
    expect(t.app_installations).toEqual([]);
  });

  test("an empty endpoint is no endpoint, so any provider connects as before", async () => {
    const t = tables();
    const res = await (connectWithToken as any)._handler(actionCtx(t), { ...args, endpoint: { base_url: "", headers: {} } });
    expect(res.ok).toBe(true);
    expect(t.app_installations[0].endpoint_enc).toBeUndefined();
  });

  test("where the adapter allows it, the endpoint is checked, encrypted and stored with the token, and the answer carries neither", async () => {
    (ISSUE_ADAPTERS as any).sentry = { id: "sentry", customEndpoint: true };
    const t = tables();
    const res = await (connectWithToken as any)._handler(actionCtx(t), args);
    expect(res.ok).toBe(true);
    expect(JSON.stringify(res)).not.toContain("tracker.example.com");
    const row = t.app_installations[0];
    expect(row.endpoint_enc).toBeDefined();
    expect(row.endpoint_enc).not.toContain("tracker.example.com");
    expect(parseStoredEndpoint((await connectionDec(row.endpoint_enc, KEY))!)).toEqual({ base_url: BASE, headers: { "X-Org": "7" } });
    // The save-time check resolved the host.
    expect(fetched.some((u) => u.includes("name=tracker.example.com"))).toBe(true);
  });

  test("an address inside our network is refused at save: nothing is validated against the token or stored", async () => {
    (ISSUE_ADAPTERS as any).sentry = { id: "sentry", customEndpoint: true };
    const t = tables();
    for (const base_url of ["https://evil.example.com", "https://127.0.0.1", "https://[fd00::1]/x"]) {
      const res = await (connectWithToken as any)._handler(actionCtx(t), { ...args, endpoint: { base_url } });
      expect(res.ok, base_url).toBe(false);
    }
    expect(t.app_installations).toEqual([]);
    expect(fetched.some((u) => u.includes("sentry.io"))).toBe(false);
  });
});
