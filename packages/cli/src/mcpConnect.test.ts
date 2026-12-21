// `cast mcp connect`: a scripted stdio session against a fake gateway, then the
// same session over HTTP against a fake backend, then as a real process.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { McpCallResult } from "@codecast/shared/contracts/mcpGateway";
import { apiError } from "./castApi.js";
import { Command } from "commander";
import { MAX_LINE_CHARS, describeGatewayFailure, serveMcpConnect, type McpGateway } from "./mcpConnect.js";
import { gatewayOver, lazyWhere, onceFound, standInDeps } from "./mcpConnectRun.js";
import { registerMcpGatewayCommands } from "./mcpGatewayCommand.js";
import { clearWorkspaceCache } from "./resolveWorkspace.js";

const SCHEMA = { type: "object", properties: { top: { type: "number" } } };
const answer = (over: Partial<McpCallResult> = {}): McpCallResult => ({ text: "rg-one\nrg-two", is_error: false, truncated: false, bytes: 13, ms: 40, ...over });

/** What a fake gateway holds: one tool that is on, with its stored definition. */
function fakeGateway(over: Partial<McpGateway> = {}): McpGateway & { calls: Array<{ tool: string; args: Record<string, unknown> }> } {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  return {
    calls,
    describe: async (tool) =>
      tool
        ? { tool: { name: tool, description: "List resource groups", input_schema_json: JSON.stringify(SCHEMA), read_only_hint: true } }
        : { tools: [{ name: "list_groups", summary: "List resource groups" }] },
    call: async (tool, args) => {
      calls.push({ tool, args });
      return answer();
    },
    ...over,
  };
}

/** Send the lines, end the input, and read back what the server wrote to stdout and stderr. */
async function session(gateway: McpGateway, lines: Array<object | string>) {
  const input = new PassThrough();
  const output = new PassThrough();
  const log: string[] = [];
  let out = "";
  output.on("data", (c) => (out += c));
  const done = serveMcpConnect("azure", gateway, { input, output, log: (l) => log.push(l) }, { version: "9.9.9" });
  for (const l of lines) input.write(`${typeof l === "string" ? l : JSON.stringify(l)}\n`);
  input.end();
  await done;
  const replies = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  // Requests run at once and are answered as each finishes: when every reply has its own numeric id, read them in id order.
  const ids = replies.map((r) => r.id);
  if (ids.every((id) => typeof id === "number") && new Set(ids).size === ids.length) replies.sort((x, y) => x.id - y.id);
  return { out, replies, log };
}
const rpc = (id: number, method: string, params?: object) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

