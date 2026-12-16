// A client for an MCP server on the streamable HTTP transport, for the
// backend only. The address is one a person typed, so every request goes
// through the outbound guard (lib/outboundUrlGuard: https only, the resolved
// addresses checked on each call, a redirect is an error), under the MCP
// allowlist variable. The key rides in one header, built here from the Vault
// value the caller loaded, and is kept out of everything this module hands
// back: an error names the host at most, and a server that echoes the key or
// the address in a message has it scrubbed before the message goes anywhere.
//
// This is the whole of what listing tools needs: initialize, the initialized
// notification, tools/list, close. `request` is the one door a call
// (tools/call) goes through later. Server-initiated requests on the stream
// (sampling, elicitation) are not answered.
//
// A leaf with no Convex imports.

import { dohResolver, type FetchLike, type Resolver } from "./guardedFetch";
import { OutboundUrlError, guardedRequest, type PrivateHostPolicy } from "./outboundUrlGuard";
import { scrubEndpoint } from "./issueEndpoint";
import { clipText } from "./wellFormed";
import { mcpPrivateHostPolicy } from "./privateHostAllowlist";
import { normalizeToolsReport, schemaExactParts, stripUnsafeText, MCP_MAX_TOOLS, MCP_MAX_DESCRIPTION_CHARS, MCP_MAX_SCHEMA_CHARS, type DiscoveredTool } from "@codecast/shared/contracts/mcpServers";

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const REQUEST_TIMEOUT_MS = 20_000;
/** One refresh is a handful of requests (initialize, the notification, up to MAX_PAGES of tools, the close): together they end by this, well inside the CLI's own wait. */
const DEFAULT_DEADLINE_MS = 60_000;
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 10;
const MAX_ERROR_CHARS = 240;

/** A failure whose message is safe to store and show: no key, no address beyond the host, no response body. */
export class McpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpError";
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
    const plain = [this.endpoint.key, this.endpoint.header?.value].filter((s): s is string => !!s);
    const spelled = plain.flatMap((s) => [s, s.toLowerCase(), s.toUpperCase()]).flatMap((v) => [v, JSON.stringify(v).slice(1, -1)]);
    const secrets = [...new Set(spelled), ...pathNeedles(this.endpoint.url)];
    return clipText(scrubEndpoint(stripUnsafeText(text), { base_url: this.endpoint.url }, secrets), max);
  }

  private tooLong(): McpError {
    return new McpError("The server took too long to answer: reading its tools stops after a minute");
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
      throw new McpError(this.safe(`${method} failed: ${said}`));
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
