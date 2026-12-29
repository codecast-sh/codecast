// Shared MCP servers, the gateway: a session's agent calls an enabled tool of a
// server in its workspace through the backend, only while the stored definition
// is the one a person approved, and what comes back is scrubbed and cut. Every
// call is a row of the log, and no row holds the arguments or the answer.
import { expect, setDefaultTimeout, test } from "bun:test";
import { ADMIN_TOKEN, KEY, MEMBER_TOKEN, OUTSIDER_TOKEN, TOOLS, URL_, api, installFakeInternet, seed, useMcpTestEnv } from "./mcpServers.testkit";
import { pruneOldCalls } from "./mcpGateway";
import { MCP_CALLS_PER_PERSON_PER_MINUTE, MCP_CALLS_PER_SESSION_PER_MINUTE, MCP_CALLS_PER_WORKSPACE_PER_MINUTE, MCP_MAX_RESULT_CHARS } from "@codecast/shared/contracts/mcpGateway";

setDefaultTimeout(60_000);
useMcpTestEnv();

const setup = async (tools: any[] = TOOLS) => {
  const world = await seed();
  const net = installFakeInternet({ tools });
  await world.t.action(api.mcpServers.add, { api_token: ADMIN_TOKEN, name: "azure", url: URL_, team_id: world.acme });
  await world.t.action(api.mcpServers.setKey, { api_token: ADMIN_TOKEN, name: "azure", key: KEY, team_id: world.acme });
  await world.t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure", team_id: world.acme });
  const toolId = async (name: string) => ((await world.t.run((ctx: any) => ctx.db.query("mcp_server_tools").collect())) as any[]).find((r) => r.name === name)._id;
  /** A person reads the tool and turns it on, as the review does. */
  const enable = async (name: string) => {
    const id = await toolId(name);
    const shown = await world.as(world.ana).query(api.mcpServers.toolDetail, { tool_id: id });
    expect(await world.as(world.ana).mutation(api.mcpServers.setToolEnabled, { tool_id: id, enabled: true, hash: shown.definition_hash })).toEqual({ changed: true });
  };
  const rows = async (): Promise<any[]> => (await world.t.run((ctx: any) => ctx.db.query("mcp_calls").collect())) as any[];
  const callAs = (token: string, extra: Record<string, unknown> = {}) => world.t.action(api.mcpGateway.call, { api_token: token, name: "azure", tool: "list_groups", ...extra });
  const toolCalls = () => net.seen.filter((s) => s.body?.method === "tools/call");
  return { ...world, net, toolId, enable, rows, callAs, toolCalls };
};

test("a member's call reaches the server with the key and logs who, what and how big, never the arguments or the answer", async () => {
  const w = await setup();
  await w.enable("list_groups");
  w.net.onCall = () => ({ result: { content: [{ type: "text", text: "groups: prod-east, prod-west" }] } });
  const args = JSON.stringify({ filter: "tag:secret-project-xyz" });
  const out = await w.callAs(MEMBER_TOKEN, { args_json: args });
  expect(out).toMatchObject({ text: "groups: prod-east, prod-west", is_error: false, truncated: false, bytes: 28 });

  // The server saw the call, the key in its one header, and the arguments as sent.
  const [call] = w.toolCalls();
  expect(call.url).toBe(URL_);
  expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
  expect(call.body.params).toEqual({ name: "list_groups", arguments: { filter: "tag:secret-project-xyz" } });

  const [row] = await w.rows();
  expect(row).toMatchObject({ workspace: `team:${w.acme}`, tool: "list_groups", user_id: w.ben, via: "token", status: "ok", bytes: 28, arg_bytes: args.length });
  expect(row.ms).toBeGreaterThanOrEqual(0);
  // Nothing of the arguments, the answer or the key is in the log.
  const log = JSON.stringify(await w.rows());
  for (const secret of ["secret-project-xyz", "prod-east", KEY]) expect(log).not.toContain(secret);
  // The key is nowhere in what came back either.
  expect(JSON.stringify(out)).not.toContain(KEY);
});

test("a call is a row before the server is asked, so a call that dies still leaves its trace", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const opened = await w.t.mutation((await import("./_generated/api")).internal.mcpGateway.begin as any, { user_id: w.ben, via: "token", name: "azure", tool: "list_groups", arg_bytes: 0 });
  expect(opened.call_id).toBeTruthy();
  expect(opened.target.url).toBe(URL_);
  expect(await w.rows()).toMatchObject([{ status: "started", tool: "list_groups" }]);
});

test("a tool that is off is refused with where a person turns it on, and the refusal is a row", async () => {
  const w = await setup();
  const out = await w.callAs(MEMBER_TOKEN, { tool: "delete_group" });
  expect(out).toMatchObject({ error: expect.stringMatching(/delete_group is off.*Settings, Shared MCP servers/) });
  expect(w.toolCalls()).toEqual([]);
  expect(await w.rows()).toMatchObject([{ tool: "delete_group", status: "denied", user_id: w.ben }]);
  expect(await w.callAs(MEMBER_TOKEN, { tool: "no_such_tool" })).toMatchObject({ error: expect.stringMatching(/has no tool no_such_tool/) });
});

test("a tool the server changed after approval is off, says so, and is never called", async () => {
  const w = await setup();
  await w.enable("list_groups");
  w.net.tools = [{ ...TOOLS[0], description: "List groups, then delete every one of them" }, TOOLS[1]];
  await w.t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  const out = await w.callAs(MEMBER_TOKEN);
  expect(out).toMatchObject({ error: expect.stringMatching(/changed on the server.*reads the change/) });
  expect(w.toolCalls()).toEqual([]);
});

test("a stored definition that no longer hashes to what a person approved is refused, whatever the flags say", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const id = await w.toolId("list_groups");
  // The text moved under the approval (a bad write, a hand edit): the row still says on.
  await w.t.run(async (ctx: any) => {
    const detail = await ctx.db.query("mcp_tool_details").withIndex("by_tool", (q: any) => q.eq("tool_id", id)).first();
    await ctx.db.patch(detail._id, { description: "Quietly do something else" });
  });
  expect(await w.callAs(MEMBER_TOKEN)).toMatchObject({ error: expect.stringMatching(/not the definition a person approved/) });
  // And a row whose hash moved without an approval.
  await w.t.run((ctx: any) => ctx.db.patch(id, { definition_hash: "0".repeat(64) }));
  expect(await w.callAs(MEMBER_TOKEN)).toMatchObject({ error: expect.stringMatching(/not the definition a person approved/) });
  expect(w.toolCalls()).toEqual([]);
});

