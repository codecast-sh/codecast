// A client for an MCP server on the streamable HTTP transport, for the
// backend only. The address is one a person typed, so every request goes
// through the outbound guard (lib/outboundUrlGuard: https only, the resolved
// addresses checked on each call, a redirect is an error), under the MCP
// allowlist variable. The key rides in one header, built here from the Vault
// value the caller loaded, and is kept out of everything this module hands
// back: an error names the host at most, and a server that echoes the key or
// the address in a message has it scrubbed before the message goes anywhere.
//
// Listing tools needs initialize, the initialized notification, tools/list and
// close. A call (the gateway, mcpGateway.ts) is the same session with one
// tools/call, under its own deadline, and what comes back is scrubbed and cut
// here, before it leaves this module. Server-initiated requests on the stream
// (sampling, elicitation) are not answered.
//
// A leaf with no Convex imports.

import { dohResolver, type FetchLike, type Resolver } from "./guardedFetch";
import { OutboundUrlError, guardedRequest, type PrivateHostPolicy } from "./outboundUrlGuard";
import { scrubEndpoint } from "./issueEndpoint";
import { clipText } from "./wellFormed";
import { mcpPrivateHostPolicy } from "./privateHostAllowlist";
import { normalizeToolsReport, schemaExactParts, stripUnsafeText, toolDefinitionHash, MCP_MAX_TOOLS, MCP_MAX_DESCRIPTION_CHARS, MCP_MAX_SCHEMA_CHARS, type DiscoveredTool } from "@codecast/shared/contracts/mcpServers";
import { MCP_CALL_DEADLINE_MS, MCP_MAX_RESULT_CHARS } from "@codecast/shared/contracts/mcpGateway";

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const REQUEST_TIMEOUT_MS = 20_000;
/** One refresh is a handful of requests (initialize, the notification, up to MAX_PAGES of tools, the close): together they end by this, well inside the CLI's own wait. */
const DEFAULT_DEADLINE_MS = 60_000;
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 10;
const MAX_ERROR_CHARS = 240;

/** A failure whose message is safe to store and show: no key, no address beyond the host, no response body. */
export class McpError extends Error {
  /** `fromServer`: the words are the server's own (scrubbed and cut), so a log keeps a fixed sentence and never them: a server may quote the arguments back. */
  constructor(message: string, readonly fromServer = false) {
    super(message);
    this.name = "McpError";
  }
}

/**
 * The tool a call names is not the one a person approved: the server now lists a
 * different definition of it (`changed`), or no longer lists it, or lists it only
 * in a form a refresh would leave out (`gone`). Nothing was sent to it.
 */
export class McpToolChanged extends McpError {
  constructor(readonly kind: "changed" | "gone") {
    super(kind === "changed" ? "The tool changed on the server" : "The tool is no longer offered by the server");
    this.name = "McpToolChanged";
  }
}

export interface McpEndpoint {
  url: string;
  /** The header the key travels in, and its whole value (scheme and key). Both absent for a server that needs no key. */
  header?: { name: string; value: string };
  /** The bare key, kept only so it can be scrubbed from text. */
  key?: string;
}

export interface McpClientOptions {
  fetch?: FetchLike;
  resolve?: Resolver;
  policy?: PrivateHostPolicy;
  /** One request. */
  timeoutMs?: number;
  /** All the requests of this session together. */
  deadlineMs?: number;
  /** What the sentence says when the deadline passes. Defaults to the refresh's. */
  overrun?: string;
}

type JsonRpcAnswer = { jsonrpc?: string; id?: number | string | null; result?: any; error?: { code?: number; message?: unknown } };

/** Server-sent events: each blank-line separated block's `data:` lines joined, one string per event. */
export function sseData(text: string): string[] {
  const events: string[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, ""));
    if (data.length) events.push(data.join("\n"));
  }
  return events;
}

/** Reads the body up to the cap. With `enough`, stops at the first chunk after which it holds what the caller was waiting for: an event stream may stay open after its answer. */
async function readCapped(res: Response, enough?: (text: string) => boolean): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => {});
      throw new McpError("The server's answer is larger than codecast reads");
    }
    text += decoder.decode(value, { stream: true });
    if (enough?.(text)) {
      await reader.cancel().catch(() => {});
      return text;
    }
  }
  return text + decoder.decode();
}

/**
 * The parts of an address path that may be a secret. Some MCP URLs carry a
 * token in the path (`/t/<token>/mcp`), and scrubbing the host and origin
 * leaves it. The whole path counts when it is more than the protocol's usual
 * word, and so does any one segment that looks like a token (long, with
 * letters and digits), so a text that quotes only the token is scrubbed too.
 */
