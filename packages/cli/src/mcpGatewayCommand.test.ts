// `cast mcp call | describe | calls`: what each verb posts (the session it runs
// in rides along), how an answer and a refusal print, and how the log reads.
import { describe, expect, test } from "bun:test";
import { formatCalls, formatDefinition, plain } from "./mcpGatewayCommand.js";
import { useCliHarness } from "./externalDataCli.testHarness.js";
import type { McpCallRow } from "@codecast/shared/contracts/mcpGateway";

const TEAMS = { teams: [{ _id: "team1", name: "Acme" }], user_id: "u1" };
const call = (over: Partial<McpCallRow> = {}): McpCallRow => ({ _id: "c1", tool: "list_groups", person: "Ben", via: "token", status: "ok", ms: 120, bytes: 2048, arg_bytes: 0, at: Date.now() - 5 * 60_000, ...over });
const SCHEMA = { type: "object", properties: { top: { type: "number" }, deep: { type: "boolean" }, name: { type: "string" } } };

describe("lines", () => {
  test("the log reads as who, which tool, how it ended and how big, and says what it never holds", () => {
    const text = formatCalls("azure", [
      call({ session: "jx7ana1" }),
      call({ status: "denied", tool: "delete_group", error: "delete_group is off: a person turns it on in the app", ms: 0, bytes: 0 }),
      call({ status: "limited", repeats: 4, error: "Too many calls from this session: 30 a minute. Try again in 20 seconds", ms: 0, bytes: 0 }),
    ]);
    expect(text).toMatch(/ok\s+list_groups\s+Ben \(jx7ana1\) by token\s+120 ms, 2048 bytes/);
    expect(text).toMatch(/denied\s+delete_group\s+Ben by token\s+delete_group is off/);
    expect(text).toMatch(/limited\s+list_groups\s+Ben by token x4/);
    expect(text).toContain("Arguments and answers are never recorded");
    // A call that named no session is marked, since the session is the client's word.
    expect(formatCalls("azure", [call({ session: undefined, no_session: true })])).toMatch(/Ben \(no session\) by token/);
    expect(formatCalls("azure", [call({ session: "jx7ana1" })])).not.toContain("no session");
    expect(formatCalls("azure", [])).toBe("No calls to azure in the last 30 days");
  });

  test("a name a caller made up can neither forge a line nor move the cursor", () => {
    const forged = "x\u001b[2K\rok     list_groups\nok     delete_group\u0007";
    const text = formatCalls("azure", [call({ tool: forged, status: "denied", error: "bad\u001b]8;;http://e.example\u0007 link", person: "Be\nn", session: "s\u009b1" })]);
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f-\u009f]/);
    expect(text.split("\n")).toHaveLength(2);
    expect(text).toContain("\\x1b[2K\\x0dok     list_groups\\x0aok     delete_group\\x07");
    expect(plain("plain text, caf\u00e9")).toBe("plain text, caf\u00e9");
    // The same characters the shared rule strips: the bidi marks, overrides and isolates and the C1 range, and a name's own lines.
    expect(plain("a\u202eb\u2066c\u2069d\u200ee\u200ff\u061cg\u0085h\u2028i")).toBe("a\\u202eb\\u2066c\\u2069d\\u200ee\\u200ff\\u061cg\\x85h\\u2028i");
    expect(plain("two\nlines\there")).toBe("two\\x0alines\\x09here");
    expect(plain("two\nlines\there", true)).toBe("two\nlines\there");
    // Characters nobody sees and a model reads: tags (astral), zero-width, the BOM.
    expect(plain("a\u{e0041}b\u200bc\u200dd\u2060e\ufeff")).toBe("a\\u{e0041}b\\u200bc\\u200dd\\u2060e\\ufeff");
    expect(plain("hello \u{1F600} caf\u00e9")).toBe("hello \u{1F600} caf\u00e9");
    const bidi = formatCalls("azure", [call({ person: "Ben\u202e" + "ok     delete_group", tool: "list_groups\u2066" })]);
    expect(bidi).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
    expect(bidi).toContain("Ben\\u202eok");
  });

  test("a definition prints the tool, the server's claim as a claim, its text and its schema", () => {
    const text = formatDefinition("azure", { name: "list_groups", description: "List resource groups", input_schema_json: JSON.stringify(SCHEMA), read_only_hint: true });
    expect(text).toContain("azure.list_groups");
    expect(text).toContain("server says read only");
    expect(text).toContain("List resource groups");
    expect(text).toContain('"top"');
  });
});