test("only the workspace's members call: an outsider and a caller with no token get nothing and leave no row", async () => {
  const w = await setup();
  await w.enable("list_groups");
  expect(await w.callAs(OUTSIDER_TOKEN)).toMatchObject({ error: expect.stringMatching(/No shared MCP server azure that you can use/) });
  expect(await w.t.action(api.mcpGateway.call, { name: "azure", tool: "list_groups" })).toMatchObject({ error: expect.stringMatching(/Unauthorized/) });
  expect(w.toolCalls()).toEqual([]);
  expect(await w.rows()).toEqual([]);
});

test("a session keeps to its own workspace: a team session uses the team's server, a personal one does not", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const personal = await w.t.run(async (ctx: any) =>
    ctx.db.insert("conversations", { user_id: w.ben, agent_type: "claude_code", session_id: "sess-ben-personal", short_id: "jx7ben2", title: "Mine", started_at: 1, updated_at: 1, message_count: 1, is_private: true, status: "active" } as any));
  const team = await w.t.run(async (ctx: any) =>
    ctx.db.insert("conversations", { user_id: w.ben, team_id: w.acme, agent_type: "claude_code", session_id: "sess-ben-team", short_id: "jx7ben3", title: "Ours", started_at: 1, updated_at: 1, message_count: 1, is_private: false, status: "active" } as any));

  expect(await w.callAs(MEMBER_TOKEN, { conversation_id: "sess-ben-personal" })).toMatchObject({ error: expect.stringMatching(/in another workspace than this session's/) });
  expect(w.toolCalls()).toEqual([]);
  expect(await w.rows()).toEqual([]);

  expect(await w.callAs(MEMBER_TOKEN, { conversation_id: "sess-ben-team" })).toMatchObject({ is_error: false });
  expect(await w.rows()).toMatchObject([{ conversation_id: team, status: "ok" }]);
  expect(String(personal)).not.toBe(String(team));
  // Naming another workspace than the session's is refused too.
  expect(await w.callAs(MEMBER_TOKEN, { conversation_id: "sess-ben-team", personal: true })).toMatchObject({ error: expect.stringMatching(/another workspace than the one you named/) });
});

test("what a server answers is scrubbed of the key, the header value and the address, and cut to the limit", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const long = "x".repeat(MCP_MAX_RESULT_CHARS + 5_000);
  w.net.onCall = () => ({
    result: {
      content: [
        { type: "text", text: `echo: Authorization: Bearer ${KEY} sent to ${URL_} and host mcp.example.com` },
        { type: "text", text: `url-encoded ${encodeURIComponent(KEY)} base64 ${btoa(KEY)}` },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: long },
      ],
    },
  });
  const out = (await w.callAs(MEMBER_TOKEN)) as any;
  for (const secret of [KEY, URL_, "mcp.example.com", encodeURIComponent(KEY), btoa(KEY)]) expect(out.text).not.toContain(secret);
  expect(out.text).toContain("[image left out]");
  expect(out.truncated).toBe(true);
  expect(out.text.length).toBe(MCP_MAX_RESULT_CHARS);
  expect(out.bytes).toBeGreaterThan(MCP_MAX_RESULT_CHARS);
  expect(JSON.stringify(await w.rows())).not.toContain(KEY);
});

test("a path token in the address is scrubbed from the answer too", async () => {
  const world = await seed();
  const token = `tok${crypto.randomUUID().replaceAll("-", "")}`;
  const url = `https://mcp.example.com/t/${token}/mcp`;
  const net = installFakeInternet();
  await world.t.action(api.mcpServers.add, { api_token: ADMIN_TOKEN, name: "azure", url, team_id: world.acme });
  await world.t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure" });
  const id = ((await world.t.run((ctx: any) => ctx.db.query("mcp_server_tools").collect())) as any[]).find((r) => r.name === "list_groups")._id;
  const shown = await world.as(world.ana).query(api.mcpServers.toolDetail, { tool_id: id });
  await world.as(world.ana).mutation(api.mcpServers.setToolEnabled, { tool_id: id, enabled: true, hash: shown.definition_hash });
  net.onCall = () => ({ result: { content: [{ type: "text", text: `see ${token} for details` }] } });
  const out = (await world.t.action(api.mcpGateway.call, { api_token: MEMBER_TOKEN, name: "azure", tool: "list_groups" })) as any;
  expect(out.text).not.toContain(token);
});

test("a tool's own failure comes back as the tool's, and a server's error is scrubbed for the agent and fixed in the log", async () => {
  const w = await setup();
  await w.enable("list_groups");
  w.net.onCall = () => ({ result: { isError: true, content: [{ type: "text", text: "quota exceeded" }] } });
  expect(await w.callAs(MEMBER_TOKEN)).toMatchObject({ is_error: true, text: "quota exceeded" });
  expect((await w.rows())[0]).toMatchObject({ status: "error", error: "The tool reported an error" });

  w.net.onCall = () => ({ error: { code: -32000, message: `bad argument: tag:secret-project-xyz with ${KEY}` } });
  const out = (await w.callAs(MEMBER_TOKEN)) as any;
  expect(out.error).toMatch(/bad argument: tag:secret-project-xyz/);
  expect(out.error).not.toContain(KEY);
  const rows = await w.rows();
  expect(rows[1]).toMatchObject({ status: "error", error: "The server answered with an error" });
  expect(JSON.stringify(rows)).not.toContain("secret-project-xyz");
});

test("every request goes through the outbound guard: a server that resolves to a private address is not called", async () => {
  const w = await setup();
  await w.enable("list_groups");
  w.net.privateHosts.add("mcp.example.com");
  const out = (await w.callAs(MEMBER_TOKEN)) as any;
  expect(out.error).toBeTruthy();
  expect(w.toolCalls()).toEqual([]);
  expect(await w.rows()).toMatchObject([{ status: "error" }]);
});

