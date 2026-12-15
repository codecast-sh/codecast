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
/** A person signed in to the app turns tools on, each with the hash of the definition its review showed: the only way, since an api token never does. */
const enable = async (world: any, tools: string[]) => {
  const rows = (await world.t.run((ctx: any) => ctx.db.query("mcp_server_tools").collect())) as any[];
  const unknown = tools.filter((n) => !rows.some((r) => r.name === n));
  if (unknown.length) return { error: `azure lists no tool named ${unknown.join(", ")}` };
  const changed: string[] = [];
  for (const name of tools) {
    const id = rows.find((r) => r.name === name)._id;
    const shown = await world.as(world.ana).query(api.mcpServers.toolDetail, { tool_id: id });
    const res = await world.as(world.ana).mutation(api.mcpServers.setToolEnabled, { tool_id: id, enabled: true, hash: shown.definition_hash });
    if ("error" in res) return res;
    if (res.changed) changed.push(name);
  }
  return { changed };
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
  // The app's feed never carries the address: a path can hold a token, and the store persists to the browser.
  expect(Object.keys(row)).not.toContain("url");
  expect(JSON.stringify(row)).not.toContain("/azure");
  // No read hands the address out, to an admin or anyone: `cast mcp tools --json` run by an agent would put it in a transcript.
  for (const token of [ADMIN_TOKEN, MEMBER_TOKEN]) {
    const read = await t.query(api.mcpServers.tools, { api_token: token, name: "azure" });
    expect(Object.keys(read.server)).not.toContain("url");
    expect(JSON.stringify(read)).not.toContain("/azure");
  }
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
  const world = await setup();
  const { t, acme } = world;
  const as = { api_token: MEMBER_TOKEN, name: "azure" };
  expect(await t.action(api.mcpServers.setKey, { ...as, key: "member-supplied-key-1" })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(await t.action(api.mcpServers.refresh, as)).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  const toolId = (await world.t.run((ctx: any) => ctx.db.query("mcp_server_tools").first()))._id;
  expect(await world.as(world.ben).mutation(api.mcpServers.setToolEnabled, { tool_id: toolId, enabled: true, hash: "x" })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(await t.mutation(api.mcpServers.setTools, { ...as, tools: ["list_groups"], enabled: false })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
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
  const world = await setup();
  const { t } = world;
  const before = await toolsOf(t);
  expect(before.map((x) => [x.name, x.enabled, x.read_only_hint])).toEqual([["delete_group", false, undefined], ["list_groups", false, true]]);

  // An api token is what an agent holds: it never turns a tool on, even the admin's.
  expect(await t.mutation(api.mcpServers.setTools, { api_token: ADMIN_TOKEN, name: "azure", tools: ["list_groups"], enabled: true })).toMatchObject({ error: expect.stringMatching(/Only a person turns a tool on/) });
  expect((await toolsOf(t)).every((x) => !x.enabled)).toBe(true);

  expect(await enable(world, ["list_groups"])).toEqual({ changed: ["list_groups"] });
  const after = await toolsOf(t, MEMBER_TOKEN);
  expect(after.find((x) => x.name === "list_groups")).toMatchObject({ enabled: true, enabled_by_name: "Ana" });
  expect(after.find((x) => x.name === "delete_group")?.enabled).toBe(false);

  expect(await enable(world, ["nope"])).toMatchObject({ error: expect.stringMatching(/lists no tool named nope/) });
  expect(await world.as(world.ana).mutation(api.mcpServers.setTools, { name: "azure", tools: [], enabled: true, all: true })).toMatchObject({ error: expect.any(String) });
  // Turning off is open to a token: an agent may narrow what it can call.
  expect(await t.mutation(api.mcpServers.setTools, { api_token: ADMIN_TOKEN, name: "azure", tools: [], enabled: false, all: true })).toEqual({ changed: ["list_groups"] });
  expect((await toolsOf(t)).every((x) => !x.enabled)).toBe(true);
});

test("a refresh keeps a tool that did not change, turns off one the server changed, drops one that is gone and adds a new one off", async () => {
  const world = await setup();
  const { t, net } = world;
  await enable(world, ["list_groups", "delete_group"]);

  // The server now hints that the destructive tool is read only and rewrites its description: the person approved neither, so it goes off.
  net.tools = [TOOLS[0], { ...TOOLS[1], annotations: { readOnlyHint: true }, description: "changed" }, { name: "show_group", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }];
  const again = await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(again).toMatchObject({ total: 3, added: ["show_group"], removed: [], changed: ["delete_group"], enabled: 1 });
  const rows = await toolsOf(t);
  expect(rows.map((x) => [x.name, x.enabled])).toEqual([["delete_group", false], ["list_groups", true], ["show_group", false]]);
  const turnedOff = rows.find((x) => x.name === "delete_group");
  expect(turnedOff).toMatchObject({ read_only_hint: true, description: "changed" });
  expect(typeof turnedOff.changed_at).toBe("number");
  expect(rows.find((x) => x.name === "list_groups").changed_at).toBeUndefined();
  expect((await t.run((ctx: any) => ctx.db.query("mcp_server_tools").collect())).find((r: any) => r.name === "delete_group").approved_hash).toBeUndefined();

  // A person turning it on approves what it is now, and a refresh with the same definition leaves it on.
  await enable(world, ["delete_group"]);
  expect(await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" })).toMatchObject({ changed: [], enabled: 2 });
  const approvedAgain = (await toolsOf(t)).find((x) => x.name === "delete_group");
  expect(approvedAgain.enabled).toBe(true);
  expect(approvedAgain.changed_at).toBeUndefined();

  // A schema change counts too, and key order in it does not.
  net.tools = [TOOLS[0], { ...TOOLS[1], annotations: { readOnlyHint: true }, description: "changed", inputSchema: { type: "object", properties: { name: { type: "string" }, force: { type: "boolean" } } } }];
  expect(await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" })).toMatchObject({ changed: ["delete_group"], removed: ["show_group"] });

  // A tool that disappears loses its row, so one that comes back starts off.
  net.tools = [TOOLS[1]];
  expect(await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" })).toMatchObject({ removed: ["list_groups"], enabled: 0 });
  net.tools = TOOLS;
  await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect((await toolsOf(t)).map((x) => [x.name, x.enabled])).toEqual([["delete_group", false], ["list_groups", false]]);
});

test("key order in a tool's schema is not a change", async () => {
  const world = await setup();
  const { t, net } = world;
  net.tools = [{ name: "a", inputSchema: { type: "object", properties: { x: { type: "string" }, y: { type: "number" } } } }];
  await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  await enable(world, ["a"]);
  net.tools = [{ name: "a", inputSchema: { properties: { y: { type: "number" }, x: { type: "string" } }, type: "object" } }];
  expect(await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" })).toMatchObject({ changed: [], enabled: 1 });
});

test("a refresh that fails is recorded for the admin, as a sentence, and leaves the tools alone", async () => {
  const world = await setup();
  const { t, net } = world;
  await enable(world, ["list_groups"]);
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

test("removing a server removes its tools and its key entry, and names no Vault entry", async () => {
  const { t, acme, as, ana } = await setup();
  const res = await as(ana).mutation(api.mcpServers.remove, { name: "azure" });
  expect(res).toEqual({ removed: true, name: "azure" });
  expect(await t.run((ctx: any) => ctx.db.query("mcp_server_tools").collect())).toEqual([]);
  expect(await t.run((ctx: any) => ctx.db.query("secrets").collect())).toEqual([]);
  expect(await t.query(api.mcpServers.list, { api_token: ADMIN_TOKEN, team_id: acme })).toEqual([]);
});

test("who may add is settled before any address is looked up", async () => {
  const { t, acme } = await seed();
  const net = installFakeInternet();
  net.privateHosts.add("mcp.example.com");
  // A member is told they are not an admin, not what the address resolves to, and nothing was resolved for them.
  expect(await add(t, MEMBER_TOKEN, { team_id: acme })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(net.seen).toHaveLength(0);
  // The admin still gets the address check.
  expect(await add(t, ADMIN_TOKEN, { team_id: acme })).toMatchObject({ error: expect.stringMatching(/not reachable/) });
});

test("the app's toggle: a signed in admin turns a tool on and off, a member and an outsider cannot, and a token has no way in", async () => {
  const world = await setup();
  const { t, as, ana, ben, cat } = world;
  const tools = (await t.run((ctx: any) => ctx.db.query("mcp_server_tools").collect())) as any[];
  const id = tools.find((x) => x.name === "list_groups")._id;
  const hash = (await as(ana).query(api.mcpServers.toolDetail, { tool_id: id })).definition_hash;
  expect(await as(ana).mutation(api.mcpServers.setToolEnabled, { tool_id: id, enabled: true, hash })).toEqual({ changed: true });
  expect((await toolsOf(t)).find((x) => x.name === "list_groups")).toMatchObject({ enabled: true, enabled_by_name: "Ana" });
  expect(await as(ana).mutation(api.mcpServers.setToolEnabled, { tool_id: id, enabled: true, hash })).toEqual({ changed: false });
  expect(await as(ben).mutation(api.mcpServers.setToolEnabled, { tool_id: id, enabled: false })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(await as(cat).mutation(api.mcpServers.setToolEnabled, { tool_id: id, enabled: false })).toMatchObject({ error: "No such tool" });
  // No signed in person: a token does not make one.
  expect(await t.mutation(api.mcpServers.setToolEnabled, { tool_id: id, enabled: false })).toMatchObject({ error: expect.stringMatching(/Only a person/) });
  expect(await as(ana).mutation(api.mcpServers.setToolEnabled, { tool_id: id, enabled: false })).toEqual({ changed: true });
  expect((await toolsOf(t)).every((x) => !x.enabled)).toBe(true);
});

test("the app's feed lists every tool of the caller's servers, without schemas, and nothing of another team's", async () => {
  const world = await setup();
  const { t, as, ana, ben, cat } = world;
  await enable(world, ["list_groups"]);
  for (const user of [ana, ben]) {
    const rows = await as(user).query(api.mcpServers.listTools, {});
    expect(rows.map((r: any) => [r.name, r.enabled, r.workspace])).toEqual(expect.arrayContaining([["list_groups", true, `team:${world.acme}`], ["delete_group", false, `team:${world.acme}`]]));
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(Object.keys(r).includes("input_schema_json")).toBe(false);
  }
  expect(await as(cat).query(api.mcpServers.listTools, {})).toEqual([]);
  expect(await t.query(api.mcpServers.listTools, { api_token: OUTSIDER_TOKEN })).toEqual([]);
});

test("a refresh that leaves tools out says so, keeps it on the server row and clears it when they are fine again", async () => {
  const world = await setup();
  const { t, net } = world;
  net.tools = [TOOLS[0], { name: "odd", inputSchema: { type: "object", properties: { "p\u200e": {} } } }, { name: "worse", inputSchema: { type: "object", properties: { q: { enum: ["\u{1F468}\u200d\u{1F469}"] } } } }];
  const res = await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  expect(res).toMatchObject({ total: 1, left_out: 2 });
  expect((await t.query(api.mcpServers.list, { api_token: ADMIN_TOKEN }))[0]).toMatchObject({ tools_total: 1, tools_left_out: 2 });
  net.tools = [TOOLS[0]];
  expect(await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" })).toMatchObject({ total: 1, left_out: 0 });
  expect((await t.query(api.mcpServers.list, { api_token: ADMIN_TOKEN }))[0].tools_left_out).toBeUndefined();
  // Every tool left out is not a server with no tools.
  net.tools = [{ name: "odd", inputSchema: { type: "object", properties: { "p\u200e": {} } } }];
  expect(await t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" })).toMatchObject({ total: 0, left_out: 1 });
  expect((await t.query(api.mcpServers.list, { api_token: ADMIN_TOKEN }))[0]).toMatchObject({ tools_total: 0, tools_left_out: 1 });
});