describe("cast mcp on the wire", () => {
  const h = useCliHarness("mcp", async () => {
    const { registerMcpCommand } = await import("./mcpCommand.js");
    return (program, deps) => registerMcpCommand(program, deps, { readKey: async () => "unused" });
  });

  test("call posts the arguments, the session it runs in and the workspace asked for, and prints only the answer", async () => {
    h.answer = (p) => (p === "/cli/teams" ? TEAMS : { text: "groups: prod-east", is_error: false, truncated: false, bytes: 17, ms: 40 });
    await h.run("call", "azure", "list_groups", "--args", '{"top":3}', "--team", "Acme");
    expect(h.calls.at(-1)).toEqual({ path: "/cli/mcp/call", body: { name: "azure", tool: "list_groups", args_json: '{"top":3}', conversation_id: "s1", team_id: "team1" } });
    expect(h.out()).toBe("groups: prod-east");
  });

  test("--arg is read by the type the stored definition declares, and --args and --arg together keep the later", async () => {
    h.answer = (p) => (p === "/cli/mcp/describe" ? { server: "azure", tool: { name: "list_groups", input_schema_json: JSON.stringify(SCHEMA) } } : { text: "ok", is_error: false, truncated: false, bytes: 2, ms: 1 });
    await h.run("call", "azure", "list_groups", "--arg", "top=3", "--arg", "deep=true", "--arg", "name=7", "--args", '{"top":1,"x":"y"}');
    expect(h.calls.map((c) => c.path)).toEqual(["/cli/mcp/describe", "/cli/mcp/call"]);
    expect(h.calls[0].body).toEqual({ name: "azure", tool: "list_groups", conversation_id: "s1" });
    expect(JSON.parse(h.calls[1].body.args_json)).toEqual({ top: 3, x: "y", deep: true, name: "7" });
    await expect(h.run("call", "azure", "list_groups", "--arg", "top=many")).rejects.toThrow(/exit 1/);
  });

  test("a refusal prints as the sentence it is and sends nothing more, and a call with no arguments sends an empty object", async () => {
    h.answer = () => ({ error: "delete_group is off: a person turns it on in the app, under Settings, Shared MCP servers" });
    await expect(h.run("call", "azure", "delete_group")).rejects.toThrow(/exit 1/);
    expect(h.out()).toContain("delete_group is off");
    expect(h.calls.at(-1)!.body.args_json).toBe("{}");
  });

  test("a tool that reports its own failure prints its text and fails the command", async () => {
    h.answer = () => ({ text: "no such group", is_error: true, truncated: false, bytes: 13, ms: 5 });
    const before = process.exitCode;
    await h.run("call", "azure", "list_groups");
    expect(h.out()).toBe("no such group");
    expect(process.exitCode).toBe(1);
    process.exitCode = before;
  });

  test("what a server wrote prints with its control and bidi characters shown, never acted on", async () => {
    const dirty = "head\u001b]52;c;ZXZpbA==\u0007 rlo\u202eevil c1\u009b31m\nline two\tcol";
    const unsafe = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
    h.answer = () => ({ text: dirty, is_error: false, truncated: false, bytes: 40, ms: 5 });
    await h.run("call", "azure", "list_groups");
    expect(unsafe.test(h.out())).toBe(false);
    expect(h.out()).toContain("head\\x1b]52;c;ZXZpbA==\\x07 rlo\\u202eevil c1\\x9b31m\nline two\tcol");
    h.answer = () => ({ server: "azure", tool: { name: "list_groups", description: dirty, input_schema_json: JSON.stringify({ description: "s\u202ex\u009b" }), read_only_hint: false } });
    await h.run("describe", "azure", "list_groups");
    expect(unsafe.test(h.out())).toBe(false);
    expect(h.out()).toContain("rlo\\u202eevil");
    h.answer = () => ({ server: "azure", tools: [{ name: "list_groups\u001b[2J", summary: dirty }] });
    await h.run("describe", "azure");
    expect(unsafe.test(h.out())).toBe(false);
    expect(h.out()).not.toContain("\n    ");
  });

  test("a cut answer says so without adding to what an agent reads", async () => {
    h.answer = () => ({ text: "partial", is_error: false, truncated: true, bytes: 90_000, ms: 5 });
    await h.run("call", "azure", "list_groups");
    expect(h.out()).toContain("partial");
    expect(h.out()).toContain("the answer was cut: it was 90000 bytes");
  });

  test("describe asks for one tool or for the list, with the session, and calls reads the log by name", async () => {
    h.answer = (p) => (p === "/cli/mcp/describe" ? { server: "azure", tools: [{ name: "list_groups", summary: "List resource groups" }] } : { server: "azure", calls: [call()] });
    await h.run("describe", "azure");
    expect(h.calls.at(-1)).toEqual({ path: "/cli/mcp/describe", body: { name: "azure", conversation_id: "s1" } });
    expect(h.out()).toContain("list_groups");
    await h.run("describe", "azure", "list_groups");
    expect(h.calls.at(-1)!.body).toEqual({ name: "azure", tool: "list_groups", conversation_id: "s1" });
    await h.run("calls", "azure", "--limit", "5");
    expect(h.calls.at(-1)).toEqual({ path: "/cli/mcp/calls", body: { name: "azure", limit: 5 } });
    expect(h.out()).toContain("Ben");
    h.answer = () => ({ error: "Only a team admin reads the call log" });
    await expect(h.run("calls", "azure")).rejects.toThrow(/exit 1/);
  });
});