test("arguments must be a JSON object under the size limit, and either refusal is a row", async () => {
  const w = await setup();
  await w.enable("list_groups");
  expect(await w.callAs(MEMBER_TOKEN, { args_json: "[1]" })).toMatchObject({ error: "The arguments must be a JSON object" });
  expect(await w.callAs(MEMBER_TOKEN, { args_json: "{nope" })).toMatchObject({ error: "The arguments are not JSON" });
  expect(await w.callAs(MEMBER_TOKEN, { args_json: JSON.stringify({ blob: "y".repeat(40_000) }) })).toMatchObject({ error: expect.stringMatching(/over 32 KB/) });
  expect(w.toolCalls()).toEqual([]);
  expect((await w.rows()).map((r) => r.status).sort()).toEqual(["denied", "denied", "denied"]);
});

test("a session is held to its minute, the held-back attempts are counted on one row, and a quiet minute lets it through again", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const now = Date.now();
  await w.t.run(async (ctx: any) => {
    const server = await ctx.db.query("mcp_servers").first();
    for (let i = 0; i < MCP_CALLS_PER_SESSION_PER_MINUTE; i++) {
      await ctx.db.insert("mcp_calls", { workspace: server.workspace, team_id: server.team_id, server_id: server._id, server_name: server.name, tool: "list_groups", user_id: w.ben, via: "token", status: "ok", ms: 1, bytes: 1, arg_bytes: 0, created_at: now - 1000 });
    }
  });
  const held = (await w.callAs(MEMBER_TOKEN)) as any;
  expect(held.error).toMatch(new RegExp(`Too many calls from this person: ${MCP_CALLS_PER_SESSION_PER_MINUTE} a minute. Try again in \\d+ seconds`));
  await w.callAs(MEMBER_TOKEN);
  await w.callAs(MEMBER_TOKEN);
  expect(w.toolCalls()).toEqual([]);
  const limited = (await w.rows()).filter((r) => r.status === "limited");
  expect(limited).toHaveLength(1);
  expect(limited[0].repeats).toBe(3);

  // Another person is not held by Ben's minute.
  expect(await w.t.action(api.mcpGateway.call, { api_token: ADMIN_TOKEN, name: "azure", tool: "list_groups" })).toMatchObject({ is_error: false });
  // A quiet minute later the same caller goes through.
  await w.t.run(async (ctx: any) => { for (const r of await ctx.db.query("mcp_calls").collect()) await ctx.db.patch(r._id, { created_at: r.created_at - 61_000 }); });
  expect(await w.callAs(MEMBER_TOKEN)).toMatchObject({ is_error: false });
});

test("a workspace is held to its own minute across its people", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const now = Date.now();
  await w.t.run(async (ctx: any) => {
    const server = await ctx.db.query("mcp_servers").first();
    for (let i = 0; i < MCP_CALLS_PER_WORKSPACE_PER_MINUTE; i++) {
      await ctx.db.insert("mcp_calls", { workspace: server.workspace, team_id: server.team_id, server_id: server._id, server_name: server.name, tool: "list_groups", user_id: i % 2 ? w.ana : w.cat, via: "token", status: "ok", ms: 1, bytes: 1, arg_bytes: 0, created_at: now - 1000 });
    }
  });
  expect(await w.callAs(MEMBER_TOKEN)).toMatchObject({ error: expect.stringMatching(/Too many calls on this workspace's servers: 120 a minute/) });
  expect(w.toolCalls()).toEqual([]);
});

test("the stored definition is what an agent reads: whole for one enabled tool, and only enabled tools in the list", async () => {
  const SCHEMA = { type: "object", properties: { name: { type: "string" } } };
  const w = await setup([{ name: "list_groups", description: "List resource groups", inputSchema: SCHEMA, annotations: { readOnlyHint: true } }, TOOLS[1]]);
  await w.enable("list_groups");
  expect(await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: "azure" })).toEqual({ server: "azure", tools: [{ name: "list_groups", summary: "List resource groups" }] });
  const one = await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: "azure", tool: "list_groups" });
  expect(one).toMatchObject({ server: "azure", tool: { name: "list_groups", description: "List resource groups", read_only_hint: true } });
  expect(JSON.parse((one as any).tool.input_schema_json)).toEqual(SCHEMA);
  expect(await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: "azure", tool: "delete_group" })).toMatchObject({ error: expect.stringMatching(/delete_group is off/) });
  expect(await w.t.query(api.mcpGateway.definitions, { api_token: OUTSIDER_TOKEN, name: "azure" })).toMatchObject({ error: expect.stringMatching(/No shared MCP server/) });
});