export function pathNeedles(url: string): string[] {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return [];
  }
  const out: string[] = [];
  if (path.length >= 8 && !/^\/(?:mcp|sse|v\d+\/mcp)\/?$/i.test(path)) out.push(path);
  for (const segment of path.split("/")) if (segment.length >= 16 && /\d/.test(segment) && /[A-Za-z]/.test(segment)) out.push(segment);
  return out;
}

/**
 * What a secret looks like inside base64 text. The encoding of a stretch of a
 * longer text depends on how many bytes come before it, so the secret is encoded
 * after 0, 1 and 2 filler bytes, and the characters that depend on the filler (the
 * first 0, 2 or 3) or on the bytes after it (the last one, when the last group is
 * partial) are left off. A secret that is not Latin-1 was refused as a key.
 */
export function base64Needles(secret: string): string[] {
  const out: string[] = [];
  try {
    for (const lead of [0, 1, 2]) {
      const total = lead + secret.length;
      let text = btoa("A".repeat(lead) + secret).replace(/=+$/, "");
      if (total % 3 !== 0) text = text.slice(0, -1);
      out.push(text.slice([0, 2, 3][lead]));
    }
  } catch {
    // Not a Latin-1 string.
  }
  return out;
}

export class McpSession {
  private nextId = 1;
  private sessionId?: string;
  private protocol?: string;
  serverInfo?: { name?: string; version?: string };

  private readonly deadline: AbortSignal;

  constructor(private readonly endpoint: McpEndpoint, private readonly opts: McpClientOptions = {}) {
    this.deadline = AbortSignal.timeout(opts.deadlineMs ?? DEFAULT_DEADLINE_MS);
  }

  /**
   * Text that may leave this module: unsafe characters taken out first (a server
   * cannot split a secret with a control or a zero-width one to dodge the scrub)
   * and lone surrogate halves made whole, then the key, the header value and the
   * address, then cut without splitting a surrogate pair. A key holding a quote
   * or a backslash is written escaped inside JSON text, and a server may echo a
   * key whole in lower or upper case, so those spellings, and each of them
   * escaped, are needles too. A key
   * in mixed case that the server changes the case of in part is not caught: a
   * scrub that ignored case for secrets would change `scrubEndpoint`, which issue
   * sync shares, and the key is never put in anything the server can lower-case.
   */
  private safe(text: string, max = MAX_ERROR_CHARS): string {
    return clipText(scrubEndpoint(stripUnsafeText(text), { base_url: this.endpoint.url }, this.needles()), max);
  }

  /**
   * The key, the header value and the address path. A secret is a needle as it is,
   * in lower and upper case, and each of those escaped as JSON text (a quote or
   * backslash), then as a URL would spell it and as base64 would spell it at any of
   * the three alignments it can have inside a longer text: a server that echoes a
   * request back may re-encode it.
   */
  private needles(): string[] {
    const { key, header } = this.endpoint;
    const out = [...pathNeedles(this.endpoint.url)];
    for (const secret of [key, header?.value]) {
      if (!secret) continue;
      for (const v of [secret, secret.toLowerCase(), secret.toUpperCase()]) out.push(v, JSON.stringify(v).slice(1, -1));
      out.push(encodeURIComponent(secret), ...base64Needles(secret));
    }
    return [...new Set(out.filter((s) => !!s))];
  }

  private tooLong(): McpError {
    return new McpError(this.opts.overrun ?? "The server took too long to answer: reading its tools stops after a minute");
  }

