// The web's shared MCP tool switch and server removal ride the setMcpTool and
// removeMcpServer dispatch side effects (a key typed in the app does not: it
// goes straight to the backend, never through the store).
// A refusal (the definition moved since the review, a member, a token) throws
// out of the side effect, so the outbox drops the write and the client puts
// its paint back, where a swallowed { error } would leave "On" on screen.
import { expect, setDefaultTimeout, test } from "bun:test";
import { ADMIN_TOKEN, KEY, URL_, api, installFakeInternet, seed, useMcpTestEnv } from "./mcpServers.testkit";

setDefaultTimeout(60_000);
useMcpTestEnv();

const start = async () => {
  const world = await seed();
  const net = installFakeInternet();
  await world.t.action(api.mcpServers.add, { api_token: ADMIN_TOKEN, name: "azure", url: URL_, team_id: world.acme });
  await world.t.action(api.mcpServers.setKey, { api_token: ADMIN_TOKEN, name: "azure", key: KEY, team_id: world.acme });
  await world.t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure", team_id: world.acme });
  const tool = (await world.t.run((ctx: any) => ctx.db.query("mcp_server_tools").collect()) as any[]).find((r) => r.name === "delete_group");
  const dispatch = (u: string, args: unknown[], action = "setMcpTool") => world.as(u as any).mutation(api.dispatch.dispatch, { action, args });
  return { ...world, net, tool, dispatch };
};

test("an admin's switch with the hash the review showed lands, and turning off needs no hash", async () => {
  const w = await start();
  await w.dispatch(String(w.ana), [String(w.tool._id), true, w.tool.definition_hash]);
  expect((await w.t.run((ctx: any) => ctx.db.get(w.tool._id))).enabled).toBe(true);
  await w.dispatch(String(w.ana), [String(w.tool._id), false]);
  expect((await w.t.run((ctx: any) => ctx.db.get(w.tool._id))).enabled).toBe(false);
});

test("a refused turn-on throws, so the client rolls its paint back", async () => {
  const w = await start();
  // The definition moved after the page rendered.
  await expect(w.dispatch(String(w.ana), [String(w.tool._id), true, "0".repeat(64)])).rejects.toThrow(/review it again/);
  // A member is not an admin.
  await expect(w.dispatch(String(w.ben), [String(w.tool._id), true, w.tool.definition_hash])).rejects.toThrow(/Only a team admin/);
  expect((await w.t.run((ctx: any) => ctx.db.get(w.tool._id))).enabled).toBe(false);
});

test("removing a server from the app takes its tools and its key, and a member's attempt is refused", async () => {
  const w = await start();
  const server = (await w.t.run((ctx: any) => ctx.db.query("mcp_servers").first()))._id;
  await expect(w.dispatch(String(w.ben), [String(server)], "removeMcpServer")).rejects.toThrow(/Only a team admin/);
  expect(await w.t.run((ctx: any) => ctx.db.query("mcp_servers").collect())).toHaveLength(1);
  // The admin is a person here, so the key goes with it.
  await w.dispatch(String(w.ana), [String(server)], "removeMcpServer");
  expect(await w.t.run((ctx: any) => ctx.db.query("mcp_servers").collect())).toEqual([]);
  expect(await w.t.run((ctx: any) => ctx.db.query("mcp_server_tools").collect())).toEqual([]);
  expect(await w.t.run((ctx: any) => ctx.db.query("secrets").collect())).toEqual([]);
  // A second press, or another window's, lands on nothing.
  expect(await w.dispatch(String(w.ana), [String(server)], "removeMcpServer")).toBeNull();
});
