// Shared MCP servers, the key: it lives in an Ask first Vault entry, only the
// backend reads it to call the server, and it is in no return value, row, log
// line or error message anywhere.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import schema from "./schema";
import { decryptSecret } from "./lib/secretCrypto";
import { ADMIN_TOKEN, KEY, MEMBER_TOKEN, OTHER_KEY, URL_, api, installFakeInternet, seed, useMcpTestEnv } from "./mcpServers.testkit";

setDefaultTimeout(60_000);
useMcpTestEnv();

const logged: string[] = [];
const real = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
beforeEach(() => {
  logged.length = 0;
  for (const level of Object.keys(real) as Array<keyof typeof real>) console[level] = (...args: unknown[]) => { logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")); };
});
afterEach(() => Object.assign(console, real));

/** Every row of every table, as text: where a plaintext key would show if anything wrote it. */
const everything = (t: any) =>
  t.run(async (ctx: any) => JSON.stringify(await Promise.all(Object.keys(schema.tables).map(async (name) => [name, await ctx.db.query(name).collect()]))));

const start = async () => {
  const world = await seed();
  const net = installFakeInternet();
  await world.t.action(api.mcpServers.add, { api_token: ADMIN_TOKEN, name: "azure", url: URL_, team_id: world.acme });
  return { ...world, net };
};
const setKey = (t: any, args: Record<string, unknown> = {}) => t.action(api.mcpServers.setKey, { api_token: ADMIN_TOKEN, name: "azure", key: KEY, ...args });

test("setting the key creates a Vault entry the registry owns, and the key is in none of what comes back", async () => {
  const { t, as, ana, acme } = await start();
  const res = await setKey(t);
  // Plain checks: bun's toMatchObject writes its matchers into the object it reads.
  expect(res.name).toBe("azure");
  expect(res.replaced).toBe(false);
  expect(res.key_secret_short_id).toBeUndefined();

  const [entry] = await t.run((ctx: any) => ctx.db.query("secrets").collect());
  expect(entry).toMatchObject({ name: expect.stringMatching(/^mcp-\d+-key$/), kind: "key", status: "ready", ask_first: true, managed_by: "mcp_server", workspace: `team:${acme}` });
  expect(entry.fingerprint).toBeUndefined();
  expect(await decryptSecret((await t.run((ctx: any) => ctx.db.get(entry.value_id))).value_enc, `team:${acme}`)).toEqual({ value: KEY });

  const outputs = [
    res,
    await t.query(api.mcpServers.list, { api_token: ADMIN_TOKEN }),
    await t.query(api.mcpServers.tools, { api_token: MEMBER_TOKEN, name: "azure" }),
    await as(ana).query(api.secrets.list, {}),
    await as(ana).query(api.secrets.show, { ref: entry.short_id }).catch((e: any) => String(e)),
    await as(ana).query(api.secrets.events, { ref: entry.short_id }).catch((e: any) => String(e)),
    await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" }),
    await as(ana).mutation(api.mcpServers.remove, { name: "azure" }),
  ];
  for (const out of outputs) expect(JSON.stringify(out).includes(KEY)).toBe(false);
  // The Vault keeps no trail for it and answers no read of it.
  expect(await t.run((ctx: any) => ctx.db.query("secret_events").collect())).toEqual([]);
  expect((await everything(t)).includes(KEY)).toBe(false);
  expect(logged.join("\n").includes(KEY)).toBe(false);
});

test("the key reaches the server in one header and nowhere else, and a replacement is used from then on", async () => {
  const { t, net, as, ana } = await start();
  await setKey(t);
  await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(net.seen.length).toBeGreaterThan(0);
  for (const s of net.seen) {
    expect(s.url).toBe(URL_);
    expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify(s.body ?? {})).not.toContain(KEY);
  }

  net.seen.length = 0;
  // Replacing a held key is a person's: signed in to the app, not an agent's token.
  const replaced = await as(ana).action(api.mcpServers.setKey, { name: "azure", key: OTHER_KEY });
  expect(replaced).toMatchObject({ replaced: true });
  await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(net.seen.every((s) => s.headers.authorization === `Bearer ${OTHER_KEY}`)).toBe(true);
  // One entry and one value: the old key is gone, not kept as a version, and neither key is in plaintext anywhere.
  expect(await t.run((ctx: any) => ctx.db.query("secrets").collect())).toHaveLength(1);
  expect(await t.run((ctx: any) => ctx.db.query("secret_values").collect())).toHaveLength(1);
  expect(await t.run((ctx: any) => ctx.db.query("secret_versions").collect())).toHaveLength(0);
  const dump = await everything(t);
  expect(dump.includes(KEY) || dump.includes(OTHER_KEY)).toBe(false);
});