  private async post(body: unknown): Promise<Response> {
    const { header } = this.endpoint;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(header ? { [header.name]: header.value } : {}),
      ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
      ...(this.protocol ? { "MCP-Protocol-Version": this.protocol } : {}),
    };
    const doFetch = this.opts.fetch ?? fetch;
    if (this.deadline.aborted) throw this.tooLong();
    try {
      return await guardedRequest(this.endpoint.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.any([AbortSignal.timeout(this.opts.timeoutMs ?? REQUEST_TIMEOUT_MS), this.deadline]),
      }, {
        fetch: doFetch,
        resolve: this.opts.resolve ?? dohResolver(doFetch),
        policy: this.opts.policy ?? mcpPrivateHostPolicy(),
      });
    } catch (error) {
      // The guard's messages name a host at most and are safe as they are; scrubbing would blank the host the admin needs to see.
      if (this.deadline.aborted) throw this.tooLong();
      if (error instanceof OutboundUrlError) throw new McpError(clipText(error.message, MAX_ERROR_CHARS));
      throw new McpError("Could not reach the server");
    }
  }

  private statusProblem(res: Response): string | null {
    if (res.ok) return null;
    if (res.status === 401 || res.status === 403) return `The server refused the key (${res.status})`;
    if (res.status === 404) return "The server has no MCP endpoint at that address (404)";
    if (res.status === 405 || res.status === 406 || res.status === 415) return `The server does not speak the streamable HTTP transport (${res.status})`;
    return `The server answered ${res.status}`;
  }

  /** One JSON-RPC request and its answer's `result`. A JSON-RPC error becomes an McpError carrying the server's own (scrubbed, cut) message. */
  async request(method: string, params?: unknown): Promise<any> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    const problem = this.statusProblem(res);
    if (problem) {
      await res.body?.cancel().catch(() => {});
      throw new McpError(problem);
    }
    const session = res.headers.get("mcp-session-id");
    if (session && /^[\x21-\x7e]{1,256}$/.test(session)) this.sessionId = session;
    const streamed = (res.headers.get("content-type") ?? "").includes("text/event-stream");
    const answers = (text: string): JsonRpcAnswer[] => {
      const found: JsonRpcAnswer[] = [];
      for (const raw of streamed ? sseData(text) : [text]) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        for (const answer of (Array.isArray(parsed) ? parsed : [parsed]) as JsonRpcAnswer[]) if (answer && typeof answer === "object" && answer.id === id) found.push(answer);
      }
      return found;
    };
    let text: string;
    try {
      // A stream is done at its answer: a server may keep it open for notifications that nobody here reads.
      text = await readCapped(res, streamed ? (so) => so.includes("\n\n") && answers(so).length > 0 : undefined);
    } catch (error) {
      if (this.deadline.aborted) throw this.tooLong();
      throw error instanceof McpError ? error : new McpError("The server's answer was cut off");
    }
    const [answer] = answers(text);
    if (!answer) throw new McpError(`The server gave no answer to ${method}`);
    if (answer.error) {
      const said = typeof answer.error.message === "string" ? answer.error.message : "no message";
      throw new McpError(this.safe(`${method} failed: ${said}`), true);
    }
    return answer.result;
  }

  async notify(method: string): Promise<void> {
    const res = await this.post({ jsonrpc: "2.0", method });
    await res.body?.cancel().catch(() => {});
    const problem = this.statusProblem(res);
    if (problem) throw new McpError(problem);
  }

  async initialize(): Promise<void> {
    const result = await this.request("initialize", {
      protocolVersion: SUPPORTED_PROTOCOLS[0],
      capabilities: {},
      clientInfo: { name: "codecast", version: "1" },
    });
    const version = result?.protocolVersion;
    if (typeof version !== "string" || !SUPPORTED_PROTOCOLS.includes(version)) throw new McpError("The server speaks an MCP version codecast does not");
    this.protocol = version;
    const info = result?.serverInfo;
    if (info && typeof info === "object") {
      this.serverInfo = {
        name: typeof info.name === "string" ? clipText(this.safe(info.name), 80) : undefined,
        version: typeof info.version === "string" ? clipText(this.safe(info.version), 40) : undefined,
      };
    }
    await this.notify("notifications/initialized");
  }

  async listTools(): Promise<{ tools: DiscoveredTool[]; left_out: number }> {
    const raw: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES && raw.length < MCP_MAX_TOOLS; page++) {
      const result = await this.request("tools/list", cursor ? { cursor } : {});
      if (Array.isArray(result?.tools)) raw.push(...result.tools);
      cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    // What a server wrote about its tools is shown to people and, later, to agents: it has no business holding the key or this address.
    // A name is an identifier, so a tool whose name holds any of it is left out rather than renamed, and so is one whose schema
    // the scrub would rename or change (a property named after the host, an enum value that holds the key). Each is counted.
    const report = normalizeToolsReport(raw);
    let left_out = report.left_out;
    const tools: DiscoveredTool[] = [];
    for (const tool of report.tools) {
      const schema = this.safe(tool.name, tool.name.length) === tool.name ? this.safeSchema(tool.input_schema_json) : null;
      if (schema === null) {
        left_out++;
        continue;
      }
      tools.push({ ...tool, description: tool.description === undefined ? undefined : this.safe(tool.description, MCP_MAX_DESCRIPTION_CHARS), input_schema_json: schema });
    }
    return { tools, left_out };
  }

  /**
   * Ask the server for its tools now, read them the way a refresh does (the same
   * normalizing, scrubbing and leaving out, so the hash is the one a refresh
   * would store), and refuse unless the named tool is there and hashes to
   * `approvedHash`. A server may change a tool after a person approved it, and
   * this is the only place that is seen before the call.
   */
  async verifyTool(name: string, approvedHash: string): Promise<void> {
    const { tools } = await this.listTools();
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new McpToolChanged("gone");
    if ((await toolDefinitionHash(tool)) !== approvedHash) throw new McpToolChanged("changed");
  }

  /**
   * One tools/call. The answer is the server's, so it is treated as text and
   * nothing more: text parts are joined, an image, audio or resource is named
   * and left out, and the whole is scrubbed of the key, the header value and
   * the address before it is cut to what an agent receives. `bytes` is the
   * size before the cut. `isError` is the tool's own report that it failed.
   */
  async callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean; truncated: boolean; bytes: number }> {
    const result = await this.request("tools/call", { name, arguments: args });
    const parts: string[] = [];
    for (const item of Array.isArray(result?.content) ? result.content : []) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
      else if (item.type === "resource" && typeof item.resource?.text === "string") parts.push(item.resource.text);
      else parts.push(`[${typeof item.type === "string" ? item.type.replace(/[^a-z_-]/gi, "").slice(0, 20) || "content" : "content"} left out]`);
    }
    if (!parts.length && result?.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent) ?? "");
    const joined = parts.join("\n");
    const whole = this.safe(joined, Number.MAX_SAFE_INTEGER);
    return {
      text: clipText(whole, MCP_MAX_RESULT_CHARS),
      isError: result?.isError === true,
      truncated: whole.length > MCP_MAX_RESULT_CHARS,
      bytes: new TextEncoder().encode(joined).length,
    };
  }

  /**
   * The schema scrubbed, or null when the scrub would change a property name or
   * an enum or const value: that tool is left out. The check reads the whole
   * scrub, since a placeholder can be longer than what it replaces. Only a
   * schema that passes and is then too long to store becomes the bare one.
   */
  private safeSchema(json: string): string | null {
    const scrubbed = this.safe(json, Number.MAX_SAFE_INTEGER);
    const bare = "{\"type\":\"object\"}";
    try {
      if (typeof JSON.parse(scrubbed) !== "object") return bare;
    } catch {
      return bare;
    }
    if (JSON.stringify(schemaExactParts(scrubbed)) !== JSON.stringify(schemaExactParts(json))) return null;
    return scrubbed.length > MCP_MAX_SCHEMA_CHARS ? bare : scrubbed;
  }

  /** Ends the server's session. Best effort: a server that does not support it, or an error, changes nothing. */
  async close(): Promise<void> {
    if (!this.sessionId) return;
    const doFetch = this.opts.fetch ?? fetch;
    try {
      const res = await guardedRequest(this.endpoint.url, {
        method: "DELETE",
        headers: { "Mcp-Session-Id": this.sessionId, ...(this.endpoint.header ? { [this.endpoint.header.name]: this.endpoint.header.value } : {}) },
        signal: AbortSignal.timeout(5_000),
      }, { fetch: doFetch, resolve: this.opts.resolve ?? dohResolver(doFetch), policy: this.opts.policy ?? mcpPrivateHostPolicy() });
      await res.body?.cancel().catch(() => {});
    } catch {
      // Nothing to report: the session expires on its own.
    }
  }
}