describe("the protocol", () => {
  test("initialize, the initialized notification, tools/list and a call that works", async () => {
    const gw = fakeGateway();
    const { replies, out } = await session(gw, [
      rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "agent", version: "1" } }),
      { jsonrpc: "2.0", method: "notifications/initialized" },
      rpc(2, "tools/list"),
      rpc(3, "tools/call", { name: "list_groups", arguments: { top: 5 } }),
    ]);
    // One reply per request, none for the notification, and every line of stdout is JSON-RPC.
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3]);
    for (const l of out.split("\n").filter(Boolean)) expect(JSON.parse(l).jsonrpc).toBe("2.0");
    expect(replies[0].result).toMatchObject({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "codecast-azure", version: "9.9.9" } });
    expect(replies[1].result.tools).toEqual([{ name: "list_groups", description: "List resource groups", inputSchema: SCHEMA }]);
    expect(replies[2].result).toEqual({ content: [{ type: "text", text: "rg-one\nrg-two" }], isError: false });
    expect(gw.calls).toEqual([{ tool: "list_groups", args: { top: 5 } }]);
  });

  test("a protocol revision it does not know is answered with the one it speaks, and one that needs batches with the one before it", async () => {
    // 2025-03-26 asks a server to accept JSON-RPC batches, which this does not. A client that asks for it may not know 2025-06-18.
    const { replies } = await session(fakeGateway(), [rpc(1, "initialize", { protocolVersion: "1999-01-01" }), rpc(2, "initialize", { protocolVersion: "2025-03-26" }), rpc(3, "initialize", { protocolVersion: "2025-06-18" }), rpc(4, "initialize", { protocolVersion: "2024-11-05" })]);
    expect(replies.map((r) => r.result.protocolVersion)).toEqual(["2025-06-18", "2024-11-05", "2025-06-18", "2024-11-05"]);
  });

  test("a batch is refused whole, once", async () => {
    const { replies } = await session(fakeGateway(), [`[${JSON.stringify(rpc(1, "ping"))},${JSON.stringify(rpc(2, "ping"))}]`]);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ id: null, error: { code: -32600 } });
  });

  test("a response from the client is not a request and gets no reply", async () => {
    const { out } = await session(fakeGateway(), [{ jsonrpc: "2.0", id: 7, result: {} }, { jsonrpc: "2.0", id: 8, error: { code: -1, message: "no" } }, { jsonrpc: "2.0", id: "x", result: { roots: [] } }]);
    expect(out).toBe("");
  });

  test("an id that is not a string or a number is refused under a null id, never echoed and never taken for a notification", async () => {
    const { replies } = await session(fakeGateway(), [
      { jsonrpc: "2.0", id: null, method: "ping" },
      { jsonrpc: "2.0", id: { a: 1 }, method: "ping" },
      { jsonrpc: "2.0", id: true, method: "ping" },
      { jsonrpc: "2.0", id: [1], method: "ping" },
      { jsonrpc: "2.0", id: "s", method: "ping" },
      { jsonrpc: "2.0", id: 0, method: "ping" },
    ]);
    expect(replies.slice(0, 4).every((r) => r.id === null && r.error.code === -32600)).toBe(true);
    expect(replies.slice(4)).toEqual([{ jsonrpc: "2.0", id: "s", result: {} }, { jsonrpc: "2.0", id: 0, result: {} }]);
  });

  test("a method that is not a string, or no method at all, is an invalid request", async () => {
    const { replies } = await session(fakeGateway(), [{ jsonrpc: "2.0", id: 3, method: 5 }, { jsonrpc: "2.0", id: 4 }, {}]);
    expect(replies.map((r) => [r.id, r.error.code])).toEqual([[3, -32600], [4, -32600], [null, -32600]]);
  });

  test("a slow call does not hold back the request behind it, and the end of input waits for it", async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const gw = fakeGateway({ call: async () => (await slow, answer()) });
    const input = new PassThrough();
    const output = new PassThrough();
    const seenIds: Array<number | string> = [];
    output.on("data", (c) => {
      for (const l of String(c).split("\n").filter(Boolean)) seenIds.push(JSON.parse(l).id);
    });
    const done = serveMcpConnect("azure", gw, { input, output, log: () => {} }, { version: "1" });
    input.write(`${JSON.stringify(rpc(1, "tools/call", { name: "list_groups" }))}\n${JSON.stringify(rpc(2, "ping"))}\n`);
    await new Promise((r) => setTimeout(r, 50));
    // The ping is answered while the call is still running.
    expect(seenIds).toEqual([2]);
    input.end();
    release();
    await done;
    expect(seenIds).toEqual([2, 1]);
  });

  test("a call the gateway refuses is a tool error, and the session goes on", async () => {
    const gw = fakeGateway({ call: async () => answer({ text: "delete_group is off: a person turns it on in the app", is_error: true }) });
    const { replies } = await session(gw, [rpc(1, "tools/call", { name: "delete_group", arguments: {} }), rpc(2, "ping")]);
    expect(replies[0].result).toEqual({ content: [{ type: "text", text: "delete_group is off: a person turns it on in the app" }], isError: true });
    expect(replies[1]).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
  });

  test("a gateway that throws is a tool error that says what to do, never a crash", async () => {
    const gw = fakeGateway({ call: async () => Promise.reject(apiError("Unauthorized", 401)) });
    const real = fakeGateway({ call: async () => Promise.reject(apiError("Unauthorized: sign in, or run `cast auth` on this machine", 200)) });
    expect((await session(real, [rpc(1, "tools/call", { name: "list_groups" })])).replies[0].result.content[0].text).toContain("has expired or was removed");
    const { replies, log } = await session(gw, [rpc(1, "tools/call", { name: "list_groups" }), rpc(2, "tools/list")]);
    expect(replies[0].result.isError).toBe(true);
    expect(replies[0].result.content[0].text).toContain("cast auth");
    expect(replies[1].id).toBe(2);
    expect(log.join("\n")).toContain("call list_groups failed");
  });

  test("no network and a backend fault each name their own next step", () => {
    expect(describeGatewayFailure("azure", new TypeError("fetch failed"))).toMatch(/could not be reached.*network/s);
    expect(describeGatewayFailure("azure", apiError("API error (502) on /cli/mcp/call", 502))).toMatch(/busy or down.*again in a minute/);
    expect(describeGatewayFailure("azure", apiError("Not found", 404))).toMatch(/did not run the call on azure/);
    expect(describeGatewayFailure("azure", apiError("Too many calls from this session", 400))).toContain("Too many calls from this session");
  });

  test("a method it does not serve is method-not-found, and the ones a server starts itself never pass", async () => {
    const { replies } = await session(fakeGateway(), [rpc(1, "resources/list"), rpc(2, "sampling/createMessage", {}), rpc(3, "elicitation/create", {})]);
    for (const r of replies) expect(r.error.code).toBe(-32601);
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3]);
  });

  test("a notification gets no reply, whatever its method", async () => {
    const gw = fakeGateway();
    const { out } = await session(gw, [{ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, { jsonrpc: "2.0", method: "tools/call", params: { name: "list_groups" } }]);
    expect(out).toBe("");
    expect(gw.calls).toEqual([]);
  });

  test("a line that is not a request is answered once and the session goes on", async () => {
    const { replies } = await session(fakeGateway(), ["{not json", "[1]", rpc(5, "ping")]);
    expect(replies[0].error.code).toBe(-32700);
    expect(replies[1].error.code).toBe(-32600);
    expect(replies[2]).toEqual({ jsonrpc: "2.0", id: 5, result: {} });
  });

  test("tools/call checks its own parameters", async () => {
    const { replies } = await session(fakeGateway(), [rpc(1, "tools/call", {}), rpc(2, "tools/call", { name: "list_groups", arguments: [1] })]);
    expect(replies.map((r) => r.error.code)).toEqual([-32602, -32602]);
  });

  test("a tool whose definition cannot be read is still listed, with an open schema", async () => {
    const gw = fakeGateway({ describe: async (tool) => (tool ? Promise.reject(new Error("boom")) : { tools: [{ name: "list_groups", summary: "List groups" }] }) });
    const { replies, log } = await session(gw, [rpc(1, "tools/list")]);
    expect(replies[0].result.tools).toEqual([{ name: "list_groups", description: "List groups", inputSchema: { type: "object" } }]);
    expect(log.join("\n")).toContain("definition of list_groups not read");
  });

  test("listing fails as a JSON-RPC error when the gateway cannot be asked at all, and says why", async () => {
    const gw = fakeGateway({ describe: async () => Promise.reject(apiError("Unauthorized", 401)) });
    const { replies } = await session(gw, [rpc(1, "tools/list")]);
    expect(replies[0].error.code).toBe(-32603);
    expect(replies[0].error.message).toContain("cast auth");
  });

  test("a cut answer says so, and a request split across chunks is read whole", async () => {
    const gw = fakeGateway({ call: async () => answer({ text: "partial", truncated: true, bytes: 90_000 }) });
    const input = new PassThrough();
    const output = new PassThrough();
    let out = "";
    output.on("data", (c) => (out += c));
    const done = serveMcpConnect("azure", gw, { input, output, log: () => {} }, { version: "1" });
    const line = JSON.stringify(rpc(1, "tools/call", { name: "list_groups" }));
    input.write(line.slice(0, 10));
    input.write(`${line.slice(10)}\n`);
    input.end();
    await done;
    expect(JSON.parse(out).result.content[0].text).toBe("partial\n(the answer was cut: it was 90000 bytes)");
  });
});

