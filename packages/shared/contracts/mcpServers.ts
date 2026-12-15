// Shared MCP servers (docs/architecture/shared-mcp-servers.md): what the backend,
// the CLI and the web agree on before any call is made. Pure: names, the header
// a key travels in, the tools a server lists and the rows every surface sees.
// A leaf with no imports.

/** A server is named by what an agent types after `cast mcp connect`: short, lowercase, one word. */
export const MCP_SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,38}[a-z0-9]$|^[a-z0-9]$/;
export const MCP_DEFAULT_AUTH_HEADER = "Authorization";
export const MCP_DEFAULT_AUTH_SCHEME = "Bearer";
/** More tools than this from one server is a misbehaving server, not a catalog. */
export const MCP_MAX_TOOLS = 200;
export const MCP_MAX_DESCRIPTION_CHARS = 2000;
/** A tool's input schema as JSON text. A larger one is replaced by a bare object schema (see normalizeTools). */
export const MCP_MAX_SCHEMA_CHARS = 16_000;
export const MCP_MAX_KEY_CHARS = 4096;
const MAX_TOOL_NAME_CHARS = 128;

export function serverNameProblem(name: string): string | null {
  if (!MCP_SERVER_NAME_RE.test(name)) {
    return "A server name is 1 to 40 lowercase letters, digits, dashes or underscores, starting and ending with a letter or digit";
  }
  return null;
}

/** Headers codecast or the transport sets: a key can never travel in one of these. */
const RESERVED_HEADERS = new Set([
  "host", "content-type", "content-length", "accept", "connection", "keep-alive", "transfer-encoding", "te", "trailer",
  "upgrade", "expect", "cookie", "set-cookie", "origin", "mcp-session-id", "mcp-protocol-version", "last-event-id",
]);
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const PLAIN_ASCII_RE = /^[\x21-\x7e]+$/;

/** The header the key travels in, or why it may not. `Authorization` is the default; `X-Api-Key` and the like are common. */
export function authHeaderProblem(name: string): string | null {
  if (!HEADER_NAME_RE.test(name)) return "The key's header is not a valid header name";
  const lower = name.toLowerCase();
  if (RESERVED_HEADERS.has(lower) || lower.startsWith("proxy-") || lower.startsWith("sec-")) {
    return `${name} is set by codecast or the transport, so a key cannot travel in it`;
  }
  return null;
}

/** The word before the key in the header (`Bearer`), none at all for a raw key header. */
export function authSchemeProblem(scheme: string): string | null {
  if (scheme === "") return null;
  return scheme.length <= 32 && PLAIN_ASCII_RE.test(scheme) ? null : "The scheme is one plain ASCII word, or empty for none";
}

/** A key goes into one header line: any whitespace or control character in it would split or smuggle one. */
export function keyValueProblem(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return "The key is empty";
  if (value.length > MCP_MAX_KEY_CHARS) return `A key is at most ${MCP_MAX_KEY_CHARS} characters`;
  if (!PLAIN_ASCII_RE.test(value)) return "The key must be one line of plain ASCII with no spaces";
  return null;
}

/** The header value a key becomes: `Bearer <key>`, or the bare key when the scheme is empty. */
export function authHeaderValue(scheme: string, key: string): string {
  return scheme ? `${scheme} ${key}` : key;
}

export type DiscoveredTool = {
  name: string;
  description?: string;
  /** The tool's input schema as JSON text, so a schema of any shape is one string to store. */
  input_schema_json: string;
  /** The server's own claim that the tool changes nothing. It suggests a default and decides nothing. */
  read_only_hint?: boolean;
};

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

/**
 * The tools a `tools/list` answer holds, as rows. A listing is a server's
 * claim, so everything is bounded and re-shaped here: a tool without a usable
 * name is dropped, a repeated name keeps its first row, text is cut, and a
 * schema too big to store becomes a bare object schema (the tool stays
 * listed). Nothing in a row says the tool is allowed: that is a person's.
 */
export function normalizeTools(raw: unknown): DiscoveredTool[] {
  const out: DiscoveredTool[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!isObj(item) || typeof item.name !== "string") continue;
    const name = item.name;
    if (!name || name.length > MAX_TOOL_NAME_CHARS || !/^[\x21-\x7e]+$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    let schema = "{\"type\":\"object\"}";
    try {
      const json = JSON.stringify(item.inputSchema);
      if (json && isObj(item.inputSchema) && json.length <= MCP_MAX_SCHEMA_CHARS) schema = json;
    } catch {
      // A cyclic or unserializable schema is the bare one.
    }
    const annotations = isObj(item.annotations) ? item.annotations : {};
    out.push({
      name,
      description: typeof item.description === "string" ? item.description.slice(0, MCP_MAX_DESCRIPTION_CHARS) : undefined,
      input_schema_json: schema,
      read_only_hint: typeof annotations.readOnlyHint === "boolean" ? annotations.readOnlyHint : undefined,
    });
    if (out.length >= MCP_MAX_TOOLS) break;
  }
  return out;
}

/** What `cast mcp ls` and a settings page draw for a server. Built field by field in mcpServers.ts, so a new column never leaks by default. */
export type McpServerRow = {
  _id: string;
  short_id: string;
  name: string;
  /** The host alone, for every member. */
  host: string;
  /** The full address, for the workspace's admins only: a path may carry more than a host name. */
  url?: string;
  workspace: string;
  team_id?: string;
  can_manage: boolean;
  auth_header: string;
  auth_scheme: string;
  has_key: boolean;
  tools_total: number;
  tools_enabled: number;
  refreshed_at?: number;
  last_error?: string;
  created_at: number;
};

export type McpToolRow = {
  name: string;
  description?: string;
  enabled: boolean;
  /** The server's claim. A person still turns the tool on. */
  read_only_hint?: boolean;
  enabled_by_name?: string;
  enabled_at?: number;
  /** When a refresh found the server had changed this tool after a person turned it on, and turned it off. Cleared when a person turns it on again. */
  changed_at?: number;
};

const stable = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(stable) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, stable((value as Record<string, unknown>)[k])]))
    : value;

/**
 * A hash of a tool's whole definition as stored: name, description, input
 * schema (key order ignored) and the server's readOnlyHint. A person's
 * approval is of this definition. A refresh that sees another hash turns the
 * tool off, and the gateway calls a tool only while the hash of what it serves
 * equals the one approved.
 */
export async function toolDefinitionHash(tool: { name: string; description?: string; input_schema_json: string; read_only_hint?: boolean }): Promise<string> {
  let schema: unknown = tool.input_schema_json;
  try {
    schema = stable(JSON.parse(tool.input_schema_json));
  } catch {
    // An unparsable schema hashes as the text it is.
  }
  const text = JSON.stringify([tool.name, tool.description ?? null, schema, tool.read_only_hint ?? null]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
