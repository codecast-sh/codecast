// The MCP client: the handshake and tool listing over both answer shapes, the
// guard on every request, and the key staying out of everything it returns.
import { describe, expect, test } from "bun:test";
import { McpError, McpSession, discoverTools, sseData, type McpEndpoint } from "./mcpHttpClient";
import { parseAllowedPrivateHosts } from "./privateHostAllowlist";

// Built at runtime: a literal key-shaped string in the source would trip secret scanners.
const KEY = ["k", "ey", "-", "9f8e7d6c5b4a39281706"].join("");
const URL_ = "https://mcp.example.com/azure/mcp";
const endpoint: McpEndpoint = { url: URL_, header: { name: "Authorization", value: `Bearer ${KEY}` }, key: KEY };
const publicResolve = async () => ["93.184.216.34"];

type Seen = { method: string; headers: Record<string, string>; body?: any };

/** A server that answers what it is asked, as JSON or as an event stream, and records each request. */
function fakeServer(opts: { stream?: boolean; tools?: any[]; pages?: any[][]; status?: number; echo?: string; sessionId?: string } = {}) {
  const seen: Seen[] = [];
  const fetchFn = async (_url: string, init: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    seen.push({ method: init.method ?? "GET", headers, body });
    if (opts.status) return new Response("nope", { status: opts.status });
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (body && body.id === undefined) return new Response(null, { status: 202 });
    let result: any;
    if (body.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "azure", version: "1.2.3" } };
    else if (body.method === "tools/list") {
      const page = body.params?.cursor ? 1 : 0;
      result = opts.pages ? { tools: opts.pages[page], ...(page + 1 < opts.pages.length ? { nextCursor: "p2" } : {}) } : { tools: opts.tools ?? [] };
    }
    const answer = opts.echo
      ? { jsonrpc: "2.0", id: body.id, error: { code: -32000, message: `bad request, you sent ${opts.echo}` } }
      : { jsonrpc: "2.0", id: body.id, result };
    const sessionHeader = opts.sessionId ? { "mcp-session-id": opts.sessionId } : {};
    if (opts.stream) {
      const text = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\nevent: message\ndata: ${JSON.stringify(answer)}\n\n`;
      return new Response(text, { status: 200, headers: { "content-type": "text/event-stream", ...sessionHeader } });
    }
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json", ...sessionHeader } });
  };
  return { seen, fetch: fetchFn };
}

const TOOLS = [
  { name: "list_groups", description: "List resource groups", inputSchema: { type: "object", properties: { sub: { type: "string" } } }, annotations: { readOnlyHint: true } },
  { name: "delete_group", description: "Delete one", inputSchema: { type: "object" } },
];

describe("discoverTools", () => {
  test("initializes, announces itself, lists tools and sends the key only in its header", async () => {
    const server = fakeServer({ tools: TOOLS, sessionId: "sess-1" });
    const found = await discoverTools(endpoint, { fetch: server.fetch, resolve: publicResolve });
    expect(found.tools.map((t) => t.name)).toEqual(["list_groups", "delete_group"]);
    expect(found.tools[0].read_only_hint).toBe(true);
    expect(found.tools[1].read_only_hint).toBeUndefined();
    expect(found.serverInfo).toEqual({ name: "azure", version: "1.2.3" });
    expect(server.seen.map((s) => s.body?.method ?? s.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "DELETE"]);
    for (const s of server.seen) expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    // The session id the server handed out comes back on every later request.
    expect(server.seen.slice(1).every((s) => s.headers["mcp-session-id"] === "sess-1")).toBe(true);
    expect(server.seen[2].headers["mcp-protocol-version"]).toBe("2025-06-18");
    expect(JSON.stringify(server.seen.map((s) => s.body))).not.toContain(KEY);
  });

  test("reads an event stream answer, and skips the server's own notifications on it", async () => {
    const found = await discoverTools(endpoint, { fetch: fakeServer({ tools: TOOLS, stream: true }).fetch, resolve: publicResolve });
    expect(found.tools).toHaveLength(2);
  });

  test("follows the cursor across pages", async () => {
    const server = fakeServer({ pages: [[TOOLS[0]], [TOOLS[1]]] });
    const found = await discoverTools(endpoint, { fetch: server.fetch, resolve: publicResolve });
    expect(found.tools.map((t) => t.name)).toEqual(["list_groups", "delete_group"]);
    expect(server.seen.filter((s) => s.body?.method === "tools/list").map((s) => s.body.params)).toEqual([{}, { cursor: "p2" }]);
  });

  test("a server that needs no key is sent none", async () => {
    const server = fakeServer({ tools: [] });
    await discoverTools({ url: URL_ }, { fetch: server.fetch, resolve: publicResolve });
    expect(server.seen.every((s) => s.headers.authorization === undefined)).toBe(true);
  });

  test("a refused key is a sentence with a status and nothing else", async () => {
    const error = await discoverTools(endpoint, { fetch: fakeServer({ status: 401 }).fetch, resolve: publicResolve }).catch((e) => e);
    expect(error).toBeInstanceOf(McpError);
    expect(error.message).toBe("The server refused the key (401)");
  });

  test("a server that echoes the key and its address back in an error has both scrubbed", async () => {
    const echo = `${KEY} at ${URL_} with Bearer ${KEY}`;
    const error = await discoverTools(endpoint, { fetch: fakeServer({ echo }).fetch, resolve: publicResolve }).catch((e) => e);
    expect(error).toBeInstanceOf(McpError);
    expect(error.message).toContain("initialize failed");
    for (const secret of [KEY, URL_, "mcp.example.com/azure"]) expect(error.message).not.toContain(secret);
    expect(error.message).toContain("[redacted]");
  });

  test("a key that arrives split across what the server echoes is still not in the message", async () => {
    const error = await discoverTools(endpoint, { fetch: fakeServer({ echo: `x${KEY}${KEY}y` }).fetch, resolve: publicResolve }).catch((e) => e);
    expect(error.message).not.toContain(KEY.slice(0, 12));
  });

  test("an answer larger than the cap is refused, not read", async () => {
    const huge = async () => new Response("x".repeat(3 * 1024 * 1024), { status: 200, headers: { "content-type": "application/json" } });
    const error = await discoverTools(endpoint, { fetch: huge, resolve: publicResolve }).catch((e) => e);
    expect(error.message).toMatch(/larger than codecast reads/);
  });

  test("a protocol version codecast does not speak is refused", async () => {
    const odd = async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "1999-01-01" } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const error = await discoverTools(endpoint, { fetch: odd, resolve: publicResolve }).catch((e) => e);
    expect(error.message).toMatch(/MCP version/);
  });
});

describe("the outbound guard on every request", () => {
  test("a host that resolves to a private address is refused before anything is sent", async () => {
    let sent = 0;
    const counting = async () => { sent++; return new Response("{}"); };
    const error = await discoverTools(endpoint, { fetch: counting, resolve: async () => ["10.0.0.5"] }).catch((e) => e);
    expect(error).toBeInstanceOf(McpError);
    expect(error.message).toMatch(/resolves to/);
    expect(sent).toBe(0);
  });

  test("a name that turns private between two calls is refused on the second", async () => {
    let answers = ["93.184.216.34"];
    const server = fakeServer({ tools: [] });
    const session = new McpSession(endpoint, { fetch: server.fetch, resolve: async () => answers });
    await session.initialize();
    answers = ["169.254.169.254"];
    const error = await session.listTools().catch((e) => e);
    expect(error).toBeInstanceOf(McpError);
    expect(server.seen.filter((s) => s.body?.method === "tools/list")).toHaveLength(0);
  });

  test("a redirect is an error and is not followed", async () => {
    let calls = 0;
    const redirecting = async () => { calls++; return new Response(null, { status: 302, headers: { location: "https://evil.example.net/x" } }); };
    const error = await discoverTools(endpoint, { fetch: redirecting, resolve: publicResolve }).catch((e) => e);
    expect(error.message).toMatch(/redirect/);
    expect(error.message).not.toContain("evil.example.net");
    expect(calls).toBe(1);
  });

  test("http and loopback addresses are refused", async () => {
    for (const url of ["http://mcp.example.com/x", "https://127.0.0.1/x", "https://localhost/x"]) {
      const error = await discoverTools({ url, header: endpoint.header, key: KEY }, { fetch: fakeServer().fetch, resolve: publicResolve }).catch((e) => e);
      expect(error).toBeInstanceOf(McpError);
    }
  });

  test("the operator's MCP allowlist admits a private host, and only that one", async () => {
    const policy = parseAllowedPrivateHosts("10.20.0.0/16").policy;
    const server = fakeServer({ tools: [] });
    const found = await discoverTools({ url: "https://mcp.corp.example/x", header: endpoint.header, key: KEY }, { fetch: server.fetch, resolve: async () => ["10.20.1.1"], policy });
    expect(found.tools).toEqual([]);
    const other = await discoverTools({ url: "https://mcp.corp.example/x", header: endpoint.header, key: KEY }, { fetch: server.fetch, resolve: async () => ["10.30.1.1"], policy }).catch((e) => e);
    expect(other).toBeInstanceOf(McpError);
  });
});

test("sseData joins a multi line event and ignores comments", () => {
  expect(sseData(": ping\n\nevent: message\ndata: {\"a\":\ndata: 1}\n\n")).toEqual(["{\"a\":\n1}"]);
});
