// Shared MCP servers and the Vault: a server's key sits in a Vault entry the
// registry owns. No member and no admin reaches it through the Vault (reveal,
// read, replace, delete, turn Ask first off, approve): only the admin-only
// `mcpServers` key set changes it, and `rm` deletes it.
import { expect, setDefaultTimeout, test } from "bun:test";
import { ADMIN_TOKEN, KEY, MEMBER_TOKEN, OTHER_KEY, URL_, api, installFakeInternet, seed, useMcpTestEnv } from "./mcpServers.testkit";
import { read } from "./secrets.testkit";

setDefaultTimeout(60_000);
useMcpTestEnv();

const start = async () => {
  const world = await seed();
  installFakeInternet();
  await world.t.action(api.mcpServers.add, { api_token: ADMIN_TOKEN, name: "azure", url: URL_, team_id: world.acme });
  const res = await world.t.action(api.mcpServers.setKey, { api_token: ADMIN_TOKEN, name: "azure", key: KEY, team_id: world.acme });
  const secretShortId = await world.t.run(async (ctx: any) => (await ctx.db.query("secrets").collect())[0].short_id);
  return { ...world, res, ref: secretShortId as string };
};

/** What a call answered, whether it threw or returned: text, never a value that could hold the key. */
const outcome = async (call: () => Promise<unknown>): Promise<string> => {
  try {
    return JSON.stringify(await call());
  } catch (e) {
    return String(e);
  }
};

const TOUCHED = ["reveal", "show", "events", "versions", "updateMeta", "setAskFirst", "setTouchId", "rotate", "restore", "remove"] as const;

test("a member cannot reach the key through the Vault, and nothing it answers holds the key", async () => {
  const { t, as, ben, ref } = await start();
  const me = as(ben);
  const answers = [
    await outcome(() => me.action(api.secrets.reveal, { ref })),
    await outcome(() => me.query(api.secrets.show, { ref })),
    await outcome(() => me.query(api.secrets.events, { ref })),
    await outcome(() => me.query(api.secrets.versions, { ref })),
    await outcome(() => me.mutation(api.secrets.updateMeta, { ref, note: "mine now" })),
    await outcome(() => me.mutation(api.secrets.setAskFirst, { ref, ask_first: false })),
    await outcome(() => me.mutation(api.secrets.setTouchId, { ref, touch_id: true })),
    await outcome(() => me.action(api.secrets.rotate, { ref, payload: { value: OTHER_KEY } })),
    await outcome(() => me.action(api.secrets.restore, { ref })),
    await outcome(() => me.mutation(api.secrets.remove, { ref })),
  ];
  expect(answers).toHaveLength(TOUCHED.length);
  for (const answer of answers) {
    expect(answer.includes(KEY)).toBe(false);
    expect(answer).toContain("No secret");
  }
  // Nothing changed: the entry, its Ask first and its value are as the registry left them.
  const [entry] = await t.run((ctx: any) => ctx.db.query("secrets").collect());
  expect(entry.ask_first).toBe(true);
  expect(entry.touch_id).toBeUndefined();
  expect(entry.note?.includes("mine now")).toBeFalsy();
  const refreshed = await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(refreshed.error).toBeUndefined();
});

test("an agent of a member cannot read the key, with Ask first or without", async () => {
  const { t, ref } = await start();
  const res = await t.action(api.secrets.cliRead, { api_token: MEMBER_TOKEN, refs: [ref], purpose: "get" });
  expect(JSON.stringify(res).includes(KEY)).toBe(false);
  expect(res.secrets).toBeUndefined();
  expect(res.needs_approval).toBeUndefined();
  expect(res.error).toContain("No secret");
});

test("an admin cannot reach the key through the Vault either: only the registry changes it", async () => {
  const { t, as, ana, ref } = await start();
  const me = as(ana);
  for (const answer of [
    await outcome(() => me.action(api.secrets.reveal, { ref })),
    await outcome(() => me.mutation(api.secrets.setAskFirst, { ref, ask_first: false })),
    await outcome(() => me.action(api.secrets.rotate, { ref, payload: { value: OTHER_KEY } })),
    await outcome(() => me.mutation(api.secrets.remove, { ref })),
    await outcome(() => me.mutation(api.secrets.updateMeta, { ref, name: "renamed" })),
  ]) {
    expect(answer.includes(KEY)).toBe(false);
    expect(answer).toContain("No secret");
  }
  expect(await t.run((ctx: any) => ctx.db.query("secrets").collect())).toHaveLength(1);
  // The registry still changes it, and the replacement is what the server is called with.
  const net = installFakeInternet();
  await as(ana).action(api.mcpServers.setKey, { name: "azure", key: OTHER_KEY });
  await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(net.seen.length).toBeGreaterThan(0);
  expect(net.seen.every((s) => s.headers.authorization === `Bearer ${OTHER_KEY}`)).toBe(true);
});