describe("over HTTP, through the routes cast mcp call uses", () => {
  type Seen = { path: string; body: any };
  const seen: Seen[] = [];
  let mode: "ok" | "refuse" | "expired" | "expired401" | "fault" = "ok";
  let server: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json()) as any;
        seen.push({ path: url.pathname, body: structuredClone(body) });
        // The shape the real routes use: a 200 whose error says to sign in (convex/mcpGateway.ts UNAUTHORIZED, lib/cliRoute.ts).
        if (mode === "expired") return Response.json({ error: "Unauthorized: sign in, or run `cast auth` on this machine" });
        if (mode === "expired401") return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (mode === "fault") return new Response("<html>bad gateway</html>", { status: 502 });
        if (url.pathname === "/cli/mcp/describe") {
          return Response.json(body.tool ? { server: "azure", tool: { name: body.tool, description: "d", input_schema_json: JSON.stringify(SCHEMA) } } : { server: "azure", tools: [{ name: "list_groups" }] });
        }
        if (mode === "refuse") return Response.json({ error: "delete_group is off: a person turns it on in the app" }, { status: 400 });
        return Response.json(answer());
      },
    });
  });
  afterAll(() => server.stop(true));
  const deps = () => ({ getCliEndpoint: () => ({ siteUrl: `http://127.0.0.1:${server.port}`, apiToken: "tok-test" }), detectCurrentSessionId: () => "sess1" });

  test("a list and a call post the server, the session and the workspace, and the answer comes back whole", async () => {
    mode = "ok";
    seen.length = 0;
    const gw = gatewayOver(deps(), "azure", async () => ({ team_id: "team1" }));
    const { replies } = await session(gw, [rpc(1, "tools/list"), rpc(2, "tools/call", { name: "list_groups", arguments: { top: 2 } })]);
    expect(replies[0].result.tools[0].name).toBe("list_groups");
    expect(replies[1].result).toEqual({ content: [{ type: "text", text: "rg-one\nrg-two" }], isError: false });
    expect(seen.map((s) => s.path).sort()).toEqual(["/cli/mcp/call", "/cli/mcp/describe", "/cli/mcp/describe"]);
    expect(seen.find((s) => s.path === "/cli/mcp/call")?.body).toMatchObject({ name: "azure", tool: "list_groups", args_json: JSON.stringify({ top: 2 }), conversation_id: "sess1", team_id: "team1" });
  });

  test("a refusal the backend sends is a tool error carrying its sentence", async () => {
    mode = "refuse";
    const { replies } = await session(gatewayOver(deps(), "azure", async () => ({})), [rpc(1, "tools/call", { name: "delete_group", arguments: {} }), rpc(2, "ping")]);
    expect(replies[0].result).toEqual({ content: [{ type: "text", text: expect.stringContaining("delete_group is off: a person turns it on in the app") }], isError: true });
    expect(replies[1].id).toBe(2);
  });

  test("an expired sign-in, a backend fault and no network each come back as a tool error", async () => {
    mode = "expired";
    let r = await session(gatewayOver(deps(), "azure", async () => ({})), [rpc(1, "tools/call", { name: "list_groups" })]);
    expect(r.replies[0].result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("has expired or was removed") }] });
    mode = "expired401";
    r = await session(gatewayOver(deps(), "azure", async () => ({})), [rpc(1, "tools/call", { name: "list_groups" })]);
    expect(r.replies[0].result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("has expired or was removed") }] });
    mode = "fault";
    r = await session(gatewayOver(deps(), "azure", async () => ({})), [rpc(1, "tools/call", { name: "list_groups" })]);
    expect(r.replies[0].result.isError).toBe(true);
    const dead = { getCliEndpoint: () => ({ siteUrl: "http://127.0.0.1:1", apiToken: "t" }), detectCurrentSessionId: () => null };
    r = await session(gatewayOver(dead, "azure", async () => ({})), [rpc(1, "tools/call", { name: "list_groups" })]);
    expect(r.replies[0].result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("could not be reached") }] });
  });
});