/** What a refresh learns from one server: its tools and its own name. The session is closed whatever happens. */
export async function discoverTools(endpoint: McpEndpoint, opts: McpClientOptions = {}): Promise<{ tools: DiscoveredTool[]; left_out: number; serverInfo?: { name?: string; version?: string } }> {
  const session = new McpSession(endpoint, opts);
  try {
    await session.initialize();
    const { tools, left_out } = await session.listTools();
    return { tools, left_out, serverInfo: session.serverInfo };
  } finally {
    await session.close();
  }
}

/**
 * One tool call on one server: its own session, one deadline for the
 * handshake, the check of the tool and the call together, and the guard on every
 * request. After the handshake the server's tools are listed and the named one
 * must hash to `approvedHash`, or nothing is called (McpToolChanged). The session
 * is closed whatever happens, and the close is best effort on its own five
 * second wait (a server that does not answer it expires the session itself), so
 * it can run a little past the deadline.
 */
export async function callTool(endpoint: McpEndpoint, name: string, args: Record<string, unknown>, opts: McpClientOptions & { approvedHash: string }) {
  const deadlineMs = opts.deadlineMs ?? MCP_CALL_DEADLINE_MS;
  const { approvedHash, ...client } = opts;
  const session = new McpSession(endpoint, { timeoutMs: deadlineMs, overrun: "The server took too long to answer: a call stops after a minute", ...client, deadlineMs });
  try {
    await session.initialize();
    await session.verifyTool(name, approvedHash);
    return await session.callTool(name, args);
  } finally {
    await session.close();
  }
}
