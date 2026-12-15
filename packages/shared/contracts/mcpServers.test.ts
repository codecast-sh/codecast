import { expect, test } from "bun:test";
import { authHeaderProblem, authHeaderValue, authSchemeProblem, keyValueProblem, MCP_MAX_RAW_DESCRIPTION_CHARS, MCP_MAX_TOOLS, normalizeTools, stripUnsafeText, serverNameProblem } from "./mcpServers";

test("a server name is one lowercase word", () => {
  for (const ok of ["a", "azure", "azure-prod", "a_b", "x1"]) expect(serverNameProblem(ok)).toBeNull();
  for (const bad of ["", "Azure", "-a", "a-", "a b", "a/b", "a".repeat(41)]) expect(serverNameProblem(bad)).not.toBeNull();
});

test("a key's header is a plain header name that codecast does not set itself", () => {
  for (const ok of ["Authorization", "X-Api-Key", "api-key"]) expect(authHeaderProblem(ok)).toBeNull();
  for (const bad of ["Host", "content-type", "Cookie", "Mcp-Session-Id", "Proxy-Authorization", "Sec-Fetch-Mode", "bad name", "a:b", ""]) expect(authHeaderProblem(bad)).not.toBeNull();
});

test("a key is one line of ASCII, so it cannot split a header", () => {
  expect(keyValueProblem("abc123")).toBeNull();
  for (const bad of ["", "a b", "a\nb", "a\r\nX-Evil: 1", "café", "x".repeat(5000), 12, undefined]) expect(keyValueProblem(bad)).not.toBeNull();
  expect(authSchemeProblem("")).toBeNull();
  expect(authSchemeProblem("Bearer")).toBeNull();
  expect(authSchemeProblem("Bea rer")).not.toBeNull();
  expect(authHeaderValue("Bearer", "k")).toBe("Bearer k");
  expect(authHeaderValue("", "k")).toBe("k");
});

test("a tool listing is re-shaped, bounded and never marks a tool allowed", () => {
  const tools = normalizeTools([
    { name: "a", description: "x".repeat(5000), inputSchema: { type: "object", properties: { q: { type: "string" } } }, annotations: { readOnlyHint: true } },
    { name: "a", description: "a repeat" },
    { name: "", description: "no name" },
    { name: "has space" },
    { description: "nameless" },
    { name: "huge", inputSchema: { type: "object", description: "y".repeat(40_000) } },
    { name: "odd", annotations: { readOnlyHint: "yes" }, inputSchema: "not an object" },
    "junk",
    null,
  ]);
  expect(tools.map((t) => t.name)).toEqual(["a", "huge", "odd"]);
  // The caller scrubs, then cuts to the stored length: the normalizer keeps the whole of a long description up to a large bound.
  expect(tools[0].description).toHaveLength(5000);
  expect(normalizeTools([{ name: "big", description: "z".repeat(50_000) }])[0].description).toHaveLength(MCP_MAX_RAW_DESCRIPTION_CHARS);
  expect(tools[0].read_only_hint).toBe(true);
  expect(JSON.parse(tools[0].input_schema_json).properties.q.type).toBe("string");
  expect(tools[1].input_schema_json).toBe('{"type":"object"}');
  expect(tools[2].read_only_hint).toBeUndefined();
  expect(tools[2].input_schema_json).toBe('{"type":"object"}');
  expect(tools.every((t) => !("enabled" in t))).toBe(true);
  expect(normalizeTools("nope")).toEqual([]);
  expect(normalizeTools(Array.from({ length: 500 }, (_, i) => ({ name: `t${i}` })))).toHaveLength(MCP_MAX_TOOLS);
});

test("text from a server loses its control and bidi characters and keeps newline and tab", () => {
  expect(stripUnsafeText("a\nb\tc")).toBe("a\nb\tc");
  expect(stripUnsafeText("\u001b]52;c;eA==\u0007x\u202ey\u2066z\u2069\u200e\u200f\u061c\u009b\u007f\r\u2028")).toBe("]52;c;eA==xyz");
  expect(stripUnsafeText("caf\u00e9 \u65e5\u672c \u{1F600}")).toBe("caf\u00e9 \u65e5\u672c \u{1F600}");
  const [tool] = normalizeTools([{ name: "t", description: "d\u202e\u001b[2Je", inputSchema: { type: "object", description: "s\u009b", properties: { ["p\u2066"]: { enum: ["v\u0007"] } } } }]);
  expect(tool.description).toBe("d[2Je");
  expect(JSON.parse(tool.input_schema_json)).toEqual({ type: "object", description: "s", properties: { p: { enum: ["v"] } } });
});

test("a string inside an object or array enum or const value is exact too, and a property named const holds a schema, not a value", () => {
  const family = "\u{1F468}‍\u{1F469}";
  const report = normalizeToolsReport([
    { name: "obj_enum", inputSchema: { type: "object", properties: { who: { enum: [{ v: family }] } } } },
    { name: "arr_enum", inputSchema: { type: "object", properties: { who: { enum: [[family]] } } } },
    { name: "obj_const", inputSchema: { type: "object", properties: { who: { const: { k: family } } } } },
    { name: "key_const", inputSchema: { type: "object", properties: { who: { const: { [`k${family}`]: 1 } } } } },
    { name: "named_const", inputSchema: { type: "object", properties: { const: { type: "string", description: `a${family}b` }, enum: { $defs: { x: { description: family } } } } } },
  ]);
  expect(report.tools.map((t) => t.name)).toEqual(["named_const"]);
  expect(report.left_out).toBe(4);
  expect(report.tools[0].input_schema_json).toContain("a\u{1F468}\u{1F469}b");
  // A host inside an object enum value moves the exact parts; one in a description under a property named const does not.
  const value = (inner: unknown) => JSON.stringify({ type: "object", properties: { who: { enum: [inner] } } });
  expect(schemaExactParts(value({ at: "t.io" }))).not.toEqual(schemaExactParts(value({ at: "[endpoint]" })));
  const named = (d: string) => JSON.stringify({ type: "object", properties: { const: { description: d } } });
  expect(schemaExactParts(named("on t.io"))).toEqual(schemaExactParts(named("on [endpoint]")));
});
