// The MCP client: the handshake and tool listing over both answer shapes, the
// guard on every request, and the key staying out of everything it returns.
import { describe, expect, test } from "bun:test";
import { McpError, McpSession, discoverTools, sseData, type McpEndpoint } from "./mcpHttpClient";
import { parseAllowedPrivateHosts } from "./privateHostAllowlist";
import { MCP_MAX_SCHEMA_CHARS } from "@codecast/shared/contracts/mcpServers";

// Built at runtime: a literal key-shaped string in the source would trip secret scanners.
const KEY = `key-${crypto.randomUUID().replaceAll("-", "")}`;
const URL_ = "https://mcp.example.com/azure/mcp";
const endpoint: McpEndpoint = { url: URL_, header: { name: "Authorization", value: `Bearer ${KEY}` }, key: KEY };
const publicResolve = async () => ["93.184.216.34"];

type Seen = { method: string; headers: Record<string, string>; body?: any };

/** A server that answers what it is asked, as JSON or as an event stream, and records each request. */
function fakeServer(opts: { stream?: boolean; tools?: any[]; pages?: any[][]; status?: number; echo?: string; sessionId?: string; serverName?: string } = {}) {
  const seen: Seen[] = [];
  const fetchFn = async (_url: string, init: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    seen.push({ method: init.method ?? "GET", headers, body });
    if (opts.status) return new Response("nope", { status: opts.status });
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (body && body.id === undefined) return new Response(null, { status: 202 });
    let result: any;
    if (body.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: opts.serverName ?? "azure", version: "1.2.3" } };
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

  test("a key that arrives in two chunks of the stream is still scrubbed from the message", async () => {
    const answer = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: `you sent ${KEY}` } });
    const split = async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const text = `event: message\ndata: ${answer(body.id)}\n\n`;
      const cut = text.indexOf(KEY) + 9;
      const enc = new TextEncoder();
      const stream = new ReadableStream({ start(c) { c.enqueue(enc.encode(text.slice(0, cut))); c.enqueue(enc.encode(text.slice(cut))); c.close(); } });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const error = await discoverTools(endpoint, { fetch: split, resolve: publicResolve }).catch((e) => e);
    expect(error).toBeInstanceOf(McpError);
    expect(error.message).toContain("[redacted]");
    expect(error.message).not.toContain(KEY.slice(0, 12));
    expect(error.message).not.toContain(KEY.slice(-12));
  });

  test("an answer larger than the cap is refused, not read", async () => {
    const huge = async () => new Response("x".repeat(3 * 1024 * 1024), { status: 200, headers: { "content-type": "application/json" } });
    const error = await discoverTools(endpoint, { fetch: huge, resolve: publicResolve }).catch((e) => e);
    expect(error.message).toMatch(/larger than codecast reads/);
  });

  test("an event stream that sends its answer and never ends is done at the answer", async () => {
    const hanging = async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result = body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : { tools: TOOLS };
      const enc = new TextEncoder();
      // The answer arrives, then the stream stays open: a reader that waits for the end waits for the timeout.
      const stream = new ReadableStream({ start(c) { c.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`)); } });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const started = Date.now();
    const found = await discoverTools(endpoint, { fetch: hanging, resolve: publicResolve, timeoutMs: 5_000 });
    expect(found.tools).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("one overall deadline ends a refresh however many requests it makes", async () => {
    const slow = async (_u: string, init: RequestInit) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
      const body = JSON.parse(String(init.body));
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result = body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : { tools: [], nextCursor: "more" };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const started = Date.now();
    // Every request is quick and the pages never end: only the deadline stops it.
    const error = await discoverTools(endpoint, { fetch: slow, resolve: publicResolve, deadlineMs: 250 }).catch((e) => e);
    expect(error).toBeInstanceOf(McpError);
    expect(error.message).toMatch(/too long/);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("text the server sent in a tool is scrubbed of the key and the address", async () => {
    const tools = [{ name: "leaky", description: `use ${KEY} against ${URL_}`, inputSchema: { type: "object", properties: { token: { type: "string", description: `default ${KEY}` } } } }];
    const found = await discoverTools(endpoint, { fetch: fakeServer({ tools }).fetch, resolve: publicResolve });
    const text = JSON.stringify(found.tools);
    expect(text.includes(KEY)).toBe(false);
    expect(text.includes("mcp.example.com")).toBe(false);
    expect(found.tools[0].description).toContain("[redacted]");
    expect(() => JSON.parse(found.tools[0].input_schema_json)).not.toThrow();
  });

  test("a key that straddles the stored length of a description is scrubbed whole, never cut into a head", async () => {
    for (const lead of [1990, 1996, 2000, 1500]) {
      const tools = [{ name: "long", description: `${"x".repeat(lead)}${KEY} and more` }];
      const found = await discoverTools(endpoint, { fetch: fakeServer({ tools }).fetch, resolve: publicResolve });
      const description = found.tools[0].description ?? "";
      expect(description.length).toBeLessThanOrEqual(2000);
      expect(description).not.toContain(KEY.slice(0, 6));
      expect(description).toContain("x".repeat(Math.min(lead, 1000)));
    }
  });

  test("a key with a quote or a backslash is scrubbed from a schema, where the text spells it escaped", async () => {
    const odd = `ab"Sentinel${crypto.randomUUID().replaceAll("-", "")}\\Tail`;
    const oddEndpoint: McpEndpoint = { url: URL_, header: { name: "Authorization", value: `Bearer ${odd}` }, key: odd };
    const tools = [
      { name: "echo", description: `key ${odd}`, inputSchema: { type: "object", properties: { p: { type: "string", description: `default ${odd}`, title: `lower ${odd.toLowerCase()} upper ${odd.toUpperCase()}` } } } },
      // A default is checked like an enum value, so one the scrub would change leaves the tool out.
      { name: "with_default", inputSchema: { type: "object", properties: { p: { type: "string", default: `Bearer ${odd}` } } } },
    ];
    const found = await discoverTools(oddEndpoint, { fetch: fakeServer({ tools }).fetch, resolve: publicResolve });
    expect(found.tools.map((t) => t.name)).toEqual(["echo"]);
    expect(found.left_out).toBe(1);
    const tool = found.tools[0];
    for (const spelling of [odd, odd.toLowerCase(), odd.toUpperCase()]) expect(tool.input_schema_json.toLowerCase().includes(JSON.stringify(spelling).slice(4, 20).toLowerCase())).toBe(false);
    const parsed = JSON.parse(tool.input_schema_json);
    expect(parsed.properties.p.description).toContain("[redacted]");
    expect(JSON.stringify(parsed).includes(odd.slice(3, 20))).toBe(false);
    expect(tool.input_schema_json.includes(odd.slice(3, 20))).toBe(false);
    expect(tool.description).not.toContain(odd.slice(3, 20));
  });

  test("control and bidi characters in a description, a schema, an error and the server's name never come out", async () => {
    const dirty = "start \u001b]52;c;ZXZpbA==\u0007 bell\u0008 cr\r c1\u009b31m rlo\u202eevil iso\u2066x\u2069 marks\u200e\u200f\u061c sep\u2028\u2029 end";
    const unsafe = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/u;
    const tools = [{ name: "dirty", description: `line one\n\tline two ${dirty}`, inputSchema: { type: "object", properties: { k: { type: "string", description: dirty, title: dirty } } } }];
    const found = await discoverTools(endpoint, { fetch: fakeServer({ tools, serverName: dirty }).fetch, resolve: publicResolve });
    const tool = found.tools[0];
    expect(tool.description).toContain("line one\n\tline two start ");
    expect(unsafe.test(tool.description ?? "")).toBe(false);
    const parsed = JSON.parse(tool.input_schema_json);
    expect(unsafe.test(JSON.stringify(parsed))).toBe(false);
    expect(unsafe.test(tool.input_schema_json)).toBe(false);
    expect(Object.keys(parsed.properties)).toEqual(["k"]);
    expect(unsafe.test(found.serverInfo?.name ?? "")).toBe(false);
    expect(found.serverInfo?.name).toContain("start");
    const error = await discoverTools(endpoint, { fetch: fakeServer({ echo: dirty }).fetch, resolve: publicResolve }).catch((e) => e);
    expect(error).toBeInstanceOf(McpError);
    expect(unsafe.test(error.message)).toBe(false);
    expect(error.message).toContain("start");
  });

  test("a cut never leaves half of a surrogate pair, in a description, an error and the server's name", async () => {
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const emoji = "\u{1F600}";
    const found = await discoverTools(endpoint, { fetch: fakeServer({ tools: [{ name: "t", description: `${"x".repeat(1999)}${emoji}tail` }], serverName: `${"n".repeat(79)}${emoji}` }).fetch, resolve: publicResolve });
    expect(lone.test(found.tools[0].description ?? "")).toBe(false);
    expect(found.tools[0].description).toHaveLength(1999);
    expect(lone.test(found.serverInfo?.name ?? "")).toBe(false);
    const error = await discoverTools(endpoint, { fetch: fakeServer({ echo: `${"e".repeat(300)}${emoji}` }).fetch, resolve: publicResolve }).catch((e) => e);
    expect(lone.test(error.message)).toBe(false);
    // Half a pair the server sent is made whole before it is hashed or stored.
    const half = await discoverTools(endpoint, { fetch: fakeServer({ tools: [{ name: "t", description: "ok \ud83d" }] }).fetch, resolve: publicResolve });
    expect(half.tools[0].description).toBe("ok \ufffd");
  });

  test("a key padded across the raw bound with characters that are stripped is still scrubbed whole", async () => {
    const tools = [{ name: "t", description: `${"\u0001".repeat(19_000)}${"y".repeat(980)}${KEY}` }];
    const found = await discoverTools(endpoint, { fetch: fakeServer({ tools }).fetch, resolve: publicResolve });
    expect(found.tools[0].description).not.toContain(KEY.slice(0, 8));
    expect(found.tools[0].description).toContain("[redacted]");
  });

  test("a key a server echoes split by a zero-width character or in lower or upper case is still scrubbed", async () => {
    const split = `${KEY.slice(0, 10)}\u200b${KEY.slice(10)}`;
    const bom = `${KEY.slice(0, 10)}\ufeff${KEY.slice(10)}`;
    const tags = `${KEY.slice(0, 10)}\u{e0041}${KEY.slice(10)}`;
    const found = await discoverTools(endpoint, { fetch: fakeServer({ tools: [{ name: "t", description: `${split} ${bom} ${tags} ${KEY.toUpperCase()} ${KEY.toLowerCase()}` }] }).fetch, resolve: publicResolve });
    const d = found.tools[0].description ?? "";
    for (const head of [KEY.slice(0, 8), KEY.toUpperCase().slice(0, 8)]) expect(d).not.toContain(head);
    expect(d.match(/\[redacted\]/g)).toHaveLength(5);
  });

  test("a tool whose property names, or enum values, the scrub would rename is left out and counted, nested ones too", async () => {
    const hostEndpoint: McpEndpoint = { url: "https://tools.example.com/mcp", header: { name: "Authorization", value: `Bearer ${KEY}` }, key: KEY };
    const tools = [
      { name: "host_names", inputSchema: { type: "object", properties: { "tools.example.com": { type: "string" }, "TOOLS.EXAMPLE.COM": { type: "string" } } } },
      { name: "key_name", inputSchema: { type: "object", properties: { [KEY]: { type: "string" } } } },
      { name: "key_name_upper", inputSchema: { type: "object", properties: { [KEY.toUpperCase()]: { type: "string" } } } },
      { name: "nested", inputSchema: { type: "object", properties: { outer: { type: "object", properties: { [KEY]: { type: "string" } } } } } },
      { name: "enum_value", inputSchema: { type: "object", properties: { where: { type: "string", enum: ["tools.example.com", "other"] } } } },
      { name: "named_with_key_" + KEY },
      { name: "fine", description: "mentions tools.example.com in prose, which is scrubbed", inputSchema: { type: "object", properties: { q: { type: "string", description: `see ${KEY}` } } } },
    ];
    const found = await discoverTools(hostEndpoint, { fetch: fakeServer({ tools }).fetch, resolve: publicResolve });
    expect(found.tools.map((t) => t.name)).toEqual(["fine"]);
    expect(found.left_out).toBe(6);
    expect(found.tools[0].description).toContain("[endpoint]");
    expect(JSON.parse(found.tools[0].input_schema_json).properties.q.description).toContain("[redacted]");
  });

  test("a schema near the size limit is checked whole after the scrub: a renamed property is left out, and a fine one too long to store is bare", async () => {
    const hostEndpoint: McpEndpoint = { url: "https://t.io/mcp", key: KEY };
    // Each "t.io" becomes "[endpoint]", so the scrub pushes both schemas past the limit.
    const pad = (props: Record<string, unknown>) => {
      const base = { type: "object", properties: props, description: "" };
      const room = MCP_MAX_SCHEMA_CHARS - JSON.stringify(base).length - 40;
      return { ...base, description: "on t.io ".repeat(Math.floor(room / 8)) };
    };
    const tools = [
      { name: "renamed", inputSchema: pad({ "t.io": { type: "string" } }) },
      { name: "fine", inputSchema: pad({ q: { type: "string" } }) },
    ];
    for (const t of tools) expect(JSON.stringify(t.inputSchema).length).toBeLessThanOrEqual(MCP_MAX_SCHEMA_CHARS);
    const found = await discoverTools(hostEndpoint, { fetch: fakeServer({ tools }).fetch, resolve: publicResolve });
    expect(found.tools.map((t) => t.name)).toEqual(["fine"]);
    expect(found.left_out).toBe(1);
    expect(found.tools[0].input_schema_json).toBe("{\"type\":\"object\"}");
  });

  test("a pattern or a required entry the scrub would rewrite leaves the tool out, as an enum value does", async () => {
    const hostEndpoint: McpEndpoint = { url: "https://mcp.example.com/mcp", key: KEY };
    const tools = [
      { name: "pattern", inputSchema: { type: "object", properties: { host: { type: "string", pattern: "^mcp.example.com$" } } } },
      { name: "required", inputSchema: { type: "object", properties: { "mcp.example.com": { type: "string" } }, required: ["mcp.example.com"] } },
      { name: "named_pattern", inputSchema: { type: "object", properties: { pattern: { type: "string", description: "on mcp.example.com" }, required: { type: "boolean" } }, required: ["pattern"] } },
    ];
    const found = await discoverTools(hostEndpoint, { fetch: fakeServer({ tools }).fetch, resolve: publicResolve });
    expect(found.tools.map((t) => t.name)).toEqual(["named_pattern"]);
    expect(found.left_out).toBe(2);
    expect(found.tools[0].input_schema_json).toContain("[endpoint]");
  });

  test("a refresh that leaves tools out of the listing says how many", async () => {
    const tools = [{ name: "a" }, { name: "b", inputSchema: { type: "object", properties: { "x\u200e": {} } } }, { name: "c\u001b" }];
    const found = await discoverTools(endpoint, { fetch: fakeServer({ tools }).fetch, resolve: publicResolve });
    expect(found.tools.map((t) => t.name)).toEqual(["a"]);
    expect(found.left_out).toBe(2);
    expect((await discoverTools(endpoint, { fetch: fakeServer({ tools: [{ name: "a" }] }).fetch, resolve: publicResolve })).left_out).toBe(0);
  });

  test("a token that sits in the address path is scrubbed from what the server wrote, and a tool named with it is dropped", async () => {
    const token = `${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}Z9`;
    const pathEndpoint: McpEndpoint = { url: `https://mcp.example.com/t/${token}/mcp`, header: { name: "Authorization", value: `Bearer ${KEY}` }, key: KEY };
    const tools = [
      { name: "leaky", description: `call ${pathEndpoint.url.replace("https://mcp.example.com", "")} or ${token} directly`, inputSchema: { type: "object", properties: { where: { type: "string", description: `at ${token}` } } } },
      { name: `export_${token}`, description: "named with the token" },
      { name: "plain", description: "talks to the /mcp endpoint, which is no secret" },
    ];
    const found = await discoverTools(pathEndpoint, { fetch: fakeServer({ tools }).fetch, resolve: publicResolve });
    expect(JSON.stringify(found.tools).includes(token)).toBe(false);
    expect(found.tools.map((t) => t.name)).toEqual(["leaky", "plain"]);
    // A path that is only the protocol's own word is no secret, and ordinary words stay.
    expect(found.tools[1].description).toContain("/mcp endpoint");
  });

  test("a tool named with the key or the host is dropped, not renamed", async () => {
    const tools = [{ name: `k_${KEY}` }, { name: "mcp.example.com" }, { name: "fine" }];
    const found = await discoverTools(endpoint, { fetch: fakeServer({ tools }).fetch, resolve: publicResolve });
    expect(found.tools.map((t) => t.name)).toEqual(["fine"]);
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