test("the entry is not in the Vault list or the redaction feed, for anyone", async () => {
  const { t, as, ana, ben } = await start();
  for (const user of [ana, ben]) {
    const list = await as(user).query(api.secrets.list, {});
    expect(JSON.stringify(list).includes("mcp-")).toBe(false);
  }
  for (const token of [ADMIN_TOKEN, MEMBER_TOKEN]) {
    const feed = await t.action(api.secrets.redactionValues, { api_token: token });
    expect(JSON.stringify(feed).includes(KEY)).toBe(false);
    expect(JSON.stringify(feed.rows ?? feed)).not.toContain("mcp-");
  }
  // Even Ask first turned off by direct write (a tampered row) never reaches the feed or the agents.
  await t.run(async (ctx: any) => {
    const [entry] = await ctx.db.query("secrets").collect();
    await ctx.db.patch(entry._id, { ask_first: false });
  });
  const feed = await t.action(api.secrets.redactionValues, { api_token: MEMBER_TOKEN });
  expect(JSON.stringify(feed).includes(KEY)).toBe(false);
});

test("the Vault's name check never finds the entry, and a person's own secret of that name is no clash", async () => {
  const { t, as, ana, acme } = await start();
  const name = await t.run(async (ctx: any) => (await ctx.db.query("secrets").collect())[0].name);
  const asked = await as(ana).mutation(api.secrets.request, { name, team_id: acme });
  expect(JSON.stringify(asked)).not.toContain("already exists");
  // The registry's own key set still works: it picks a free name.
  const again = await as(ana).action(api.mcpServers.setKey, { name: "azure", key: OTHER_KEY });
  expect(again.error).toBeUndefined();
});

test("a read through the Vault names no short id of the entry to a member, and the list hides it", async () => {
  const { t, ref } = await start();
  const asMember = await t.query(api.mcpServers.list, { api_token: MEMBER_TOKEN });
  const asAdmin = await t.query(api.mcpServers.list, { api_token: ADMIN_TOKEN });
  expect(JSON.stringify(asMember).includes(ref)).toBe(false);
  expect(asMember[0].has_key).toBe(true);
  expect(asAdmin[0].has_key).toBe(true);
  expect(JSON.stringify(asAdmin).includes(ref)).toBe(false);
  expect(JSON.stringify(await t.query(api.mcpServers.tools, { api_token: MEMBER_TOKEN, name: "azure" })).includes(ref)).toBe(false);
});

test("removing the server deletes the entry, its value and every trace in the Vault", async () => {
  const { t, as, ana } = await start();
  const removed = await as(ana).mutation(api.mcpServers.remove, { name: "azure" });
  expect(removed.removed).toBe(true);
  expect(JSON.stringify(removed).includes("sec-")).toBe(false);
  expect(await t.run((ctx: any) => ctx.db.query("secrets").collect())).toHaveLength(0);
  expect(await t.run((ctx: any) => ctx.db.query("secret_values").collect())).toHaveLength(0);
  expect(await t.run((ctx: any) => ctx.db.query("secret_events").collect())).toHaveLength(0);
});

