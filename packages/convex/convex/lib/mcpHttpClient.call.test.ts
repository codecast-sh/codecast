// One tools/call through the MCP client: its own session under one deadline, the
// guard on every request, and an answer reduced to scrubbed, bounded text.
import { expect, test } from "bun:test";
import { McpError, McpToolChanged, callTool as callToolVerified, discoverTools, type McpClientOptions, type McpEndpoint } from "./mcpHttpClient";
import { toolDefinitionHash } from "@codecast/shared/contracts/mcpServers";
import { MCP_MAX_RESULT_CHARS } from "@codecast/shared/contracts/mcpGateway";

// Built at runtime: a literal key-shaped string in the source would trip secret scanners.
const KEY = `key-${crypto.randomUUID().replaceAll("-", "")}`;
const URL_ = "https://mcp.example.com/azure/mcp";
const endpoint: McpEndpoint = { url: URL_, header: { name: "Authorization", value: `Bearer ${KEY}` }, key: KEY };
const publicResolve = async () => ["93.184.216.34"];

type Seen = { method: string; headers: Record<string, string>; body?: any };

const TOOL = { name: "t", description: "A tool", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } };
const LISTED = [TOOL, { ...TOOL, name: "list_groups" }];

function server(onCall: (params: any) => any, opts: { stream?: boolean; hang?: boolean; tools?: any[] } = {}) {
  const seen: Seen[] = [];
  const fetchFn = async (_url: string, init: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    seen.push({ method: init.method ?? "GET", headers, body });
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (body && body.id === undefined) return new Response(null, { status: 202 });
    if (body.method === "tools/call" && opts.hang) {
      return await new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }
    const payload = body.method === "initialize" ? { result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "azure" } } } : body.method === "tools/list" ? { result: { tools: opts.tools ?? LISTED } } : onCall(body.params);
    const answer = { jsonrpc: "2.0", id: body.id, ...payload };
    const session = { "mcp-session-id": "sess-1" };
    return opts.stream
      ? new Response(`event: message\ndata: ${JSON.stringify(answer)}\n\n`, { status: 200, headers: { "content-type": "text/event-stream", ...session } })
      : new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json", ...session } });
  };
  return { seen, fetch: Object.assign(fetchFn, { seen }) };
}

/** What a refresh would store for a tool of this server, and so what a person approves. */
async function approved(s: { fetch: any }, name: string): Promise<string> {
  const found = await discoverTools(endpoint, { fetch: s.fetch, resolve: publicResolve });
  return toolDefinitionHash(found.tools.find((t) => t.name === name)!);
}

/** A call held to the definition the server lists now, unless the test says another approval. */
async function callTool(ep: McpEndpoint, name: string, args: Record<string, unknown>, opts: McpClientOptions & { approvedHash?: string }) {
  const seen: Seen[] = (opts.fetch as any).seen;
  const kept = seen.length;
  const hash = opts.approvedHash ?? (await approved({ fetch: opts.fetch }, name));
  // Working out the approval is the test's own business: the server is seen to be asked only what the call asks it.
  seen.length = kept;
  return callToolVerified(ep, name, args, { ...opts, approvedHash: hash });
}

