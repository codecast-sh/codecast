// Shared MCP servers, the registry: who may add, read and change a server,
// the address check at save, and the tool flags (new tools off, a refresh
// never turns one on, the server's hint only suggests).
import { expect, setDefaultTimeout, test } from "bun:test";
import { ADMIN_TOKEN, KEY, MEMBER_TOKEN, OUTSIDER_TOKEN, TOOLS, URL_, api, installFakeInternet, seed, useMcpTestEnv } from "./mcpServers.testkit";

setDefaultTimeout(60_000);
useMcpTestEnv();

const add = (t: any, token: string, args: Record<string, unknown>) => t.action(api.mcpServers.add, { api_token: token, name: "azure", url: URL_, ...args });
const setup = async () => {
  const world = await seed();
  const net = installFakeInternet();
  const made = await add(world.t, ADMIN_TOKEN, { team_id: world.acme });
  expect(made.short_id).toMatch(/^mcp-\d+$/);
  await world.t.action(api.mcpServers.setKey, { api_token: ADMIN_TOKEN, name: "azure", key: KEY, team_id: world.acme });
  await world.t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure", team_id: world.acme });
  return { ...world, net };
};
const toolsOf = async (t: any, token = ADMIN_TOKEN) => (await t.query(api.mcpServers.tools, { api_token: token, name: "azure" })).tools as any[];

test("an admin adds a server to the team, and the row says where and who may manage it", async () => {
  const { t, acme } = await seed();
  installFakeInternet();
  const made = await add(t, ADMIN_TOKEN, { team_id: acme });
  expect(made).toMatchObject({ name: "azure", host: "mcp.example.com" });
  const [row] = await t.query(api.mcpServers.list, { api_token: ADMIN_TOKEN });
  expect(row.name).toBe("azure");
  expect(row.workspace).toBe(`team:${acme}`);
  expect(row.can_manage).toBe(true);
  expect(row.url).toBe(URL_);
  expect(row.has_key).toBe(false);
  expect(row.auth_header).toBe("Authorization");
  expect(row.auth_scheme).toBe("Bearer");
});