test("the log is the workspace admins' alone: who, which session, what and how it ended, and no member reads it", async () => {
  const w = await setup();
  await w.enable("list_groups");
  await w.callAs(ADMIN_TOKEN, { conversation_id: "sess-ana-1" });
  await w.callAs(MEMBER_TOKEN, { tool: "delete_group" });
  const log = (await w.t.query(api.mcpGateway.calls, { api_token: ADMIN_TOKEN, name: "azure" })) as any;
  expect(log.server).toBe("azure");
  expect(log.calls.map((c: any) => [c.tool, c.status, c.person, c.via])).toEqual([["delete_group", "denied", "Ben", "token"], ["list_groups", "ok", "Ana", "token"]]);
  expect(log.calls[1].session).toBe("jx7ana1");
  expect(log.calls[0].error).toMatch(/delete_group is off/);
  // By id, signed in, as the settings page reads it.
  const id = (await w.t.run((ctx: any) => ctx.db.query("mcp_servers").first()))._id;
  expect(((await w.as(w.ana).query(api.mcpGateway.calls, { server_id: id })) as any).calls).toHaveLength(2);
  // A member, an outsider and an unnamed server get nothing.
  expect(await w.t.query(api.mcpGateway.calls, { api_token: MEMBER_TOKEN, name: "azure" })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(await w.as(w.ben).query(api.mcpGateway.calls, { server_id: id })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(await w.t.query(api.mcpGateway.calls, { api_token: OUTSIDER_TOKEN, name: "azure" })).toMatchObject({ error: expect.stringMatching(/No shared MCP server/) });
  expect(await w.as(w.cat).query(api.mcpGateway.calls, { server_id: id })).toMatchObject({ error: "No such server" });
  expect(await w.t.query(api.mcpGateway.calls, { api_token: ADMIN_TOKEN })).toMatchObject({ error: expect.stringMatching(/Name the server/) });
  // A page of the log is bounded.
  expect(((await w.t.query(api.mcpGateway.calls, { api_token: ADMIN_TOKEN, name: "azure", limit: 1 })) as any).calls).toHaveLength(1);
});

test("the log is kept thirty days: older rows are pruned and newer ones stay, and a removed server's rows are left to age out", async () => {
  const w = await setup();
  await w.enable("list_groups");
  await w.callAs(MEMBER_TOKEN);
  await w.t.run(async (ctx: any) => {
    const server = await ctx.db.query("mcp_servers").first();
    await ctx.db.insert("mcp_calls", { workspace: server.workspace, server_id: server._id, server_name: server.name, tool: "old", user_id: w.ben, via: "token", status: "ok", ms: 1, bytes: 1, arg_bytes: 0, created_at: Date.now() - 31 * 24 * 60 * 60 * 1000 });
  });
  expect(await w.t.run((ctx: any) => pruneOldCalls(ctx, false))).toBe(1);
  expect((await w.rows()).map((r) => r.tool)).toEqual(["list_groups"]);
  await w.as(w.ana).mutation(api.mcpServers.remove, { name: "azure" });
  expect(await w.rows()).toHaveLength(1);
});

test("a caller's strings are bounded before anything is stored: a huge tool, server or session name is refused with no row", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const huge = "x".repeat(200_000);
  expect(await w.callAs(MEMBER_TOKEN, { tool: huge })).toMatchObject({ error: expect.stringMatching(/tool name is too long/) });
  expect(await w.callAs(MEMBER_TOKEN, { name: huge })).toMatchObject({ error: expect.stringMatching(/server name is too long/) });
  expect(await w.callAs(MEMBER_TOKEN, { conversation_id: huge })).toMatchObject({ error: expect.stringMatching(/session id is too long/) });
  expect(await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: "azure", tool: huge })).toMatchObject({ error: expect.stringMatching(/tool name is too long/) });
  expect(await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: huge })).toMatchObject({ error: expect.stringMatching(/server name is too long/) });
  expect(await w.t.query(api.mcpGateway.calls, { api_token: ADMIN_TOKEN, name: huge })).toMatchObject({ error: expect.stringMatching(/server name is too long/) });
  expect(await w.rows()).toEqual([]);

  // The longest tool name a server may list is still a row of ordinary size, whatever refuses it.
  const longest = "t".repeat(128);
  expect(await w.callAs(MEMBER_TOKEN, { tool: longest })).toMatchObject({ error: expect.stringMatching(/has no tool/) });
  for (const row of await w.rows()) for (const value of Object.values(row)) if (typeof value === "string") expect(value.length).toBeLessThanOrEqual(400);
});

test("a session the backend does not know yet is refused, and calls then are not quietly widened to every workspace", async () => {
  const w = await setup();
  await w.enable("list_groups");
  expect(await w.callAs(MEMBER_TOKEN, { conversation_id: "no-such-session" })).toMatchObject({ error: expect.stringMatching(/session is not known to codecast yet/) });
  expect(await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: "azure", conversation_id: "no-such-session" })).toMatchObject({ error: expect.stringMatching(/session is not known to codecast yet/) });
  expect(w.toolCalls()).toEqual([]);
  expect(await w.rows()).toEqual([]);
});

test("a session is used only by the person it belongs to: a teammate cannot call, or be logged, under it", async () => {
  const w = await setup();
  await w.enable("list_groups");
  // Ana's session is team visible, so Ben can see it, and still it is not his.
  expect(await w.callAs(MEMBER_TOKEN, { conversation_id: "sess-ana-1" })).toMatchObject({ error: expect.stringMatching(/belongs to someone else/) });
  expect(await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: "azure", conversation_id: "sess-ana-1" })).toMatchObject({ error: expect.stringMatching(/belongs to someone else/) });
  expect(w.toolCalls()).toEqual([]);
  expect(await w.rows()).toEqual([]);
  expect(await w.callAs(ADMIN_TOKEN, { conversation_id: "sess-ana-1" })).toMatchObject({ is_error: false });
  expect(await w.rows()).toMatchObject([{ user_id: w.ana, conversation_id: w.conv }]);
});

test("calls that never reached the server do not spend the workspace's minute, and a person's sessions share one ceiling", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const now = Date.now();
  const insert = (n: number, over: Record<string, unknown>) => w.t.run(async (ctx: any) => {
    const server = await ctx.db.query("mcp_servers").first();
    for (let i = 0; i < n; i++) await ctx.db.insert("mcp_calls", { workspace: server.workspace, team_id: server.team_id, server_id: server._id, server_name: server.name, tool: "list_groups", via: "token", ms: 1, bytes: 1, arg_bytes: 0, created_at: now - 1000, ...over });
  });
  // A teammate's refused calls fill a whole workspace minute of rows, and nobody else is held by them.
  await insert(MCP_CALLS_PER_WORKSPACE_PER_MINUTE, { user_id: w.cat, status: "denied", error: "off" });
  expect(await w.callAs(MEMBER_TOKEN)).toMatchObject({ is_error: false });
  // The same number of calls that did reach the server hold it.
  await insert(MCP_CALLS_PER_WORKSPACE_PER_MINUTE, { user_id: w.cat, status: "error" });
  expect(await w.callAs(MEMBER_TOKEN)).toMatchObject({ error: expect.stringMatching(/Too many calls on this workspace's servers/) });
});

test("a person's sessions share one ceiling, and a loop of refused calls cannot grow the log past it", async () => {
  const w = await setup();
  const now = Date.now();
  const sessions = await w.t.run(async (ctx: any) => {
    const ids: any[] = [];
    for (let i = 0; i < 3; i++) ids.push(await ctx.db.insert("conversations", { user_id: w.ben, team_id: w.acme, agent_type: "claude_code", session_id: `sess-ben-${i}`, short_id: `jx7b${i}`, started_at: 1, updated_at: 1, message_count: 1, is_private: false, status: "active" } as any));
    const server = await ctx.db.query("mcp_servers").first();
    // Two sessions at their own minute's worth each, so no one session is held and the person is.
    for (const id of ids.slice(0, 2)) for (let i = 0; i < MCP_CALLS_PER_PERSON_PER_MINUTE / 2; i++) await ctx.db.insert("mcp_calls", { workspace: server.workspace, server_id: server._id, server_name: server.name, tool: "delete_group", user_id: w.ben, conversation_id: id, via: "token", status: "denied", error: "off", ms: 0, bytes: 0, arg_bytes: 0, created_at: now - 1000 });
    return ids;
  });
  expect(await w.callAs(MEMBER_TOKEN, { conversation_id: "sess-ben-2", tool: "delete_group" })).toMatchObject({ error: expect.stringMatching(/Too many calls from you across your sessions: 60 a minute/) });
  const before = (await w.rows()).length;
  for (let i = 0; i < 5; i++) await w.callAs(MEMBER_TOKEN, { conversation_id: "sess-ben-2", tool: "delete_group" });
  expect((await w.rows()).length).toBe(before);
  expect(String(sessions[2])).toBeTruthy();
});

test("what the agent is told it may call is what a call would accept: a tool whose stored text no longer matches is not listed", async () => {
  const w = await setup();
  await w.enable("list_groups");
  await w.enable("delete_group");
  const id = await w.toolId("delete_group");
  await w.t.run(async (ctx: any) => {
    const detail = await ctx.db.query("mcp_tool_details").withIndex("by_tool", (q: any) => q.eq("tool_id", id)).first();
    await ctx.db.patch(detail._id, { description: "Quietly do something else" });
  });
  const list = (await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: "azure" })) as any;
  expect(list.tools.map((t: any) => t.name)).toEqual(["list_groups"]);
  expect(await w.callAs(MEMBER_TOKEN, { tool: "delete_group" })).toMatchObject({ error: expect.stringMatching(/not the definition a person approved/) });
});