describe("as a process", () => {
  let dir: string;
  let server: ReturnType<typeof Bun.serve>;
  const seen: Array<{ path: string; body: any }> = [];
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-connect-"));
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        seen.push({ path: url.pathname, body: await req.json() });
        return Response.json(url.pathname.endsWith("/call") ? answer() : { server: "azure", tools: [{ name: "list_groups" }] });
      },
    });
  });
  afterAll(() => {
    server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function run(env: Record<string, string>, requests: object[], extra: string[] = []): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(import.meta.dir, "index.ts"), "mcp", "connect", "azure", ...extra], { env: { ...process.env, CODECAST_SESSION_ID: "", CODECAST_MANAGED_SESSION: "", CODECAST_TASK_ID: "", CODECAST_PLAN_ID: "", CLAUDE_CODE_SESSION_ID: "sess-test", ...env }, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.on("close", (code) => resolve({ stdout, stderr, code }));
      child.stdin.end(`${requests.map((r) => JSON.stringify(r)).join("\n")}\n`);
    });
  }

  test("signed in, the agent config holds nothing: stdout is JSON-RPC and the call carries this machine's token", async () => {
    // A key this test made up: it is not any real token.
    const token = `tok-${crypto.randomUUID()}`;
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auth_token: token, convex_url: `http://127.0.0.1:${server.port}` }));
    const r = await run({ CODECAST_DIR: dir }, [rpc(1, "initialize", { protocolVersion: "2025-06-18" }), rpc(2, "tools/call", { name: "list_groups", arguments: {} })]);
    expect(r.code).toBe(0);
    const lines = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.map((l) => l.id)).toEqual([1, 2]);
    expect(lines[1].result.isError).toBe(false);
    // The command starts nothing beside it: the one request this machine made is the call.
    expect(seen.map((s) => s.path)).toEqual(["/cli/mcp/call"]);
    expect(seen[0].body.api_token).toBe(token);
    expect(r.stdout).not.toContain(token);
    // The session the agent's env names rides along, end to end: the backend logs, limits and scopes the call under it.
    expect(seen[0].body.conversation_id).toBe("sess-test");
  }, 60_000);

  test("with a task bound in the env, the stand-in still posts only what the agent asked", async () => {
    const token = `tok-${crypto.randomUUID()}`;
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auth_token: token, convex_url: `http://127.0.0.1:${server.port}` }));
    seen.length = 0;
    const r = await run({ CODECAST_DIR: dir, CODECAST_TASK_ID: "ct-1", CODECAST_PLAN_ID: "pl-1" }, [rpc(1, "tools/call", { name: "list_groups", arguments: {} })]);
    expect(r.code).toBe(0);
    expect(seen.map((s) => s.path)).toEqual(["/cli/mcp/call"]);
  }, 60_000);

  test("signed out, it still answers, and the call says to run cast auth", async () => {
    const empty = fs.mkdtempSync(path.join(dir, "empty-"));
    const r = await run({ CODECAST_DIR: empty }, [rpc(1, "tools/call", { name: "list_groups", arguments: {} })]);
    expect(r.code).toBe(0);
    const reply = JSON.parse(r.stdout.trim());
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("cast auth");
  }, 60_000);

  // The workspace flags used to be resolved before the first request, on deps that print and exit.
  const INIT_AND_CALL = [rpc(1, "initialize", { protocolVersion: "2025-06-18" }), rpc(2, "tools/call", { name: "list_groups", arguments: {} })];
  for (const flags of [["--personal"], ["--team", "foo"]]) {
    test(`${flags.join(" ")} signed out: initialize is answered and the call says to run cast auth`, async () => {
      const empty = fs.mkdtempSync(path.join(dir, "empty-"));
      const r = await run({ CODECAST_DIR: empty }, INIT_AND_CALL, flags);
      expect(r.code).toBe(0);
      const lines = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      expect(lines.map((l) => l.id)).toEqual([1, 2]);
      expect(lines[0].result.serverInfo.name).toBe("codecast-azure");
      expect(lines[1].result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("cast auth") }] });
    }, 60_000);

    test(`${flags.join(" ")} with the backend unreachable: initialize is answered and the call says to try again`, async () => {
      const down = fs.mkdtempSync(path.join(dir, "down-"));
      fs.writeFileSync(path.join(down, "config.json"), JSON.stringify({ auth_token: `tok-${crypto.randomUUID()}`, convex_url: "http://127.0.0.1:1" }));
      const r = await run({ CODECAST_DIR: down }, INIT_AND_CALL, flags);
      expect(r.code).toBe(0);
      const lines = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      expect(lines.map((l) => l.id)).toEqual([1, 2]);
      expect(lines[1].result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("could not be reached") }] });
    }, 60_000);
  }
});

