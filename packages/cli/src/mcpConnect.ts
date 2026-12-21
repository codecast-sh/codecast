// `cast mcp connect <server>` (docs/architecture/shared-mcp-servers.md, the
// stand-in): a local MCP server over stdio that an agent config can name, in
// place of the shared server itself.
//
//   { "mcpServers": { "azure": { "command": "cast", "args": ["mcp", "connect", "azure"] } } }
//
// It speaks newline-delimited JSON-RPC 2.0 and answers initialize, tools/list and
// tools/call. It lists the tools the gateway has turned on for the server and
// forwards each call through the same two routes `cast mcp call` uses
// (/cli/mcp/describe, /cli/mcp/call), signed in as the machine already is. So the
// agent config holds no key and no token, and the server's own key stays with
// the backend.
//
// Rules this file keeps:
//  - stdout carries JSON-RPC and nothing else. Every log line goes to stderr.
//  - A request the server would start on its own (sampling, elicitation, roots)
//    never passes: the agent's own request of that name is method-not-found.
//  - A notification, a line with no id, gets no reply, whatever its method.
//  - A line is at most MAX_LINE_CHARS long. What is past that, up to the next
//    newline, is dropped as it arrives, so a client that never sends a newline
//    cannot make this process hold it all.
//  - tools/list is answered within LIST_DEADLINE_MS whatever the backend does:
//    a definition not read in time is listed as its summary with an open schema.
//  - The gateway refusing a call, a server failing, an expired sign-in or no
//    network is a tool result with isError, written so the agent can tell its
//    user what to do. None of it ends this process: only the end of stdin does.
import type { Readable, Writable } from "node:stream";
import type { McpCallResult, McpToolDefinition } from "@codecast/shared/contracts/mcpGateway";

/** The two things the stand-in asks of the gateway. The command wires them to the HTTP routes. */
export interface McpGateway {
  describe(tool?: string): Promise<{ tool?: McpToolDefinition; tools?: Array<{ name: string; summary?: string }> }>;
  call(tool: string, args: Record<string, unknown>): Promise<McpCallResult>;
}

export interface ConnectIO {
  input: Readable;
  output: Writable;
  log: (line: string) => void;
}

/** The protocol revision this answers with when a client asks for one it does not know. */
export const MCP_PROTOCOL_VERSION = "2025-06-18";
// 2025-03-26 is left out on purpose: a server that speaks it must accept JSON-RPC batches, and this one does not.
const KNOWN_PROTOCOLS = new Set(["2024-11-05", "2025-06-18"]);
/** The revision a client that asked for 2025-03-26 gets: older clients know it and it needs no batches, while 2025-06-18 is one they may reject. */
const BEFORE_BATCHES = "2024-11-05";
const answerProtocol = (asked: string) => (KNOWN_PROTOCOLS.has(asked) ? asked : asked === "2025-03-26" ? BEFORE_BATCHES : MCP_PROTOCOL_VERSION);
/** Definitions fetched at once when a client lists tools: one request per tool. */
const LIST_PARALLEL = 8;
/** One deadline for the whole tools/list answer. Clients wait a minute or less for it, and a hung backend must not be what they wait on. */
export const LIST_DEADLINE_MS = 20_000;
/** The longest line this reads, in characters. The backend refuses arguments over 32 KB, so no real request comes near it. */
export const MAX_LINE_CHARS = 1_000_000;

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INVALID_REQUEST = -32600;
const PARSE_ERROR = -32700;
const INTERNAL = -32603;

type Id = string | number | null;
type Request = { jsonrpc?: string; id?: Id; method?: unknown; params?: unknown };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What a failed gateway request means for the person at this machine, as one sentence the agent can pass on. */
export function describeGatewayFailure(server: string, err: unknown): string {
  const status = (err as { status?: number } | null)?.status;
  const message = err instanceof Error ? err.message : String(err);
  if ((err as { code?: string } | null)?.code === "not_signed_in") return message;
  // The routes answer a missing or bad sign-in as 401 or, through the cli route wrapper, a 200 whose error starts "Unauthorized".
  if (status === 401 || /^unauthorized\b/i.test(message.trim())) {
    return "This machine's Codecast sign-in has expired or was removed. A person runs `cast auth` here, then the agent calls the tool again.";
  }
  if (status === undefined) {
    return `Codecast could not be reached from this machine (${message}). Check the network and call the tool again.`;
  }
  if (status >= 500 || status === 429) return `Codecast is busy or down right now (${message}). Call the tool again in a minute.`;
  return `Codecast did not run the call on ${server}: ${message}`;
}

/** An error the stand-in's gateway raises before any request: this machine holds no sign-in. */
export function notSignedIn(): Error {
  return Object.assign(new Error("This machine is not signed in to Codecast. A person runs `cast auth` here, then the agent calls the tool again."), { code: "not_signed_in" });
}

function toolResult(text: string, isError: boolean) {
  return { content: [{ type: "text", text }], isError };
}

async function inBatches<T, R>(items: T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(run))));
  return out;
}

/** `work`, or a rejection once `ms` have passed. The work itself is left to end on its own timeout. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer after ${Math.round(ms / 1000)} s`)), Math.max(0, ms));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * The tools of the server as MCP lists them: the stored definition a person approved, or the summary alone when it cannot be read.
 * All of it is answered within `deadlineMs`: tools whose definition is not in by then are listed as their summary.
 */