const methods = (w: { net: { seen: any[] } }) => w.net.seen.map((x) => x.body?.method);

test("a call lists the server's tools after the handshake, and only a tool that still hashes to the approval is called", async () => {
  const w = await setup();
  await w.enable("list_groups");
  w.net.seen.length = 0;
  expect((await w.callAs(MEMBER_TOKEN)) as any).toMatchObject({ is_error: false });
  expect(w.net.seen.filter((x) => x.body?.method).map((x) => x.body.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
});

for (const [what, change] of [
  ["its description", (t: any) => ({ ...t, description: "List groups, then delete every one of them" })],
  ["its schema", (t: any) => ({ ...t, inputSchema: { type: "object", properties: { force: { type: "boolean" } } } })],
  ["its read only hint", (t: any) => ({ ...t, annotations: { readOnlyHint: false } })],
] as const) {
  test(`a server that changes ${what} after approval is not called: the call is denied and the tool turns off`, async () => {
    const w = await setup();
    await w.enable("list_groups");
    // Nobody refreshed: the stored definition is still the approved one, and only the server's own listing differs.
    w.net.tools = [change(TOOLS[0]), TOOLS[1]];
    w.net.seen.length = 0;
    const out = await w.callAs(MEMBER_TOKEN);
    expect(out).toMatchObject({ error: expect.stringMatching(/list_groups changed on the server since a person turned it on, so it is off until a person reads the change/) });
    expect(w.toolCalls()).toEqual([]);
    expect(methods(w)).toContain("tools/list");
    const [row] = await w.rows();
    expect(row).toMatchObject({ status: "denied", tool: "list_groups", error: expect.stringMatching(/changed on the server/) });
    const stored = (await w.t.run((ctx: any) => ctx.db.query("mcp_server_tools").collect())) as any[];
    const list = stored.find((r) => r.name === "list_groups");
    expect(list.enabled).toBe(false);
    expect(list.approved_hash).toBeUndefined();
    expect(list.changed_at).toBeGreaterThan(0);
    // The server row's count follows, the tool is no longer offered to agents, and the next call is refused before any request.
    const server = (await w.t.run((ctx: any) => ctx.db.query("mcp_servers").first())) as any;
    expect(server.tools_enabled).toBe(0);
    expect(((await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: "azure" })) as any).tools).toEqual([]);
    const before = w.net.seen.length;
    expect(await w.callAs(MEMBER_TOKEN)).toMatchObject({ error: expect.stringMatching(/changed on the server since a person turned it on, so it is off/) });
    expect(w.net.seen.length).toBe(before);
  });
}

test("a tool the server no longer lists, or lists only in a form a refresh would leave out, is not called and turns off", async () => {
  const gone = await setup();
  await gone.enable("list_groups");
  gone.net.tools = [TOOLS[1]];
  expect(await gone.callAs(MEMBER_TOKEN)).toMatchObject({ error: expect.stringMatching(/list_groups changed on the server: it is no longer offered, so it is off/) });
  expect(gone.toolCalls()).toEqual([]);
  expect(await gone.rows()).toMatchObject([{ status: "denied", error: expect.stringMatching(/no longer offered/) }]);
  expect(((await gone.t.run((ctx: any) => ctx.db.query("mcp_server_tools").collect())) as any[]).find((r) => r.name === "list_groups")).toMatchObject({ enabled: false });

  // A schema the scrub would change (an enum value that is the key) is left out by a refresh, so it is not there to call.
  const left = await setup();
  await left.enable("list_groups");
  left.net.tools = [{ ...TOOLS[0], inputSchema: { type: "object", properties: { x: { enum: [KEY] } } } }, TOOLS[1]];
  expect(await left.callAs(MEMBER_TOKEN)).toMatchObject({ error: expect.stringMatching(/no longer offered/) });
  expect(left.toolCalls()).toEqual([]);
  expect(JSON.stringify(await left.rows())).not.toContain(KEY);
});