test("a key set again after the entry vanished attaches a fresh one", async () => {
  const { t } = await start();
  await t.run(async (ctx: any) => {
    const [entry] = await ctx.db.query("secrets").collect();
    await ctx.db.delete(entry._id);
  });
  const again = await t.action(api.mcpServers.setKey, { api_token: ADMIN_TOKEN, name: "azure", key: OTHER_KEY });
  expect(again.error).toBeUndefined();
  expect(again.replaced).toBe(false);
  const net = installFakeInternet();
  expect((await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" })).error).toBeUndefined();
  expect(net.seen.every((s) => s.headers.authorization === `Bearer ${OTHER_KEY}`)).toBe(true);
});

test("a server's own secrets read still works for an ordinary secret beside the entry", async () => {
  const { t, as, ana, acme } = await start();
  const made = await as(ana).action(api.secrets.create, { name: "deploy-key", kind: "key", payload: { value: "plain-value" }, team_id: acme } as any).catch((e: any) => ({ error: String(e) }));
  expect(made.error).toBeUndefined();
  const got = await read(t, ["deploy-key"], { purpose: "get" });
  expect(JSON.stringify(got).includes(KEY)).toBe(false);
});

test("the entry takes a free name when a person's own secret already holds the usual one", async () => {
  const world = await seed();
  installFakeInternet();
  await world.t.action(api.mcpServers.add, { api_token: ADMIN_TOKEN, name: "azure", url: URL_, team_id: world.acme });
  const [server] = await world.t.run((ctx: any) => ctx.db.query("mcp_servers").collect());
  const made = await world.as(world.ana).action(api.secrets.create, { name: `${server.short_id}-key`, kind: "key", payload: { value: "my-own-value-1" }, team_id: world.acme } as any);
  expect(made.error).toBeUndefined();
  expect((await world.t.action(api.mcpServers.setKey, { api_token: ADMIN_TOKEN, name: "azure", key: KEY })).error).toBeUndefined();
  const names = (await world.t.run((ctx: any) => ctx.db.query("secrets").collect())).map((s: any) => s.name).sort();
  expect(names).toEqual([`${server.short_id}-key`, `${server.short_id}-key-2`]);
  // The person's own secret is still theirs to read.
  const own = await read(world.t, [`${server.short_id}-key`], { purpose: "get" });
  expect(JSON.stringify(own).includes(KEY)).toBe(false);
});

// An agent holds an api token, never a person's session. The key is Ask first, so the Vault's own rule
// applies to the registry: a key swapped for one the agent chose sends the next call's traffic to that
// key's owner, and a removed server drops the key with it.
test("an agent under an admin's token fills a missing key but cannot replace one", async () => {
  const world = await seed();
  installFakeInternet();
  await world.t.action(api.mcpServers.add, { api_token: ADMIN_TOKEN, name: "azure", url: URL_, team_id: world.acme });
  const first = await world.t.action(api.mcpServers.setKey, { api_token: ADMIN_TOKEN, name: "azure", key: KEY, team_id: world.acme });
  expect(first).toMatchObject({ replaced: false });
  const swap = await world.t.action(api.mcpServers.setKey, { api_token: ADMIN_TOKEN, name: "azure", key: OTHER_KEY, team_id: world.acme });
  expect(swap).toMatchObject({ error: expect.stringMatching(/only a person/) });
  expect(JSON.stringify(swap).includes(KEY)).toBe(false);
  // The key in place is still the first one.
  const net = installFakeInternet();
  await world.t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(net.seen.every((s) => s.headers.authorization === `Bearer ${KEY}`)).toBe(true);
  // A person signed in to the app replaces it.
  const person = await world.as(world.ana).action(api.mcpServers.setKey, { name: "azure", key: OTHER_KEY, team_id: world.acme });
  expect(person).toMatchObject({ replaced: true });
  const net2 = installFakeInternet();
  await world.t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(net2.seen.every((s) => s.headers.authorization === `Bearer ${OTHER_KEY}`)).toBe(true);
});

test("an agent under an admin's token cannot remove a server that holds a key, and a person can", async () => {
  const { t, as, ana } = await start();
  const refused = await t.mutation(api.mcpServers.remove, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(refused).toMatchObject({ error: expect.stringMatching(/only a person/) });
  expect(await t.run((ctx: any) => ctx.db.query("mcp_servers").collect())).toHaveLength(1);
  expect(await t.run((ctx: any) => ctx.db.query("secrets").collect())).toHaveLength(1);
  const done = await as(ana).mutation(api.mcpServers.remove, { name: "azure" });
  expect(done).toMatchObject({ removed: true });
  expect(await t.run((ctx: any) => ctx.db.query("secrets").collect())).toHaveLength(0);
});

test("a server with no key is removed by a token: nothing of a key goes with it", async () => {
  const world = await seed();
  installFakeInternet();
  await world.t.action(api.mcpServers.add, { api_token: ADMIN_TOKEN, name: "azure", url: URL_, team_id: world.acme });
  expect(await world.t.mutation(api.mcpServers.remove, { api_token: ADMIN_TOKEN, name: "azure" })).toMatchObject({ removed: true });
});

test("a key entry that vanished counts as no key: a token fills it again", async () => {
  const { t } = await start();
  await t.run(async (ctx: any) => ctx.db.delete((await ctx.db.query("secrets").collect())[0]._id));
  expect(await t.action(api.mcpServers.setKey, { api_token: ADMIN_TOKEN, name: "azure", key: OTHER_KEY })).toMatchObject({ replaced: false });
});