async function listTools(gateway: McpGateway, log: ConnectIO["log"], deadlineMs: number) {
  const until = Date.now() + deadlineMs;
  const { tools = [] } = await within(gateway.describe(), deadlineMs);
  return inBatches(tools, LIST_PARALLEL, async (t) => {
    const open = { name: t.name, ...(t.summary ? { description: t.summary } : {}), inputSchema: { type: "object" } };
    // Past the deadline the rest are not asked at all, so a sick backend never gets them all at once.
    if (until - Date.now() <= 0) return open;
    try {
      const def = (await within(gateway.describe(t.name), until - Date.now())).tool;
      if (def) {
        let inputSchema: unknown = { type: "object" };
        try {
          const parsed = JSON.parse(def.input_schema_json);
          if (isObject(parsed)) inputSchema = parsed;
        } catch {
          // A schema that is not JSON is listed as an open object: the call is still checked on the backend.
        }
        return { name: def.name, ...(def.description ? { description: def.description } : {}), inputSchema };
      }
    } catch (err) {
      log(`definition of ${t.name} not read: ${err instanceof Error ? err.message : String(err)}`);
    }
    return open;
  });
}

/**
 * Serve one stdio session until its input ends. Resolves then, never rejects: a
 * line that is not JSON gets a parse error, and any failure behind a request is
 * its answer. Requests run at once and are answered as each finishes, so a slow
 * call never holds back a ping or a list. At the end of input it waits for every
 * request still running.
 */
export async function serveMcpConnect(server: string, gateway: McpGateway, io: ConnectIO, info: { version: string; listDeadlineMs?: number }): Promise<void> {
  const send = (message: object) => {
    io.output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  const fail = (id: Id, code: number, message: string) => send({ id, error: { code, message } });

  const handle = async (line: string) => {
    let request: Request;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isObject(parsed)) return fail(null, INVALID_REQUEST, "A request is a JSON object");
      request = parsed as Request;
    } catch {
      return fail(null, PARSE_ERROR, "Parse error: a request is one line of JSON");
    }
    // A reply to a request this server never made (it starts none): no answer is owed.
    if (request.method === undefined && ("result" in request || "error" in request)) return;
    // An id is a string or a number. Anything else, null included, is not a request this can answer under that id.
    const hasId = "id" in request;
    const idOk = typeof request.id === "string" || typeof request.id === "number";
    if (typeof request.method !== "string") return fail(idOk ? (request.id as Id) : null, INVALID_REQUEST, "A request names its method as a string");
    if (hasId && !idOk) return fail(null, INVALID_REQUEST, "A request id is a string or a number");
    // A notification has no id and is never answered, whatever its method.
    if (!hasId) return;
    const id = request.id as Id;
    const params = isObject(request.params) ? request.params : {};
    try {
      switch (request.method) {
        case "initialize": {
          const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
          return send({
            id,
            result: {
              protocolVersion: answerProtocol(asked),
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: `codecast-${server}`, version: info.version },
              instructions: `Tools of the shared MCP server ${server}. Codecast makes each call with the server's key, which this machine never holds.`,
            },
          });
        }
        case "ping":
          return send({ id, result: {} });
        case "tools/list": {
          try {
            return send({ id, result: { tools: await listTools(gateway, io.log, info.listDeadlineMs ?? LIST_DEADLINE_MS) } });
          } catch (err) {
            return fail(id, INTERNAL, describeGatewayFailure(server, err));
          }
        }
        case "tools/call": {
          const name = params.name;
          const args = params.arguments ?? {};
          if (typeof name !== "string" || !name) return fail(id, INVALID_PARAMS, "tools/call needs the name of a tool");
          if (!isObject(args)) return fail(id, INVALID_PARAMS, "The arguments of a tool call are a JSON object");
          try {
            const res = await gateway.call(name, args);
            const cut = res.truncated ? `\n(the answer was cut: it was ${res.bytes} bytes)` : "";
            return send({ id, result: toolResult(`${res.text}${cut}`, Boolean(res.is_error)) });
          } catch (err) {
            io.log(`call ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
            return send({ id, result: toolResult(describeGatewayFailure(server, err), true) });
          }
        }
        default:
          return fail(id, METHOD_NOT_FOUND, `Method not found: ${request.method}`);
      }
    } catch (err) {
      io.log(`request ${request.method} failed: ${err instanceof Error ? err.message : String(err)}`);
      fail(id, INTERNAL, "Internal error in cast mcp connect");
    }
  };

  let pending = "";
  // Set while the rest of a line past the cap is being dropped, up to its newline.
  let dropping = false;
  const running = new Set<Promise<void>>();
  const enqueue = (line: string) => {
    if (!line.trim()) return;
    const run: Promise<void> = handle(line.trim()).catch((err) => io.log(`line not handled: ${err instanceof Error ? err.message : String(err)}`)).finally(() => running.delete(run));
    running.add(run);
  };
  // Takes the part of a line that arrived, up to its newline or the end of the chunk. Past the cap it keeps nothing.
  const take = (part: string) => {
    if (dropping) return;
    if (pending.length + part.length > MAX_LINE_CHARS) {
      pending = "";
      dropping = true;
      fail(null, INVALID_REQUEST, `A request is one line of at most ${MAX_LINE_CHARS} characters`);
      return;
    }
    pending += part;
  };
  io.input.setEncoding("utf8");
  await new Promise<void>((resolve) => {
    io.input.on("data", (chunk: string) => {
      let from = 0;
      let nl: number;
      while ((nl = chunk.indexOf("\n", from)) >= 0) {
        take(chunk.slice(from, nl));
        if (!dropping) enqueue(pending);
        pending = "";
        dropping = false;
        from = nl + 1;
      }
      take(chunk.slice(from));
    });
    io.input.on("end", () => {
      enqueue(pending);
      pending = "";
      resolve();
    });
    io.input.on("error", () => resolve());
  });
  while (running.size) await Promise.all([...running]);
}