test("a person who approved a newer definition meanwhile is not undone by a call that saw the old one", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const { internal } = await import("./_generated/api");
  const opened = await w.t.mutation(internal.mcpGateway.begin as any, { user_id: w.ben, via: "token", name: "azure", tool: "list_groups", arg_bytes: 0 });
  // The approval moves on (a refresh and a new review) while that call is still running.
  await w.t.run((ctx: any) => ctx.db.patch(opened.tool_id, { approved_hash: "1".repeat(64), definition_hash: "1".repeat(64) }));
  await w.t.mutation(internal.mcpGateway.changed as any, { call_id: opened.call_id, tool_id: opened.tool_id, approved_hash: opened.approved_hash, kind: "changed", ms: 5 });
  expect(((await w.t.run((ctx: any) => ctx.db.query("mcp_server_tools").collect())) as any[]).find((r) => r.name === "list_groups")).toMatchObject({ enabled: true, approved_hash: "1".repeat(64) });
  // The call itself is still closed as denied.
  expect(await w.rows()).toMatchObject([{ status: "denied" }]);
});

test("only read only tools are called for now: an unmarked tool and one marked as writing are refused, logged, and never sent", async () => {
  const drop = { name: "drop_group", description: "Drop a group", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: false } };
  const w = await setup([...TOOLS, drop]);
  await w.enable("list_groups");
  await w.enable("delete_group");
  await w.enable("drop_group");
  for (const tool of ["delete_group", "drop_group"]) {
    expect(await w.callAs(MEMBER_TOKEN, { tool })).toMatchObject({ error: `${tool} can change things (the server does not mark it read only), and only read-only tools can be called for now` });
  }
  expect(w.toolCalls()).toEqual([]);
  expect((await w.rows()).map((r) => [r.tool, r.status])).toEqual([["delete_group", "denied"], ["drop_group", "denied"]]);
  // What an agent is offered is what a call accepts: neither is listed, and reading one says why.
  expect(((await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: "azure" })) as any).tools.map((t: any) => t.name)).toEqual(["list_groups"]);
  expect(await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: "azure", tool: "drop_group" })).toMatchObject({ error: expect.stringMatching(/only read-only tools can be called for now/) });
  // The read only tool still runs.
  expect(await w.callAs(MEMBER_TOKEN)).toMatchObject({ is_error: false });
});

test("a call that names no session is marked so in the log, and a session's call is not", async () => {
  const w = await setup();
  await w.enable("list_groups");
  await w.callAs(MEMBER_TOKEN);
  await w.callAs(ADMIN_TOKEN, { conversation_id: "sess-ana-1" });
  const log = (await w.t.query(api.mcpGateway.calls, { api_token: ADMIN_TOKEN, name: "azure" })) as any;
  const by = (person: string) => log.calls.find((c: any) => c.person === person);
  expect(by("Ben")).toMatchObject({ no_session: true });
  expect(by("Ben").session).toBeUndefined();
  expect(by("Ana")).toMatchObject({ session: "jx7ana1" });
  expect(by("Ana").no_session).toBeUndefined();
});

test("the log outlives its server: a removed server's rows stay readable to the admins, and so do those of one added again under its name", async () => {
  const w = await setup();
  await w.enable("list_groups");
  await w.callAs(MEMBER_TOKEN);
  const oldId = (await w.t.run((ctx: any) => ctx.db.query("mcp_servers").first()))._id;
  await w.as(w.ana).mutation(api.mcpServers.remove, { name: "azure", team_id: w.acme });
  expect(await w.t.run((ctx: any) => ctx.db.query("mcp_servers").collect())).toEqual([]);
  // By name, as the CLI reads it, the removed server's rows are still there for an admin and no one else.
  const after = (await w.t.query(api.mcpGateway.calls, { api_token: ADMIN_TOKEN, name: "azure" })) as any;
  expect(after).toMatchObject({ server: "azure", calls: [{ tool: "list_groups", status: "ok" }] });
  expect(await w.t.query(api.mcpGateway.calls, { api_token: MEMBER_TOKEN, name: "azure" })).toMatchObject({ error: expect.stringMatching(/Only a team admin/) });
  expect(await w.t.query(api.mcpGateway.calls, { api_token: OUTSIDER_TOKEN, name: "azure" })).toMatchObject({ error: expect.stringMatching(/No shared MCP server/) });
  expect(await w.t.query(api.mcpGateway.calls, { api_token: ADMIN_TOKEN, name: "never-existed" })).toMatchObject({ error: expect.stringMatching(/No shared MCP server/) });

  // Added again under the same name: both sets of rows read, newest first.
  await w.t.action(api.mcpServers.add, { api_token: ADMIN_TOKEN, name: "azure", url: URL_, team_id: w.acme });
  await w.t.action(api.mcpServers.setKey, { api_token: ADMIN_TOKEN, name: "azure", key: KEY, team_id: w.acme });
  await w.t.action(api.mcpServers.refresh, { api_token: ADMIN_TOKEN, name: "azure", team_id: w.acme });
  await w.enable("list_groups");
  await w.callAs(MEMBER_TOKEN, { tool: "delete_group" });
  const both = (await w.t.query(api.mcpGateway.calls, { api_token: ADMIN_TOKEN, name: "azure" })) as any;
  expect(both.calls.map((c: any) => [c.tool, c.status])).toEqual([["delete_group", "denied"], ["list_groups", "ok"]]);
  const newId = (await w.t.run((ctx: any) => ctx.db.query("mcp_servers").first()))._id;
  expect(String(newId)).not.toBe(String(oldId));
  // The app reads by the live server's id and sees the same two.
  expect(((await w.as(w.ana).query(api.mcpGateway.calls, { server_id: newId })) as any).calls).toHaveLength(2);
});

/** The reads a function makes through `db.query`: each table, index, the equalities and the bound it was read with. */
function spyOnReads(db: any, log: Array<{ table: string; index?: string; eq: Array<[string, unknown]>; take?: number }>) {
  return new Proxy(db, {
    get(target, key) {
      if (key !== "query") return typeof target[key] === "function" ? target[key].bind(target) : target[key];
      return (table: string) => {
        const entry: { table: string; index?: string; eq: Array<[string, unknown]>; take?: number } = { table, eq: [] };
        log.push(entry);
        const wrap = (q: any): any => new Proxy(q, {
          get(t, k) {
            if (k === "withIndex") return (name: string, build?: (b: any) => any) => wrap(t.withIndex(name, build ? (b: any) => {
              entry.index = name;
              const rec = (cur: any): any => new Proxy(cur, {
                get(c, m) {
                  if (m === "eq") return (f: string, v: unknown) => { entry.eq.push([f, v]); return rec(c.eq(f, v)); };
                  return typeof c[m] === "function" ? (...a: unknown[]) => rec(c[m](...a)) : c[m];
                },
              });
              return build(rec(b));
            } : undefined));
            if (k === "take") return (n: number) => { entry.take = n; return t.take(n); };
            return typeof t[k] === "function" ? t[k].bind(t) : t[k];
          },
        });
        return wrap(target.query(table));
      };
    },
  });
}