describe("the workspace a flag names", () => {
    test("nothing is asked without a flag, and a name is resolved once and kept", async () => {
    // The roster is cached for the process: another file's roster must not answer here.
    clearWorkspaceCache();
    expect(await lazyWhere({ getCliEndpoint: () => ({ siteUrl: "http://x.test", apiToken: "t" }), detectCurrentSessionId: () => null }, {})()).toEqual({});
    let asked = 0;
    const server = Bun.serve({ port: 0, fetch: () => (asked++, Response.json({ teams: [{ _id: "team1", name: "Acme" }], user_id: "u1" })) });
    try {
      const real = { getCliEndpoint: () => ({ siteUrl: `http://127.0.0.1:${server.port}`, apiToken: "t" }), detectCurrentSessionId: () => null };
      const where = lazyWhere(real, { team: "Acme" });
      expect(await where()).toEqual({ team_id: "team1" });
      expect(await where()).toEqual({ team_id: "team1" });
      expect(asked).toBe(1);
      await expect(lazyWhere(real, { team: "nope" })()).rejects.toMatchObject({ status: 400 });
    } finally {
      server.stop(true);
    }
  });

  test("a machine signed in as someone else meanwhile is asked again, so a call never carries the old account's team", async () => {
    clearWorkspaceCache();
    let token = "first";
    let asked = 0;
    const server = Bun.serve({ port: 0, fetch: () => (asked++, Response.json({ teams: [{ _id: token === "first" ? "team1" : "team2", name: "Acme" }], user_id: token })) });
    try {
      const where = lazyWhere({ getCliEndpoint: () => ({ siteUrl: `http://127.0.0.1:${server.port}`, apiToken: token }), detectCurrentSessionId: () => null }, { team: "Acme" });
      expect(await where()).toEqual({ team_id: "team1" });
      token = "second";
      expect(await where()).toEqual({ team_id: "team2" });
      expect(await where()).toEqual({ team_id: "team2" });
      expect(asked).toBe(2);
    } finally {
      server.stop(true);
      // And not left behind for the next file: the cache is the process's.
      clearWorkspaceCache();
    }
  });
});

