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
/** What `normalizeTools` keeps of a description before the caller scrubs it. The scrub comes first and the cut to MCP_MAX_DESCRIPTION_CHARS after, so a key that straddles the stored length is found whole. */
export const MCP_MAX_RAW_DESCRIPTION_CHARS = 20_000;
/** What a list draws of a description: its first line, cut. */
export const MCP_SUMMARY_CHARS = 200;
/** A tool's input schema as JSON text. A larger one is replaced by a bare object schema (see normalizeTools). */
export const MCP_MAX_SCHEMA_CHARS = 16_000;
export const MCP_MAX_KEY_CHARS = 4096;
/** A shorter key cannot be told from ordinary words in what a server writes back, so it could not be kept out of it (and a three character key would redact common words and drop every tool named with it). */
export const MCP_MIN_KEY_CHARS = 8;
const MAX_TOOL_NAME_CHARS = 128;

/**
 * Characters text from outside must not carry into a terminal, a log line, a
 * screen or a model's reading of a definition: C0 and C1 controls (an escape
 * that moves the cursor, an OSC 52 clipboard write, a bell, a carriage return),
 * DEL, the line and paragraph separators, the bidi marks, overrides and
 * isolates (U+202E reorders the text a person approves), the zero-width
 * characters (U+200B to U+200D, U+2060) and U+FEFF, which split a word or a key
 * without showing, and the Unicode tag block (U+E0000 to U+E007F) and the
 * variation selectors supplement (U+E0100 to U+E01EF), which are invisible to a
 * person and read by a model, so a server could hide instructions in them.
 * Newline and tab are not in it. U+200D is stripped everywhere, so an emoji
 * sequence joined by it reads as its parts. A source for a RegExp with the `u`
 * flag (see `mcpUnsafeTextRe`). One rule here, so the server, the CLI and the
 * web cannot drift apart.
 */
export const MCP_UNSAFE_TEXT_CHARS = "[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2060\\u2066-\\u2069\\ufeff\\u{e0000}-\\u{e007f}\\u{e0100}-\\u{e01ef}]";

/** A global `u` RegExp over the unsafe characters, and over `also` (a class or alternative) when given. */
export function mcpUnsafeTextRe(also?: string): RegExp {
  return new RegExp(also ? `${MCP_UNSAFE_TEXT_CHARS}|${also}` : MCP_UNSAFE_TEXT_CHARS, "gu");
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * The text with every unsafe character taken out and every lone half of a
 * surrogate pair made U+FFFD, which is what the database would store (it refuses
 * the lone half), so the text that is hashed is the text that is stored.
 * Newline and tab stay.
 */
export function stripUnsafeText(text: string): string {
  return text.replace(LONE_SURROGATE, "\ufffd").replace(mcpUnsafeTextRe(), "");
}

/** Cut `s` to at most `max` UTF-16 units without leaving half of a surrogate pair at the end. */
export function clipWellFormed(s: string, max: number): string {
  if (s.length <= max) return s;
  const code = s.charCodeAt(max - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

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
  if (value.length < MCP_MIN_KEY_CHARS) return `A key is at least ${MCP_MIN_KEY_CHARS} characters: a shorter one cannot be kept out of what a server writes back`;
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
 * A schema's strings without the unsafe characters, as JSON text. JSON text
 * escapes a control character but not a C1 one or a bidi mark, so the parsed
 * values are cleaned, not the text. A property name is an identifier the model
 * sends back and the server matches, and so are the values of the keywords in
 * EXACT_KEYWORDS (`enum`, `const`, a `pattern` a value is checked against): one
 * that would change is not rewritten (two names could merge, and the server
 * would not know the new name or value). "refuse" says to leave the
 * tool out. A schema nested past 100 levels is the bare one (null).
 */
function cleanSchema(json: string): string | "refuse" | null {
  // `names` is true for an object whose keys are names (a `properties` map), not keywords.
  const clean = (value: unknown, depth: number, names = false): unknown => {
    if (depth > 100) throw new Error("too deep");
    if (typeof value === "string") return stripUnsafeText(value);
    if (Array.isArray(value)) return value.map((v) => clean(v, depth + 1));
    if (isObj(value)) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => {
        if (stripUnsafeText(k) !== k) throw new UnsafeSchema();
        if (!names && EXACT_KEYWORDS.has(k)) return [k, exact(v, depth + 1)];
        return [k, clean(v, depth + 1, !names && NAME_MAPS.has(k))];
      }));
    }
    return value;
  };
  /** A value the model must send back as it is: a string anywhere in it that would change refuses the tool. */
  const exact = (value: unknown, depth: number): unknown => {
    if (depth > 100) throw new Error("too deep");
    if (typeof value === "string" && stripUnsafeText(value) !== value) throw new UnsafeSchema();
    if (Array.isArray(value)) value.forEach((v) => exact(v, depth + 1));
    else if (isObj(value)) for (const [k, v] of Object.entries(value)) exact(k, depth + 1), exact(v, depth + 1);
    return clean(value, depth);
  };
  try {
    return JSON.stringify(clean(JSON.parse(json), 0));
  } catch (error) {
    return error instanceof UnsafeSchema ? "refuse" : null;
  }
}

class UnsafeSchema extends Error {}

/**
 * Schema keywords whose strings a value is checked against or that name a
 * property: a rewritten pattern rejects the real value, a rewritten required
 * entry names no property. A scrub or strip that would change one leaves the
 * tool out, as for a property name.
 */