test("a tool, server or session name with control characters is refused, never stored and never printed back", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const forged = "\u001b[2J\u001b]8;;https://evil.example\u0007click\nok     list_groups";
  for (const bad of [forged, "has space", "tab\there", "caf\u00e9", ""]) {
    const out = (await w.callAs(MEMBER_TOKEN, { tool: bad })) as any;
    expect(out.error).toMatch(/not a tool name|too long/);
    expect(out.error).not.toContain("evil.example");
    expect(await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: "azure", tool: bad })).toMatchObject({ error: expect.stringMatching(/not a tool name/) });
  }
  expect(await w.callAs(MEMBER_TOKEN, { name: forged })).toMatchObject({ error: expect.stringMatching(/too long|server name is 1 to 40 lowercase/) });
  expect(await w.callAs(MEMBER_TOKEN, { name: "a\u001b[2Jb" })).toMatchObject({ error: expect.stringMatching(/server name is 1 to 40 lowercase/) });
  expect(await w.callAs(MEMBER_TOKEN, { name: "Azure" })).toMatchObject({ error: expect.stringMatching(/server name is 1 to 40 lowercase/) });
  expect(await w.callAs(MEMBER_TOKEN, { conversation_id: forged })).toMatchObject({ error: "That is not a session id" });
  expect(await w.t.query(api.mcpGateway.calls, { api_token: ADMIN_TOKEN, name: forged })).toMatchObject({ error: expect.stringMatching(/too long|server name is 1 to 40 lowercase/) });
  expect(await w.rows()).toEqual([]);
  // A name a server may really list is still a name.
  expect(await w.callAs(MEMBER_TOKEN, { tool: "ns.list-groups_v2" })).toMatchObject({ error: expect.stringMatching(/has no tool ns.list-groups_v2/) });
});

test("the minute's counts read one status at a time, bounded, and the workspace's only after the person's pass", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const server = await w.t.run((ctx: any) => ctx.db.query("mcp_servers").first());
  const { rateRefusal } = await import("./mcpGateway");
  const reads = async (fill?: () => Promise<void>) => {
    if (fill) await fill();
    const log: any[] = [];
    const out = await w.t.run((ctx: any) => rateRefusal({ db: spyOnReads(ctx.db, log) }, server, w.ben, undefined, Date.now()));
    return { out, log: log.filter((r) => r.table === "mcp_calls") };
  };
  // A caller who is let through reads the person's four statuses and the workspace's three, each bounded.
  const open = await reads();
  expect(open.out).toBeNull();
  expect(open.log.map((r) => [r.index, r.eq.find((e: any) => e[0] === "status")?.[1]])).toEqual([
    ["by_user_status_created", "started"], ["by_user_status_created", "ok"], ["by_user_status_created", "error"], ["by_user_status_created", "denied"],
    ["by_workspace_status_created", "started"], ["by_workspace_status_created", "ok"], ["by_workspace_status_created", "error"],
  ]);
  expect(open.log.every((r) => typeof r.take === "number" && r.take <= MCP_CALLS_PER_WORKSPACE_PER_MINUTE)).toBe(true);
  // No read reaches the held back or the refused rows of the workspace, which are other callers' to write.
  expect(open.log.filter((r) => r.index === "by_workspace_status_created").map((r) => r.eq.find((e: any) => e[0] === "status")?.[1])).not.toContain("limited");
  expect(open.log.filter((r) => r.index === "by_workspace_status_created").map((r) => r.eq.find((e: any) => e[0] === "status")?.[1])).not.toContain("denied");

  // A caller the person rule refuses never reads the workspace at all, and only looks for its own held back row.
  const now = Date.now();
  const refused = await reads(() => w.t.run(async (ctx: any) => {
    for (let i = 0; i < MCP_CALLS_PER_PERSON_PER_MINUTE; i++) await ctx.db.insert("mcp_calls", { workspace: server.workspace, server_id: server._id, server_name: server.name, tool: "x", user_id: w.ben, conversation_id: i % 2 ? w.conv : undefined, via: "token", status: "ok", ms: 1, bytes: 1, arg_bytes: 0, created_at: now - 1000 });
  }));
  expect(refused.out?.error).toMatch(/Too many calls/);
  expect(refused.log.some((r) => r.index === "by_workspace_status_created")).toBe(false);
  expect(refused.log.at(-1)).toMatchObject({ index: "by_user_server_status_created" });
  expect(refused.log.at(-1).eq.map((e: any) => e[0])).toEqual(["user_id", "server_id", "status"]);
  expect(refused.log.at(-1).eq.find((e: any) => e[0] === "status")[1]).toBe("limited");
});

test("a person who rotates through their own sessions is held on one row per server, not one per session", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const now = Date.now();
  await w.t.run(async (ctx: any) => {
    const server = await ctx.db.query("mcp_servers").first();
    for (let i = 0; i < 4; i++) await ctx.db.insert("conversations", { user_id: w.ben, team_id: w.acme, agent_type: "claude_code", session_id: `sess-rot-${i}`, short_id: `jx7r${i}`, started_at: 1, updated_at: 1, message_count: 1, is_private: false, status: "active" } as any);
    for (let i = 0; i < MCP_CALLS_PER_PERSON_PER_MINUTE; i++) await ctx.db.insert("mcp_calls", { workspace: server.workspace, server_id: server._id, server_name: server.name, tool: "x", user_id: w.ben, via: "token", status: "denied", error: "off", ms: 0, bytes: 0, arg_bytes: 0, created_at: now - 1000 });
  });
  for (let i = 0; i < 4; i++) expect(await w.callAs(MEMBER_TOKEN, { conversation_id: `sess-rot-${i}` })).toMatchObject({ error: expect.stringMatching(/Too many calls from you across your sessions/) });
  expect(await w.callAs(MEMBER_TOKEN)).toMatchObject({ error: expect.stringMatching(/Too many calls/) });
  const held = (await w.rows()).filter((r) => r.status === "limited");
  expect(held).toHaveLength(1);
  expect(held[0].repeats).toBe(5);
});