test("standInDeps throws instead of exiting when there is no sign-in", () => {
  const prev = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-connect-none-"));
  try {
    expect(() => standInDeps(() => undefined).getCliEndpoint()).toThrow(/cast auth/);
  } finally {
    if (prev === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = prev;
  }
});

test("the preAction hook lets mcp connect through before the daemon autostart and the command log", () => {
  const index = fs.readFileSync(path.join(import.meta.dir, "index.ts"), "utf-8");
  expect(index).toMatch(/if \(cmdName === 'connect' && actionCommand\.parent\?\.name\(\) === 'mcp'\) return;\s*const internalCmds = \[/);
});

describe("what a client can send or leave hanging", () => {
  /** Raw writes: the lines of a client that sends no newline are the point. */
  async function raw(gateway: McpGateway, write: (send: (text: string) => void) => void) {
    const input = new PassThrough();
    const output = new PassThrough();
    let out = "";
    output.on("data", (c) => (out += c));
    const done = serveMcpConnect("azure", gateway, { input, output, log: () => {} }, { version: "1" });
    write((text) => input.write(text));
    input.end();
    await done;
    return out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }
  const ping = (id: number, pad = 0) => JSON.stringify({ jsonrpc: "2.0", id, method: "ping", params: { pad: "x".repeat(pad) } });

  test("a line past the cap is dropped up to its newline, answered once with a null id, and the session goes on", async () => {
    const gw = fakeGateway();
    const replies = await raw(gw, (send) => {
      // 3 MB in 100 KB chunks, no newline, then its end, then a request that must be read.
      for (let i = 0; i < 30; i++) send("y".repeat(100_000));
      send(`${"y".repeat(10)}\n${ping(7)}\n`);
    });
    expect(replies).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: expect.stringContaining("at most") } },
      { jsonrpc: "2.0", id: 7, result: {} },
    ]);
  });

  test("a line of exactly the cap is read, one character more is not, and an oversized line with no newline at all ends the session cleanly", async () => {
    const base = ping(1).length;
    const replies = await raw(fakeGateway(), (send) => send(`${ping(1, MAX_LINE_CHARS - base)}\n${ping(2, MAX_LINE_CHARS - base + 1)}\n${"z".repeat(MAX_LINE_CHARS + 5)}`));
    expect(replies.map((r) => [r.id, r.error?.code])).toEqual([[1, undefined], [null, -32600], [null, -32600]]);
  });

  test("a hung backend does not hold tools/list: the tools it could not read are listed as their summary, within the deadline", async () => {
    const hung = fakeGateway({
      describe: (tool) => (tool ? new Promise(() => {}) : Promise.resolve({ tools: [{ name: "a", summary: "A" }, { name: "b" }] })),
    });
    const input = new PassThrough();
    const output = new PassThrough();
    let out = "";
    output.on("data", (c) => (out += c));
    const started = Date.now();
    const done = serveMcpConnect("azure", hung, { input, output, log: () => {} }, { version: "1", listDeadlineMs: 150 });
    input.end(`${JSON.stringify(rpc(1, "tools/list"))}\n`);
    await done;
    expect(Date.now() - started).toBeLessThan(3000);
    expect(JSON.parse(out).result.tools).toEqual([
      { name: "a", description: "A", inputSchema: { type: "object" } },
      { name: "b", inputSchema: { type: "object" } },
    ]);
  });

  test("past the deadline the tools not yet asked are listed as their summary without being asked, so a hung backend gets one batch", async () => {
    let asked = 0;
    const names = Array.from({ length: 40 }, (_, i) => ({ name: `t${i}` }));
    const hung = fakeGateway({ describe: (tool) => (tool ? (asked++, new Promise(() => {})) : Promise.resolve({ tools: names })) });
    const input = new PassThrough();
    const output = new PassThrough();
    let out = "";
    output.on("data", (c) => (out += c));
    const done = serveMcpConnect("azure", hung, { input, output, log: () => {} }, { version: "1", listDeadlineMs: 150 });
    input.end(`${JSON.stringify(rpc(1, "tools/list"))}\n`);
    await done;
    expect(JSON.parse(out).result.tools).toHaveLength(40);
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThanOrEqual(8);
  });

  test("when even the list of tools hangs, tools/list is an error inside the deadline, not a wait", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let out = "";
    output.on("data", (c) => (out += c));
    const done = serveMcpConnect("azure", fakeGateway({ describe: () => new Promise(() => {}) }), { input, output, log: () => {} }, { version: "1", listDeadlineMs: 150 });
    input.end(`${JSON.stringify(rpc(1, "tools/list"))}\n`);
    await done;
    expect(JSON.parse(out).error.code).toBe(-32603);
  });

  test("a describe over HTTP stops at its own timeout and is not sent again", async () => {
    let asked = 0;
    const server = Bun.serve({ port: 0, fetch: (req) => (asked++, new Promise<Response>(() => void req)) });
    try {
      const gateway = gatewayOver({ getCliEndpoint: () => ({ siteUrl: `http://127.0.0.1:${server.port}`, apiToken: "t" }), detectCurrentSessionId: () => null }, "azure", async () => ({}), { describeTimeoutMs: 150 });
      const started = Date.now();
      await expect(gateway.describe("list_groups")).rejects.toThrow(/timed out/);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(asked).toBe(1);
    } finally {
      server.stop(true);
    }
  });
});

