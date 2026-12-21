// The app names a server by its id, and the workspace check is the one every
// workspace read does: a key the caller holds, against the row's `workspace`.
// `team_id` is routing and decides nothing, so a server routed to another team
// is still its workspace's to administer and no one else's.
import { expect, setDefaultTimeout, test } from "bun:test";
import { ADMIN_TOKEN, KEY, OTHER_KEY, URL_, api, installFakeInternet, seed, useMcpTestEnv } from "./mcpServers.testkit";

setDefaultTimeout(60_000);
useMcpTestEnv();

const start = async () => {
  const world = await seed();
  installFakeInternet();
  await world.t.action(api.mcpServers.add, { api_token: ADMIN_TOKEN, name: "azure", url: URL_, team_id: world.acme });
  const server = (await world.t.run((ctx: any) => ctx.db.query("mcp_servers").first()))._id;
  return { ...world, server };
};

test("a signed in admin sets and replaces a key by id, and removes the server by id", async () => {
  const w = await start();
  const me = w.as(w.ana);
  expect(await me.action(api.mcpServers.setKeyById, { server_id: w.server, key: KEY })).toMatchObject({ name: "azure", replaced: false });
  expect(await me.action(api.mcpServers.setKeyById, { server_id: w.server, key: OTHER_KEY })).toMatchObject({ replaced: true });
  expect(await me.mutation(api.mcpServers.removeById, { server_id: w.server })).toMatchObject({ removed: true, name: "azure" });
  expect(await w.t.run((ctx: any) => ctx.db.query("secrets").collect())).toEqual([]);
});

test("a member and an outsider are refused, and the outsider is told nothing exists", async () => {
  const w = await start();
  expect(await w.as(w.ben).action(api.mcpServers.setKeyById, { server_id: w.server, key: KEY })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(await w.as(w.ben).mutation(api.mcpServers.removeById, { server_id: w.server })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(await w.as(w.cat).action(api.mcpServers.setKeyById, { server_id: w.server, key: KEY })).toMatchObject({ error: expect.stringMatching(/No such server/) });
  expect(await w.as(w.cat).mutation(api.mcpServers.removeById, { server_id: w.server })).toMatchObject({ error: expect.stringMatching(/No such server/) });
  expect(await w.t.run((ctx: any) => ctx.db.query("mcp_servers").collect())).toHaveLength(1);
});

test("a token fills a missing key by id and never replaces or removes a held one", async () => {
  const w = await start();
  expect(await w.t.action(api.mcpServers.setKeyById, { api_token: ADMIN_TOKEN, server_id: w.server, key: KEY })).toMatchObject({ replaced: false });
  expect(await w.t.action(api.mcpServers.setKeyById, { api_token: ADMIN_TOKEN, server_id: w.server, key: OTHER_KEY })).toMatchObject({ error: expect.stringMatching(/only a person/) });
  expect(await w.t.mutation(api.mcpServers.removeById, { api_token: ADMIN_TOKEN, server_id: w.server })).toMatchObject({ error: expect.stringMatching(/only a person/) });
});

test("the workspace decides, not the team the row is routed to", async () => {
  const w = await start();
  // Routed to Beta, still Acme's workspace.
  await w.t.run((ctx: any) => ctx.db.patch(w.server, { team_id: w.beta }));
  // Cat belongs to Beta only: routing grants nothing.
  expect(await w.as(w.cat).mutation(api.mcpServers.removeById, { server_id: w.server })).toMatchObject({ error: expect.stringMatching(/No such server/) });
  expect(await w.as(w.ana).mutation(api.mcpServers.removeById, { server_id: w.server })).toMatchObject({ removed: true });
});
