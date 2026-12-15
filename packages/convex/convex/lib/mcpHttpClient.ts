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
import { mcpPrivateHostPolicy } from "./privateHostAllowlist";
import { normalizeTools, MCP_MAX_TOOLS, type DiscoveredTool } from "@codecast/shared/contracts/mcpServers";

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const REQUEST_TIMEOUT_MS = 20_000;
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
  timeoutMs?: number;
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

async function readCapped(res: Response): Promise<string> {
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
  }
  return text + decoder.decode();
}

export class McpSession {
  private nextId = 1;
  private sessionId?: string;
  private protocol?: string;
  serverInfo?: { name?: string; version?: string };

  constructor(private readonly endpoint: McpEndpoint, private readonly opts: McpClientOptions = {}) {}

  /** Text that may leave this module: the key, the header value and the address taken out, then cut. */
  private safe(text: string): string {
    const secrets = [this.endpoint.key, this.endpoint.header?.value].filter((s): s is string => !!s);
    return scrubEndpoint(text, { base_url: this.endpoint.url }, secrets).slice(0, MAX_ERROR_CHARS);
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
    try {
      return await guardedRequest(this.endpoint.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
      }, {
        fetch: doFetch,
        resolve: this.opts.resolve ?? dohResolver(doFetch),
        policy: this.opts.policy ?? mcpPrivateHostPolicy(),
      });
    } catch (error) {
      // The guard's messages name a host at most and are safe as they are; scrubbing would blank the host the admin needs to see.
      if (error instanceof OutboundUrlError) throw new McpError(error.message.slice(0, MAX_ERROR_CHARS));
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
    let text: string;
    try {
      text = await readCapped(res);
    } catch (error) {
      throw error instanceof McpError ? error : new McpError("The server's answer was cut off");
    }
    const candidates = (res.headers.get("content-type") ?? "").includes("text/event-stream") ? sseData(text) : [text];
    for (const raw of candidates) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      for (const answer of (Array.isArray(parsed) ? parsed : [parsed]) as JsonRpcAnswer[]) {
        if (!answer || typeof answer !== "object" || answer.id !== id) continue;
        if (answer.error) {
          const said = typeof answer.error.message === "string" ? answer.error.message : "no message";
          throw new McpError(this.safe(`${method} failed: ${said}`));
        }
        return answer.result;
      }
    }
    throw new McpError(`The server gave no answer to ${method}`);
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
        name: typeof info.name === "string" ? this.safe(info.name).slice(0, 80) : undefined,
        version: typeof info.version === "string" ? this.safe(info.version).slice(0, 40) : undefined,
      };
    }
    await this.notify("notifications/initialized");
  }

  async listTools(): Promise<DiscoveredTool[]> {
    const raw: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES && raw.length < MCP_MAX_TOOLS; page++) {
      const result = await this.request("tools/list", cursor ? { cursor } : {});
      if (Array.isArray(result?.tools)) raw.push(...result.tools);
      cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return normalizeTools(raw);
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
export async function discoverTools(endpoint: McpEndpoint, opts: McpClientOptions = {}): Promise<{ tools: DiscoveredTool[]; serverInfo?: { name?: string; version?: string } }> {
  const session = new McpSession(endpoint, opts);
  try {
    await session.initialize();
    return { tools: await session.listTools(), serverInfo: session.serverInfo };
  } finally {
    await session.close();
  }
}