const EXACT_KEYWORDS = new Set(["enum", "const", "default", "pattern", "required"]);

/** Schema keywords whose object's keys are names a person chose, so a key there called `enum` or `const` is a name. */
const NAME_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

/**
 * What a model must send back exactly, in one comparable list: every property
 * name with its path, and every string inside an `enum`, `const`, `default`,
 * `pattern` or `required` value (EXACT_KEYWORDS), nested
 * ones and object keys too. The client compares
 * the list of the cleaned schema with the list of the same schema after its
 * scrub: a scrub that renamed a property after the host or the key, or changed a
 * value, leaves the tool out like the strip does. Null when the text is no object.
 */
export function schemaExactParts(json: string): string[] | null {
  const out: string[] = [];
  /** Every string under an exact keyword's value, keys included, with where it sits. */
  const leaves = (value: unknown, path: string[], depth: number): void => {
    if (depth > 100) return;
    if (typeof value === "string") out.push(JSON.stringify([...path, "=", value]));
    else if (Array.isArray(value)) value.forEach((v, i) => leaves(v, [...path, String(i)], depth + 1));
    else if (isObj(value)) for (const [k, v] of Object.entries(value)) out.push(JSON.stringify([...path, ":", k])), leaves(v, [...path, k], depth + 1);
  };
  const walk = (value: unknown, path: string[], depth: number, names = false): void => {
    if (depth > 100) return;
    if (Array.isArray(value)) value.forEach((v, i) => walk(v, [...path, String(i)], depth + 1));
    else if (isObj(value)) {
      for (const [k, v] of Object.entries(value)) {
        out.push(JSON.stringify([...path, k]));
        if (!names && EXACT_KEYWORDS.has(k)) leaves(v, [...path, k], depth + 1);
        walk(v, [...path, k], depth + 1, !names && NAME_MAPS.has(k));
      }
    }
  };
  try {
    const parsed = JSON.parse(json);
    if (!isObj(parsed)) return null;
    walk(parsed, [], 0);
    return out.sort();
  } catch {
    return null;
  }
}

/**
 * The tools a `tools/list` answer holds, as rows. A listing is a server's
 * claim, so everything is bounded and re-shaped here: a tool without a usable
 * name is dropped, a repeated name keeps its first row, text is cut, and a
 * schema too big to store becomes a bare object schema (the tool stays
 * listed), and unsafe characters are taken out of every string. A tool whose
 * schema has a property name with one in it is left out, as a tool whose name
 * holds the key is: its property would have to be renamed. A
 * description is cut at a large bound only: the caller scrubs it and then cuts
 * it to MCP_MAX_DESCRIPTION_CHARS, so a secret that straddles that length is
 * found whole. Nothing in a row says the tool is allowed: that is a person's.
 */
export function normalizeTools(raw: unknown): DiscoveredTool[] {
  return normalizeToolsReport(raw).tools;
}

/** `normalizeTools` and how many tools it left out for unsafe text (a name or a schema that could not be kept as the server sent it): the person is told, so a refresh that kept nothing does not read as a server with no tools. */
export function normalizeToolsReport(raw: unknown): { tools: DiscoveredTool[]; left_out: number } {
  const out: DiscoveredTool[] = [];
  let left_out = 0;
  const seen = new Set<string>();
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!isObj(item) || typeof item.name !== "string") continue;
    const name = item.name;
    if (!name || seen.has(name)) continue;
    if (name.length > MAX_TOOL_NAME_CHARS || !/^[\x21-\x7e]+$/.test(name)) {
      left_out++;
      continue;
    }
    seen.add(name);
    let schema = "{\"type\":\"object\"}";
    try {
      const json = JSON.stringify(item.inputSchema);
      if (json && isObj(item.inputSchema) && json.length <= MCP_MAX_SCHEMA_CHARS) {
        const cleaned = cleanSchema(json);
        if (cleaned === "refuse") {
          left_out++;
          continue;
        }
        schema = cleaned ?? schema;
      }
    } catch {
      // A cyclic or unserializable schema is the bare one.
    }
    const annotations = isObj(item.annotations) ? item.annotations : {};
    out.push({
      name,
      description: typeof item.description === "string" ? clipWellFormed(stripUnsafeText(item.description), MCP_MAX_RAW_DESCRIPTION_CHARS) : undefined,
      input_schema_json: schema,
      read_only_hint: typeof annotations.readOnlyHint === "boolean" ? annotations.readOnlyHint : undefined,
    });
    if (out.length >= MCP_MAX_TOOLS) break;
  }
  return { tools: out, left_out };
}

/** What `cast mcp ls` and a settings page draw for a server. Built field by field in mcpServers.ts, so a new column never leaks by default. */
export type McpServerRow = {
  _id: string;
  short_id: string;
  name: string;
  /** The host alone, for every member. */
  host: string;
  workspace: string;
  team_id?: string;
  can_manage: boolean;
  auth_header: string;
  auth_scheme: string;
  has_key: boolean;
  tools_total: number;
  tools_enabled: number;
  /** Tools the last refresh left out because their name or schema held unsafe text. Absent when none. */
  tools_left_out?: number;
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

/** The first non-empty line of a description, cut to what a list row holds. */
export function toolSummary(description: string | undefined): string | undefined {
  const line = description?.split("\n").map((l) => l.trim()).find(Boolean);
  return line ? clipWellFormed(line, MCP_SUMMARY_CHARS) : undefined;
}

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