test("only an admin adds, and a member of another team cannot even try", async () => {
  const { t, acme } = await seed();
  installFakeInternet();
  expect(await add(t, MEMBER_TOKEN, { team_id: acme })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(await add(t, OUTSIDER_TOKEN, { team_id: acme })).toMatchObject({ error: expect.stringMatching(/not a member/) });
  expect(await add(t, ADMIN_TOKEN, {})).toMatchObject({ error: expect.stringMatching(/--team .* --personal/) });
  expect(await add(t, ADMIN_TOKEN, { team_id: acme, personal: true })).toMatchObject({ error: expect.stringMatching(/not both/) });
  expect(await t.run((ctx: any) => ctx.db.query("mcp_servers").collect())).toEqual([]);
  expect(await t.action(api.mcpServers.add, { name: "azure", url: URL_, team_id: acme })).toMatchObject({ error: expect.stringMatching(/Unauthorized/) });
});

test("a member reads the server and its tools, without the full address", async () => {
  const { t } = await setup();
  const [row] = await t.query(api.mcpServers.list, { api_token: MEMBER_TOKEN });
  expect(row).toMatchObject({ name: "azure", host: "mcp.example.com", can_manage: false, has_key: true, tools_total: 2, tools_enabled: 0 });
  expect(row.url).toBeUndefined();
  expect(JSON.stringify(row)).not.toContain("/azure");
  const tools = await toolsOf(t, MEMBER_TOKEN);
  expect(tools.map((x) => x.name)).toEqual(["delete_group", "list_groups"]);
});

test("a person outside the team sees nothing of it", async () => {
  const { t } = await setup();
  expect(await t.query(api.mcpServers.list, { api_token: OUTSIDER_TOKEN })).toEqual([]);
  expect(await t.query(api.mcpServers.tools, { api_token: OUTSIDER_TOKEN, name: "azure" })).toMatchObject({ error: expect.stringMatching(/No shared MCP server azure/) });
});

test("every write is an admin's: a member changes nothing", async () => {
  const { t, acme } = await setup();
  const as = { api_token: MEMBER_TOKEN, name: "azure" };
  expect(await t.action(api.mcpServers.setKey, { ...as, key: "member-supplied-key-1" })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(await t.action(api.mcpServers.refresh, as)).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(await t.mutation(api.mcpServers.setTools, { ...as, tools: ["list_groups"], enabled: true })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(await t.mutation(api.mcpServers.remove, as)).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect((await toolsOf(t)).every((x) => !x.enabled)).toBe(true);
  expect(await t.query(api.mcpServers.list, { api_token: ADMIN_TOKEN, team_id: acme })).toHaveLength(1);
  // The person outside the team gets the same refusal as a missing server, and changes nothing either.
  expect(await t.mutation(api.mcpServers.setTools, { api_token: OUTSIDER_TOKEN, name: "azure", team_id: acme, tools: ["list_groups"], enabled: true })).toMatchObject({ error: expect.any(String) });
});

test("the address is checked when it is saved", async () => {
  const { t, acme } = await seed();
  const net = installFakeInternet();
  net.privateHosts.add("sneaky.example.com");
  const cases: Array<[string, RegExp]> = [
    ["http://mcp.example.com/x", /https/],
    ["https://127.0.0.1/x", /./],
    ["https://localhost/x", /loopback/],
    ["https://169.254.169.254/latest", /./],
    ["https://10.1.2.3/mcp", /./],
    ["https://sneaky.example.com/mcp", /resolves to/],
    ["https://user:pw@mcp.example.com/x", /user name/],
    ["https://mcp.example.com/x?key=1", /query/],
    ["not a url", /not a URL/],
  ];
  for (const [url, why] of cases) {
    const res = await add(t, ADMIN_TOKEN, { team_id: acme, url });
    expect(res.error).toMatch(why);
  }
  expect(await t.run((ctx: any) => ctx.db.query("mcp_servers").collect())).toEqual([]);
  // A bad name or header is refused before anything is looked up.
  expect(await add(t, ADMIN_TOKEN, { team_id: acme, name: "Azure Prod" })).toMatchObject({ error: expect.stringMatching(/lowercase/) });
  expect(await add(t, ADMIN_TOKEN, { team_id: acme, auth_header: "Host" })).toMatchObject({ error: expect.stringMatching(/cannot travel/) });
});

test("a name is one server per workspace, and one held in two workspaces needs saying which", async () => {
  const { t, acme } = await seed();
  installFakeInternet();
  await add(t, ADMIN_TOKEN, { team_id: acme });
  expect(await add(t, ADMIN_TOKEN, { team_id: acme })).toMatchObject({ error: expect.stringMatching(/already a shared MCP server/) });
  await add(t, ADMIN_TOKEN, { personal: true });
  expect(await t.mutation(api.mcpServers.remove, { api_token: ADMIN_TOKEN, name: "azure" })).toMatchObject({ error: expect.stringMatching(/--team <team> or --personal/) });
  // Personal servers are their owner's alone.
  expect((await t.query(api.mcpServers.list, { api_token: MEMBER_TOKEN })).map((r: any) => r.workspace)).toEqual([`team:${acme}`]);
  expect(await t.mutation(api.mcpServers.remove, { api_token: ADMIN_TOKEN, name: "azure", personal: true })).toMatchObject({ removed: true });
  expect(await t.query(api.mcpServers.list, { api_token: ADMIN_TOKEN })).toHaveLength(1);
});

test("tools start off, the server's read only hint only suggests, and a person turns each on", async () => {
  const { t } = await setup();
  const before = await toolsOf(t);
  expect(before.map((x) => [x.name, x.enabled, x.read_only_hint])).toEqual([["delete_group", false, undefined], ["list_groups", false, true]]);

  expect(await t.mutation(api.mcpServers.setTools, { api_token: ADMIN_TOKEN, name: "azure", tools: ["list_groups"], enabled: true })).toEqual({ changed: ["list_groups"] });
  const after = await toolsOf(t, MEMBER_TOKEN);
  expect(after.find((x) => x.name === "list_groups")).toMatchObject({ enabled: true, enabled_by_name: "Ana" });
  expect(after.find((x) => x.name === "delete_group")?.enabled).toBe(false);

  expect(await t.mutation(api.mcpServers.setTools, { api_token: ADMIN_TOKEN, name: "azure", tools: ["nope"], enabled: true })).toMatchObject({ error: expect.stringMatching(/lists no tool named nope/) });
  expect(await t.mutation(api.mcpServers.setTools, { api_token: ADMIN_TOKEN, name: "azure", tools: [], enabled: true, all: true })).toMatchObject({ error: expect.stringMatching(/by name/) });
  expect(await t.mutation(api.mcpServers.setTools, { api_token: ADMIN_TOKEN, name: "azure", tools: [], enabled: false, all: true })).toEqual({ changed: ["list_groups"] });
  expect((await toolsOf(t)).every((x) => !x.enabled)).toBe(true);
});

test("a refresh keeps each listed tool's flag, drops one that is gone and adds a new one off", async () => {
  const { t, net } = await setup();
  await t.mutation(api.mcpServers.setTools, { api_token: ADMIN_TOKEN, name: "azure", tools: ["list_groups", "delete_group"], enabled: true });

  // The server now hints that the destructive tool is read only, adds a tool and drops none: nothing becomes enabled but what already was.
  net.tools = [TOOLS[0], { ...TOOLS[1], annotations: { readOnlyHint: true }, description: "changed" }, { name: "show_group", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }];
  const again = await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(again).toMatchObject({ total: 3, added: ["show_group"], removed: [], enabled: 2 });
  const rows = await toolsOf(t);
  expect(rows.map((x) => [x.name, x.enabled])).toEqual([["delete_group", true], ["list_groups", true], ["show_group", false]]);
  expect(rows.find((x) => x.name === "delete_group")).toMatchObject({ read_only_hint: true, description: "changed" });

  // A tool that disappears loses its row, so one that comes back starts off.
  net.tools = [TOOLS[1]];
  expect(await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" })).toMatchObject({ removed: ["list_groups", "show_group"], enabled: 1 });
  net.tools = TOOLS;
  await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect((await toolsOf(t)).map((x) => [x.name, x.enabled])).toEqual([["delete_group", true], ["list_groups", false]]);
});

test("a refresh that fails is recorded for the admin, as a sentence, and leaves the tools alone", async () => {
  const { t, net } = await setup();
  await t.mutation(api.mcpServers.setTools, { api_token: ADMIN_TOKEN, name: "azure", tools: ["list_groups"], enabled: true });
  net.status = 401;
  expect(await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" })).toEqual({ error: "The server refused the key (401)" });
  const [row] = await t.query(api.mcpServers.list, { api_token: MEMBER_TOKEN });
  expect(row.last_error).toBe("The server refused the key (401)");
  expect(row.tools_enabled).toBe(1);
  net.status = undefined;
  await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect((await t.query(api.mcpServers.list, { api_token: MEMBER_TOKEN }))[0].last_error).toBeUndefined();
});

test("a refresh refuses an address that now resolves inside the network, before anything is sent", async () => {
  const { t, net } = await setup();
  net.privateHosts.add("mcp.example.com");
  const sent = net.seen.length;
  const res = await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(res.error).toMatch(/resolves to/);
  expect(net.seen).toHaveLength(sent);
});

test("removing a server removes its tools, and names the key entry the Vault keeps", async () => {
  const { t, acme } = await setup();
  const res = await t.mutation(api.mcpServers.remove, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(res).toMatchObject({ removed: true, name: "azure", key_secret_short_id: expect.stringMatching(/^sec-\d+$/) });
  expect(await t.run((ctx: any) => ctx.db.query("mcp_server_tools").collect())).toEqual([]);
  expect(await t.query(api.mcpServers.list, { api_token: ADMIN_TOKEN, team_id: acme })).toEqual([]);
});