test("a different header and a bare key are honored", async () => {
  const { t, net } = await start();
  await setKey(t, { auth_header: "X-Api-Key", auth_scheme: "" });
  await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(net.seen.every((s) => s.headers["x-api-key"] === KEY && s.headers.authorization === undefined)).toBe(true);
  expect((await t.query(api.mcpServers.list, { api_token: ADMIN_TOKEN }))[0]).toMatchObject({ auth_header: "X-Api-Key", auth_scheme: "" });
});

test("a key that could split a header is refused before it is stored", async () => {
  const { t } = await start();
  for (const key of ["abc\r\nX-Evil: 1", "has space", "", "café"]) expect(await setKey(t, { key })).toMatchObject({ error: expect.any(String) });
  expect(await setKey(t, { auth_header: "Host" })).toMatchObject({ error: expect.stringMatching(/cannot travel/) });
  expect(await t.run((ctx: any) => ctx.db.query("secrets").collect())).toEqual([]);
});

test("a server that echoes the key and its address in an error leaves neither in the answer, the row or the logs", async () => {
  const { t, net } = await start();
  await setKey(t);
  net.echo = `${KEY} sent to ${URL_} as Bearer ${KEY}`;
  const res = await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(res.error).toMatch(/initialize failed/);
  const [row] = await t.query(api.mcpServers.list, { api_token: MEMBER_TOKEN });
  expect(row.last_error).toBe(res.error);
  for (const text of [JSON.stringify(res), JSON.stringify(row), logged.join("\n")]) {
    expect(text.includes(KEY)).toBe(false);
    expect(text.includes("mcp.example.com/azure")).toBe(false);
  }
  // The address is the server's own row (an admin's to read); the key is in no row at all.
  expect((await everything(t)).includes(KEY)).toBe(false);
});

test("a key that no longer decrypts is a sentence for the admin, and nothing is sent", async () => {
  const { t, net } = await start();
  await setKey(t);
  await t.run(async (ctx: any) => {
    const [value] = await ctx.db.query("secret_values").collect();
    await ctx.db.patch(value._id, { value_enc: "v1.garbage" });
  });
  const res = await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(res.error).toMatch(/no longer decrypts/);
  expect(net.seen).toHaveLength(0);
});

test("a server with no key is called without one", async () => {
  const { t, net } = await start();
  expect(await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" })).toMatchObject({ total: 2 });
  expect(net.seen.every((s) => s.headers.authorization === undefined)).toBe(true);
});

test("removing and adding a server again never reuses the old key's Vault entry", async () => {
  const { t, acme, as, ana } = await start();
  await setKey(t);
  await as(ana).mutation(api.mcpServers.remove, { name: "azure" });
  await t.action(api.mcpServers.add, { api_token: ADMIN_TOKEN, name: "azure", url: URL_, team_id: acme });
  expect((await t.query(api.mcpServers.list, { api_token: ADMIN_TOKEN }))[0].has_key).toBe(false);
  expect(await setKey(t, { key: OTHER_KEY })).toMatchObject({ replaced: false });
  // The first entry went with its server: only the new one is left.
  expect(await t.run((ctx: any) => ctx.db.query("secrets").collect())).toHaveLength(1);
});

test("a key too short to be kept out of a server's words is refused with the reason, and the first that is long enough is taken", async () => {
  const w = await start();
  for (const key of ["a", "ab", "test", "1234567"]) expect(await setKey(w.t, { key })).toMatchObject({ error: expect.stringMatching(/at least 8 characters/) });
  expect(await setKey(w.t, { key: "12345678" })).toMatchObject({ name: "azure" });
});
