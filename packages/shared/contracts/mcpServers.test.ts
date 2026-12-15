import { expect, test } from "bun:test";
import { authHeaderProblem, authHeaderValue, authSchemeProblem, keyValueProblem, MCP_MAX_TOOLS, normalizeTools, serverNameProblem } from "./mcpServers";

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
  expect(tools[0].description).toHaveLength(2000);
  expect(tools[0].read_only_hint).toBe(true);
  expect(JSON.parse(tools[0].input_schema_json).properties.q.type).toBe("string");
  expect(tools[1].input_schema_json).toBe('{"type":"object"}');
  expect(tools[2].read_only_hint).toBeUndefined();
  expect(tools[2].input_schema_json).toBe('{"type":"object"}');
  expect(tools.every((t) => !("enabled" in t))).toBe(true);
  expect(normalizeTools("nope")).toEqual([]);
  expect(normalizeTools(Array.from({ length: 500 }, (_, i) => ({ name: `t${i}` })))).toHaveLength(MCP_MAX_TOOLS);
});