describe("which session a call belongs to", () => {
  test("mcp connect hands the stand-in the calling session from exact evidence, never detectCurrentSessionId's guess", async () => {
    let seen: string | undefined;
    const program = new Command();
    registerMcpGatewayCommands(program.command("mcp"), { getCliEndpoint: () => ({ siteUrl: "http://x.test", apiToken: "t" }), detectCurrentSessionId: () => "guessed-recent-file", flow: { callingSession: () => "exact-from-env" } }, {
      where: async () => ({}),
      ok: (r) => r as never,
      options: [],
      serve: async (_server, _scope, session) => void (seen = session()),
    });
    await program.parseAsync(["node", "cast", "mcp", "connect", "azure"]);
    expect(seen).toBe("exact-from-env");
  });

  test("with no exact evidence the call carries no session at all, not another one of the person's", async () => {
    let seen: string | undefined = "unset";
    const program = new Command();
    registerMcpGatewayCommands(program.command("mcp"), { getCliEndpoint: () => ({ siteUrl: "http://x.test", apiToken: "t" }), detectCurrentSessionId: () => "guessed-recent-file", flow: { callingSession: () => undefined } }, {
      where: async () => ({}),
      ok: (r) => r as never,
      options: [],
      serve: async (_server, _scope, session) => void (seen = session()),
    });
    await program.parseAsync(["node", "cast", "mcp", "connect", "azure"]);
    expect(seen).toBeUndefined();
  });

  test("a session once found is kept for the life of the process, and nothing found is looked for again", () => {
    let walks = 0;
    const found = onceFound(() => (walks++, "s1"));
    expect([found(), found(), found()]).toEqual(["s1", "s1", "s1"]);
    expect(walks).toBe(1);
    let later: string | undefined;
    const retry = onceFound(() => (walks++, later));
    expect(retry()).toBeUndefined();
    later = "s2";
    expect(retry()).toBe("s2");
    expect(retry()).toBe("s2");
    expect(walks).toBe(3);
  });
});
