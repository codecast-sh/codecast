// `cast mcp`: what each verb posts, how a server and its tools read, and the
// key going to the backend from a hidden prompt and nowhere else.
import { describe, expect, test } from "bun:test";
import { formatServers, formatTools } from "./mcpCommand.js";
import { useCliHarness } from "./externalDataCli.testHarness.js";
import type { McpServerRow, McpToolRow } from "@codecast/shared/contracts/mcpServers";

const row = (over: Partial<McpServerRow> = {}): McpServerRow => ({
  _id: "m1", short_id: "mcp-1", name: "azure", host: "mcp.example.com", workspace: "team:t1", team_id: "t1", can_manage: true,
  auth_header: "Authorization", auth_scheme: "Bearer", has_key: true, tools_total: 4, tools_enabled: 1, created_at: 0, ...over,
});
const tool = (over: Partial<McpToolRow> = {}): McpToolRow => ({ name: "list_groups", enabled: false, ...over });

// Built at runtime: a literal key-shaped string in the source would trip secret scanners.
const KEY = `key-${crypto.randomUUID().replaceAll("-", "")}`;
const TEAMS = { teams: [{ _id: "team1", name: "Acme" }], user_id: "u1" };

describe("lines", () => {
  test("a server says where it lives, whether it has a key and how many tools are on", () => {
    const text = formatServers([row(), row({ short_id: "mcp-2", name: "docs", team_id: undefined, has_key: false, tools_total: 0, tools_enabled: 0, last_error: "The server refused the key (401)" })]);
    expect(text).toContain("azure");
    expect(text).toContain("mcp.example.com");
    expect(text).toContain("team, key set, 1/4 tools on");
    expect(text).toContain("personal, no key, tools not read yet");
    expect(text).toContain("last refresh failed: The server refused the key (401)");
    expect(formatServers([])).toContain("cast mcp add");
  });

  test("a tool is on or off, and the server's claim is only said as a claim", () => {
    const text = formatTools(row(), [tool({ read_only_hint: true }), tool({ name: "delete_group", enabled: true, enabled_by_name: "Ana", enabled_at: Date.now() })]);
    expect(text).toMatch(/off list_groups\s+server says read only/);
    expect(text).toMatch(/on\s+delete_group\s+turned on by Ana/);
    expect(text).toContain("each is your choice");
    expect(formatTools(row({ can_manage: false }), [])).toBe("azure lists no tools yet");
  });
});

describe("cast mcp on the wire", () => {
  const h = useCliHarness("mcp", async () => {
    const { registerMcpCommand } = await import("./mcpCommand.js");
    return (program, deps) => registerMcpCommand(program, deps, { readKey: async () => KEY });
  });

  test("ls posts the workspace it was asked for, and nothing when none was", async () => {
    h.answer = (p) => (p === "/cli/teams" ? TEAMS : [row()]);
    await h.run("ls", "--json");
    await h.run("ls", "--team", "Acme", "--json");
    await h.run("ls", "--personal", "--json");
    expect(h.calls.filter((c) => c.path === "/cli/mcp/list").map((c) => c.body)).toEqual([{}, { team_id: "team1" }, { personal: true }]);
  });

  test("add names its workspace, checks the name before sending, and says what comes next", async () => {
    h.answer = (p) => (p === "/cli/teams" ? TEAMS : { short_id: "mcp-3", name: "azure", host: "mcp.example.com" });
    await h.run("add", "azure", "https://mcp.example.com/azure", "--team", "Acme", "--header", "X-Api-Key", "--scheme", "none");
    expect(h.calls.at(-1)).toEqual({ path: "/cli/mcp/add", body: { name: "azure", url: "https://mcp.example.com/azure", auth_header: "X-Api-Key", auth_scheme: "", team_id: "team1" } });
    expect(h.out()).toContain("added");
    expect(h.out()).toContain("cast mcp key set azure");

    const sent = h.calls.length;
    await expect(h.run("add", "Bad Name", "https://mcp.example.com/azure", "--team", "Acme")).rejects.toThrow(/exit 1/);
    await expect(h.run("add", "azure", "https://mcp.example.com/azure", "--team", "Acme", "--header", "Host")).rejects.toThrow(/exit 1/);
    expect(h.calls).toHaveLength(sent);
  });

  test("key set sends the key from the prompt, and prints neither it nor anything that holds it", async () => {
    h.answer = () => ({ name: "azure", key_secret_short_id: "sec-7", replaced: false });
    await h.run("key", "set", "azure");
    expect(h.calls).toEqual([{ path: "/cli/mcp/key", body: { name: "azure", key: KEY } }]);
    expect(h.out().includes(KEY)).toBe(false);
    expect(h.out()).toContain("sec-7");
    expect(h.out()).toContain("Ask first");
  });

  test("a key with a space or a newline is refused before it is sent", async () => {
    const { registerMcpCommand } = await import("./mcpCommand.js");
    const { Command } = await import("commander");
    for (const bad of ["two words", "line\nbreak", ""]) {
      const program = new Command();
      program.exitOverride();
      registerMcpCommand(program, { getCliEndpoint: () => ({ siteUrl: "https://x.test", apiToken: "t" }), detectCurrentSessionId: () => "s1" } as any, { readKey: async () => bad });
      await expect(program.parseAsync(["node", "cast", "mcp", "key", "set", "azure"])).rejects.toThrow(/exit 1/);
    }
    expect(h.calls).toEqual([]);
  });

  test("enable names each tool, disable can turn all off, and the backend's refusal is printed and exits 1", async () => {
    h.answer = () => ({ changed: ["list_groups"] });
    await h.run("enable", "azure", "list_groups", "show_group");
    await h.run("disable", "azure", "--all");
    expect(h.calls.map((c) => c.body)).toEqual([
      { name: "azure", tools: ["list_groups", "show_group"], enabled: true },
      { name: "azure", tools: [], enabled: false, all: true },
    ]);
    h.answer = () => ({ error: "Only a team admin changes a shared MCP server" });
    await expect(h.run("enable", "azure", "list_groups")).rejects.toThrow(/exit 1/);
    expect(h.out()).toContain("Only a team admin");
  });

  test("there is no way to enable every tool in one word", async () => {
    await expect(h.run("enable", "azure", "--all")).rejects.toThrow();
    expect(h.calls).toEqual([]);
  });

  test("refresh and rm print what changed, and rm says the Vault entry stays", async () => {
    h.answer = (p) => (p === "/cli/mcp/refresh" ? { name: "azure", total: 3, added: ["show_group"], removed: ["old"], enabled: 1 } : { name: "azure", key_secret_short_id: "sec-7" });
    await h.run("refresh", "azure");
    expect(h.out()).toContain("3 tools, 1 on");
    expect(h.out()).toContain("new, off: show_group");
    expect(h.out()).toContain("gone: old");
    h.logs.length = 0;
    await h.run("rm", "azure");
    expect(h.out()).toContain("still in the Vault as sec-7");
  });
});