test("a call is initialize, one tools/call with the arguments as given, and a close, the key only in its header", async () => {
  const s = server((p) => ({ result: { content: [{ type: "text", text: `ran ${p.name}` }] } }));
  const out = await callTool(endpoint, "list_groups", { sub: "prod" }, { fetch: s.fetch, resolve: publicResolve });
  expect(out).toEqual({ text: "ran list_groups", isError: false, truncated: false, bytes: 15 });
  expect(s.seen.map((x) => x.body?.method ?? x.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call", "DELETE"]);
  expect(s.seen.find((x) => x.body?.method === "tools/call")!.body.params).toEqual({ name: "list_groups", arguments: { sub: "prod" } });
  for (const x of s.seen) expect(x.headers.authorization).toBe(`Bearer ${KEY}`);
  expect(JSON.stringify(s.seen.map((x) => x.body))).not.toContain(KEY);
});

test("an answer in an event stream reads the same", async () => {
  const s = server(() => ({ result: { content: [{ type: "text", text: "streamed" }] } }), { stream: true });
  expect((await callTool(endpoint, "t", {}, { fetch: s.fetch, resolve: publicResolve })).text).toBe("streamed");
});

test("only text reaches the agent: other parts are named and left out, and structured content stands in for none", async () => {
  const mixed = server(() => ({ result: { content: [{ type: "text", text: "a" }, { type: "image", data: "AAAA", mimeType: "image/png" }, { type: "audio", data: "BBBB" }, { type: "resource", resource: { uri: "file:///x", text: "inside" } }, { type: "resource", resource: { uri: "file:///y", blob: "CCCC" } }, "junk", null] } }));
  expect((await callTool(endpoint, "t", {}, { fetch: mixed.fetch, resolve: publicResolve })).text).toBe("a\n[image left out]\n[audio left out]\ninside\n[resource left out]");
  const structured = server(() => ({ result: { structuredContent: { groups: ["a", "b"] } } }));
  expect((await callTool(endpoint, "t", {}, { fetch: structured.fetch, resolve: publicResolve })).text).toBe('{"groups":["a","b"]}');
});

test("the key, the header value and the address are taken out before the cut, so a cut cannot leave half of one", async () => {
  const padding = "p".repeat(MCP_MAX_RESULT_CHARS - 10);
  const s = server(() => ({ result: { content: [{ type: "text", text: `${padding}${KEY} and ${URL_} Bearer ${KEY}` }] } }));
  const out = await callTool(endpoint, "t", {}, { fetch: s.fetch, resolve: publicResolve });
  expect(out.truncated).toBe(true);
  expect(out.text.length).toBe(MCP_MAX_RESULT_CHARS);
  expect(out.text).not.toContain(KEY);
  expect(out.text).not.toContain(KEY.slice(0, 8));
  expect(out.text).not.toContain("mcp.example.com");
});

test("a tool that says it failed is reported as the tool's own failure", async () => {
  const s = server(() => ({ result: { isError: true, content: [{ type: "text", text: "no such group" }] } }));
  expect(await callTool(endpoint, "t", {}, { fetch: s.fetch, resolve: publicResolve })).toMatchObject({ isError: true, text: "no such group" });
});

test("a server's error is scrubbed and marked as the server's words", async () => {
  const s = server(() => ({ error: { code: -32602, message: `invalid: ${KEY} at ${URL_}` } }));
  const error = await callTool(endpoint, "t", {}, { fetch: s.fetch, resolve: publicResolve }).catch((e) => e);
  expect(error).toBeInstanceOf(McpError);
  expect(error.fromServer).toBe(true);
  expect(error.message).not.toContain(KEY);
  expect(error.message).not.toContain("mcp.example.com");
});

test("one deadline ends a call that never answers, with a sentence that names no key and no address", async () => {
  const s = server(() => ({}), { hang: true });
  const started = Date.now();
  const error = await callTool(endpoint, "t", {}, { fetch: s.fetch, resolve: publicResolve, deadlineMs: 200 }).catch((e) => e);
  expect(Date.now() - started).toBeLessThan(3_000);
  expect(error).toBeInstanceOf(McpError);
  expect(error.fromServer).toBe(false);
  expect(error.message).toBe("The server took too long to answer: a call stops after a minute");
  // The session is still closed.
  expect(s.seen.at(-1)!.method).toBe("DELETE");
});

test("the guard applies: a private address is never called", async () => {
  const s = server(() => ({}));
  const error = await callTool(endpoint, "t", {}, { fetch: s.fetch, resolve: async () => ["10.0.0.9"] }).catch((e) => e);
  expect(error).toBeInstanceOf(McpError);
  expect(s.seen).toEqual([]);
});

test("an answer cut at the limit never keeps half of a surrogate pair, and a long error is cut whole too", async () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const s = server(() => ({ result: { content: [{ type: "text", text: `${"x".repeat(MCP_MAX_RESULT_CHARS - 1)}\u{1F600} more` }] } }));
  const out = await callTool(endpoint, "t", {}, { fetch: s.fetch, resolve: publicResolve });
  expect(out.truncated).toBe(true);
  expect(lone.test(out.text)).toBe(false);
  expect(out.text).toHaveLength(MCP_MAX_RESULT_CHARS - 1);
  const e = server(() => ({ error: { code: -32000, message: `${"e".repeat(239)}\u{1F600}${"tail"}` } }));
  const error = await callTool(endpoint, "t", {}, { fetch: e.fetch, resolve: publicResolve }).catch((x) => x);
  expect(error).toBeInstanceOf(McpError);
  expect(lone.test(error.message)).toBe(false);
});

test("a key a server echoes in base64, whatever its offset in the text, in lower case or upper case, is scrubbed", async () => {
  const b64 = (text: string) => btoa(text);
  const texts = [0, 1, 2].map((lead) => `${"A".repeat(lead)}${KEY}${"Z".repeat(lead + 1)}`);
  const echo = [...texts.map(b64), KEY.toUpperCase(), KEY.toLowerCase(), `${"qq"}${b64(`${"A".repeat(5)}${KEY}tail`)}`].join(" | ");
  const s = server(() => ({ result: { content: [{ type: "text", text: `echo: ${echo}` }] } }));
  const out = await callTool(endpoint, "t", {}, { fetch: s.fetch, resolve: publicResolve });
  // None of the key survives in any spelling: not whole, and not a stretch long enough to be most of it.
  for (const spelling of [KEY, KEY.toUpperCase(), ...[0, 1, 2].map((lead) => b64("A".repeat(lead) + KEY).slice(4, 24))]) expect(out.text).not.toContain(spelling);
  expect(out.text.match(/\[redacted\]/g)!.length).toBeGreaterThanOrEqual(5);
});

test("a tool the server now lists differently, or no longer lists, is never called", async () => {
  const unchanged = server(() => ({ result: { content: [{ type: "text", text: "ran" }] } }));
  const approvedHash = await approved(unchanged, "t");
  for (const listed of [
    [{ ...TOOL, description: "A tool, now with a side effect" }],
    [{ ...TOOL, inputSchema: { type: "object", properties: { force: { type: "boolean" } } } }],
    [{ ...TOOL, annotations: { readOnlyHint: false } }],
    [{ ...TOOL, annotations: undefined }],
  ]) {
    const s = server(() => ({ result: { content: [{ type: "text", text: "ran" }] } }), { tools: listed });
    const error = await callToolVerified(endpoint, "t", {}, { fetch: s.fetch, resolve: publicResolve, approvedHash }).catch((e) => e);
    expect(error).toBeInstanceOf(McpToolChanged);
    expect(error.kind).toBe("changed");
    expect(s.seen.map((x) => x.body?.method ?? x.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "DELETE"]);
  }
  const gone = server(() => ({}), { tools: [{ ...TOOL, name: "other" }] });
  const error = await callToolVerified(endpoint, "t", {}, { fetch: gone.fetch, resolve: publicResolve, approvedHash }).catch((e) => e);
  expect(error).toMatchObject({ kind: "gone" });
  expect(gone.seen.some((x) => x.body?.method === "tools/call")).toBe(false);
  // A tool a refresh would leave out (its schema holds the key) is as good as gone.
  const left = server(() => ({}), { tools: [{ ...TOOL, inputSchema: { type: "object", properties: { x: { enum: [KEY] } } } }] });
  expect(await callToolVerified(endpoint, "t", {}, { fetch: left.fetch, resolve: publicResolve, approvedHash }).catch((e) => e)).toMatchObject({ kind: "gone" });
});

test("the check of the tool counts inside the call's one deadline", async () => {
  const s = server(() => ({ result: { content: [{ type: "text", text: "ran" }] } }));
  const approvedHash = await approved(s, "t");
  const slow = async (url: string, init: RequestInit) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (body?.method === "tools/list") return await new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    return s.fetch(url, init);
  };
  const started = Date.now();
  const error = await callToolVerified(endpoint, "t", {}, { fetch: slow as any, resolve: publicResolve, deadlineMs: 200, approvedHash }).catch((e) => e);
  expect(Date.now() - started).toBeLessThan(3_000);
  expect(error).toBeInstanceOf(McpError);
  expect(error.message).toBe("The server took too long to answer: a call stops after a minute");
});