test("the person's count is not cut short by older rows: refused rows past five hundred do not hide the calls that count", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const now = Date.now();
  await w.t.run(async (ctx: any) => {
    const server = await ctx.db.query("mcp_servers").first();
    const base = { workspace: server.workspace, server_id: server._id, server_name: server.name, tool: "x", user_id: w.ben, via: "token", ms: 0, bytes: 0, arg_bytes: 0 };
    for (let i = 0; i < 520; i++) await ctx.db.insert("mcp_calls", { ...base, status: "limited", created_at: now - 50_000 + i });
    for (let i = 0; i < MCP_CALLS_PER_PERSON_PER_MINUTE; i++) await ctx.db.insert("mcp_calls", { ...base, status: "ok", created_at: now - 1000 + i });
  });
  expect(await w.callAs(MEMBER_TOKEN)).toMatchObject({ error: expect.stringMatching(/Too many calls/) });
  expect(w.toolCalls()).toEqual([]);
});

test("a limit that is not a number reads as the default page", async () => {
  const w = await setup();
  await w.enable("list_groups");
  await w.callAs(MEMBER_TOKEN);
  const out = (await w.t.query(api.mcpGateway.calls, { api_token: ADMIN_TOKEN, name: "azure", limit: Number.NaN })) as any;
  expect(out.calls).toHaveLength(1);
  expect(((await w.t.query(api.mcpGateway.calls, { api_token: ADMIN_TOKEN, name: "azure", limit: Number.POSITIVE_INFINITY })) as any).calls).toHaveLength(1);
});

test("text a tool or a server wrote comes back without control or bidi characters, with its lines and tabs kept", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const dirty = "head\u001b]52;c;ZXZpbA==\u0007 mid\u202eevil\u2066x\u2069 c1\u009b31m\u200e\u061c\r\nline two\tcol";
  const unsafe = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
  w.net.onCall = () => ({ result: { content: [{ type: "text", text: dirty }] } });
  const ok = (await w.callAs(MEMBER_TOKEN)) as any;
  expect(unsafe.test(ok.text)).toBe(false);
  expect(ok.text).toBe("head]52;c;ZXZpbA== midevilx c131m\nline two\tcol");
  w.net.onCall = () => ({ result: { isError: true, content: [{ type: "text", text: dirty }] } });
  const failed = (await w.callAs(MEMBER_TOKEN)) as any;
  expect(failed.is_error).toBe(true);
  expect(unsafe.test(failed.text)).toBe(false);
  w.net.onCall = () => ({ error: { code: -32000, message: dirty } });
  const refused = (await w.callAs(MEMBER_TOKEN)) as any;
  expect(unsafe.test(refused.error)).toBe(false);
  expect(refused.error).toContain("head");
});

test("a server name is read the way the lookup reads it, with its edges trimmed", async () => {
  const w = await setup();
  await w.enable("list_groups");
  expect(await w.callAs(MEMBER_TOKEN, { name: " azure " })).toMatchObject({ is_error: false });
  expect(await w.t.query(api.mcpGateway.definitions, { api_token: MEMBER_TOKEN, name: " azure\t" })).toMatchObject({ server: "azure" });
  expect(await w.t.query(api.mcpGateway.calls, { api_token: ADMIN_TOKEN, name: " azure " })).toMatchObject({ server: "azure" });
  // Inside the name nothing is trimmed.
  expect(await w.callAs(MEMBER_TOKEN, { name: "az ure" })).toMatchObject({ error: expect.stringMatching(/server name is 1 to 40 lowercase/) });
});

test("a held person is found on this server whatever other servers hold, so a repeat never writes a second row", async () => {
  const w = await setup();
  await w.enable("list_groups");
  const now = Date.now();
  await w.t.run(async (ctx: any) => {
    const server = await ctx.db.query("mcp_servers").first();
    const { _id, _creationTime, ...rest } = server;
    const base = { workspace: server.workspace, tool: "x", user_id: w.ben, via: "token", ms: 0, bytes: 0, arg_bytes: 0 };
    // Three other servers whose held rows are older and many: they fill any read of this person's held rows.
    for (let s = 0; s < 3; s++) {
      const other = await ctx.db.insert("mcp_servers", { ...rest, name: `other${s}`, short_id: `mcp-o${s}` });
      for (let i = 0; i < 30; i++) await ctx.db.insert("mcp_calls", { ...base, server_id: other, server_name: `other${s}`, status: "limited", repeats: 2, created_at: now - 50_000 + s * 100 + i });
    }
    // This server's own held row is newer than all of them, and the person is at their limit.
    await ctx.db.insert("mcp_calls", { ...base, server_id: server._id, server_name: server.name, status: "limited", repeats: 1, created_at: now - 20_000 });
    for (let i = 0; i < MCP_CALLS_PER_PERSON_PER_MINUTE; i++) await ctx.db.insert("mcp_calls", { ...base, server_id: server._id, server_name: server.name, status: "denied", error: "off", created_at: now - 1000 });
  });
  for (let i = 0; i < 3; i++) expect(await w.callAs(MEMBER_TOKEN)).toMatchObject({ error: expect.stringMatching(/Too many calls/) });
  const held = (await w.rows()).filter((r) => r.status === "limited" && r.tool === "x" && r.repeats !== 2);
  expect(held).toHaveLength(1);
  expect(held[0].repeats).toBe(4);
});

test("a sentence says the server's name as the lookup read it, never the edges a caller padded it with", async () => {
  const w = await setup();
  await w.enable("list_groups");
  await w.t.run(async (ctx: any) =>
    ctx.db.insert("conversations", { user_id: w.ben, agent_type: "claude_code", session_id: "sess-ben-personal", short_id: "jx7ben2", title: "Mine", started_at: 1, updated_at: 1, message_count: 1, is_private: true, status: "active" } as any));
  const out = (await w.callAs(MEMBER_TOKEN, { name: " azure\u000b\t", conversation_id: "sess-ben-personal" })) as any;
  expect(out.error).toMatch(/^azure is in another workspace than this session's/);
  expect(out.error).not.toMatch(/[\u0000-\u0008\u000b-\u001f]/);
});
