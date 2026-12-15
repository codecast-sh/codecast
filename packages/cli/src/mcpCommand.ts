// `cast mcp` (docs/architecture/shared-mcp-servers.md): the shared MCP servers a
// workspace's admins register once. The server's address and tools are
// managed here; its key goes to the Vault from a hidden prompt or stdin, never
// an argument, and never comes back: nothing this command prints or reads
// holds it.
//
//   cast mcp ls | tools <name> | refresh <name>
//   cast mcp add <name> <url> [--header H] [--scheme S] [--team T | --personal]
//   cast mcp key set <name> [--header H] [--scheme S]
//   cast mcp enable <name> <tool...> | disable <name> <tool...|--all> | rm <name>
//
// Routes: /cli/mcp/* in http.ts (convex/mcpServers.ts). Any member reads; only
// the workspace's admins write, which the backend decides. A tool starts off,
// and enabling it is a choice made one tool at a time.
import type { Command } from "commander";
import type { PublishDeps } from "./castApi.js";
import { apiPost } from "./castApi.js";
import { fmt } from "./colors.js";
import { commandGroup } from "./commandGroupLookup.js";
import { JSON_OPTION, ago, emit, fail } from "./externalDataCli.js";
import { promptHiddenSecret } from "./hiddenSecret.js";
import { lineDefaults } from "./lineScope.js";
import { loadWorkspaceRoster, resolveWorkspaceForWrite, workspaceLabel } from "./resolveWorkspace.js";
import { MCP_DEFAULT_AUTH_SCHEME, authHeaderProblem, authSchemeProblem, keyValueProblem, serverNameProblem, type McpServerRow, type McpToolRow } from "@codecast/shared/contracts/mcpServers";

const TEAM_OPTION = ["--team <name|id|personal>", "The workspace: for a name more than one of yours holds, or where an add goes (default: the repo profile's team, else your active team, else personal)"] as const;
const PERSONAL_OPTION = ["--personal", "The same as --team personal"] as const;
type Pick = { team?: string; personal?: boolean };
type Where = { team_id?: string; personal?: true };

export interface McpIO {
  /** The key, from a hidden prompt on a terminal or the first line of stdin. */
  readKey: (prompt: string) => Promise<string>;
}

const terminalIO: McpIO = { readKey: (prompt) => promptHiddenSecret(prompt) };

/** The workspace --team or --personal names, or none: the server then looks a name up in every workspace the caller holds. */
async function readWhere(deps: PublishDeps, o: Pick): Promise<Where> {
  const team = o.personal ? "personal" : o.team;
  return team ? await resolveWhere(deps, team) : {};
}

/** Where an add lands, resolved the way every CLI write resolves, then said out loud by the caller. */
async function writeWhere(deps: PublishDeps, o: Pick): Promise<{ where: Where; label: string }> {
  const roster = await loadWorkspaceRoster(async () => await apiPost(deps, "/cli/teams", {}, { read: true }));
  try {
    const ws = resolveWorkspaceForWrite(roster, (o.personal ? "personal" : o.team) || lineDefaults().team);
    return { where: ws.kind === "team" ? { team_id: ws.teamId } : { personal: true }, label: workspaceLabel(ws) };
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

async function resolveWhere(deps: PublishDeps, team: string): Promise<Where> {
  const roster = await loadWorkspaceRoster(async () => await apiPost(deps, "/cli/teams", {}, { read: true }));
  try {
    const ws = resolveWorkspaceForWrite(roster, team);
    return ws.kind === "team" ? { team_id: ws.teamId } : { personal: true };
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

/** A refusal the backend sent, printed as the sentence it is. A success carries no `error`. */
function ok<T extends object>(res: T | { error: string }): T {
  if ("error" in res) fail(res.error);
  return res;
}

const scopeWord = (row: { team_id?: string }) => (row.team_id ? "team" : "personal");

/** `cast mcp ls`: one line per server, with whether it has a key and how many of its tools are on. */
export function formatServers(rows: McpServerRow[], now: number = Date.now()): string {
  if (!rows.length) return "No shared MCP servers. An admin adds one: cast mcp add <name> <https-url> --team <team>";
  return rows
    .map((r) => {
      const key = r.has_key ? "key set" : "no key";
      const tools = r.tools_total ? `${r.tools_enabled}/${r.tools_total} tools on` : "tools not read yet";
      const state = r.last_error ? fmt.error(`last refresh failed: ${r.last_error}`) : r.refreshed_at ? fmt.muted(`read ${ago(r.refreshed_at, now)}`) : "";
      return `${fmt.id(r.short_id)} ${fmt.highlight(r.name)}  ${r.host}  ${fmt.muted(`${scopeWord(r)}, ${key}, ${tools}`)}${state ? `  ${state}` : ""}`;
    })
    .join("\n");
}

/** `cast mcp tools`: each tool, on or off, with the server's own read only claim shown as the hint it is. */
export function formatTools(server: McpServerRow, tools: McpToolRow[]): string {
  if (!tools.length) return `${server.name} lists no tools yet${server.can_manage ? `: cast mcp refresh ${server.name}` : ""}`;
  const width = Math.max(...tools.map((t) => t.name.length));
  const lines = tools.map((t) => {
    const state = t.enabled ? fmt.success("on ") : fmt.muted("off");
    const hint = t.read_only_hint ? fmt.muted("  server says read only") : "";
    const by = t.enabled && t.enabled_by_name ? fmt.muted(`  turned on by ${t.enabled_by_name} ${ago(t.enabled_at)}`) : "";
    return `${state} ${t.name.padEnd(width)}${hint}${by}${t.description ? `  ${fmt.muted(t.description.split("\n")[0].slice(0, 80))}` : ""}`;
  });
  return `${lines.join("\n")}\n${fmt.muted(`${server.tools_enabled} of ${tools.length} on. cast mcp enable ${server.name} <tool...> turns tools on; each is your choice`)}`;
}

export function registerMcpCommand(program: Command, deps: PublishDeps, io: McpIO = terminalIO): void {
  const mcp = program.command("mcp").description(commandGroup("mcp").description);

  mcp
    .command("ls")
    .alias("list")
    .description("The shared MCP servers of your workspaces")
    .option(...TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(async (o: Pick & { json?: boolean }) => {
      const rows: McpServerRow[] = await apiPost(deps, "/cli/mcp/list", await readWhere(deps, o), { read: true });
      emit(o.json, rows, () => formatServers(rows));
    });

  mcp
    .command("tools")
    .description("What a server lists, which tools are on, and which the server calls read only")
    .argument("<name>", "Server name")
    .option(...TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(async (name: string, o: Pick & { json?: boolean }) => {
      const res = ok<{ server: McpServerRow; tools: McpToolRow[] }>(await apiPost(deps, "/cli/mcp/tools", { name, ...(await readWhere(deps, o)) }, { read: true }));
      emit(o.json, res, () => formatTools(res.server, res.tools));
    });

  mcp
    .command("add")
    .description("Register a remote MCP server for a workspace (admins). Its key is the next step")
    .argument("<name>", "What `cast mcp connect` takes: lowercase letters, digits, dashes")
    .argument("<url>", "The server's https address, with no key in it")
    .option("--header <name>", "The header the key travels in (default Authorization)")
    .option("--scheme <word>", `The word before the key in that header (default ${MCP_DEFAULT_AUTH_SCHEME}; none for a bare key)`)
    .option(...TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(async (name: string, url: string, o: Pick & { header?: string; scheme?: string; json?: boolean }) => {
      const problem = serverNameProblem(name) ?? (o.header ? authHeaderProblem(o.header) : null) ?? (o.scheme ? authSchemeProblem(o.scheme === "none" ? "" : o.scheme) : null);
      if (problem) fail(problem);
      const dest = await writeWhere(deps, o);
      const res = ok<{ short_id: string; name: string; host: string }>(await apiPost(deps, "/cli/mcp/add", { name, url, ...(o.header ? { auth_header: o.header } : {}), ...(o.scheme ? { auth_scheme: o.scheme === "none" ? "" : o.scheme } : {}), ...dest.where }));
      emit(o.json, res, () => `${fmt.success("added")} ${fmt.id(res.short_id)} ${res.name} (${res.host}) in ${dest.label}\nNext: cast mcp key set ${res.name}, then cast mcp refresh ${res.name}`);
    });

  const key = mcp.command("key").description("The key a server is called with");
  key
    .command("set")
    .description("Store or replace the server's key in the Vault. The key comes from a hidden prompt or stdin, never an argument")
    .argument("<name>", "Server name")
    .option("--header <name>", "Change the header the key travels in")
    .option("--scheme <word>", "Change the word before the key (none for a bare key)")
    .option(...TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(async (name: string, o: Pick & { header?: string; scheme?: string; json?: boolean }) => {
      const problem = (o.header ? authHeaderProblem(o.header) : null) ?? (o.scheme ? authSchemeProblem(o.scheme === "none" ? "" : o.scheme) : null);
      if (problem) fail(problem);
      const value = await io.readKey(`Key for ${name} (hidden): `);
      const bad = keyValueProblem(value);
      if (bad) fail(bad);
      const res = ok<{ name: string; key_secret_short_id: string; replaced: boolean }>(
        await apiPost(deps, "/cli/mcp/key", { name, key: value, ...(o.header ? { auth_header: o.header } : {}), ...(o.scheme ? { auth_scheme: o.scheme === "none" ? "" : o.scheme } : {}), ...(await readWhere(deps, o)) }),
      );
      emit(o.json, res, () => `${fmt.success(res.replaced ? "replaced" : "stored")} the key for ${res.name} in the Vault as ${fmt.id(res.key_secret_short_id)} (Ask first: no agent reads it)`);
    });

  mcp
    .command("refresh")
    .description("Read the server's tool list again. New tools start off; tools you turned on stay on")
    .argument("<name>", "Server name")
    .option(...TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(async (name: string, o: Pick & { json?: boolean }) => {
      const res = ok<{ name: string; total: number; added: string[]; removed: string[]; enabled: number }>(await apiPost(deps, "/cli/mcp/refresh", { name, ...(await readWhere(deps, o)) }, { timeoutMs: 120_000 }));
      emit(o.json, res, () => {
        const lines = [`${fmt.success("read")} ${res.name}: ${res.total} tools, ${res.enabled} on`];
        if (res.added.length) lines.push(`new, off: ${res.added.join(", ")}`);
        if (res.removed.length) lines.push(`gone: ${res.removed.join(", ")}`);
        return lines.join("\n");
      });
    });

  for (const on of [true, false]) {
    const verb = on ? "enable" : "disable";
    const cmd = mcp
      .command(verb)
      .description(on ? "Turn tools on. Each tool is your choice: name them" : "Turn tools off")
      .argument("<name>", "Server name")
      .argument(on ? "<tool...>" : "[tool...]", "Tool names, as cast mcp tools lists them");
    if (!on) cmd.option("--all", "Turn every tool of the server off");
    cmd
      .option(...TEAM_OPTION)
      .option(...PERSONAL_OPTION)
      .option(...JSON_OPTION)
      .action(async (name: string, tools: string[], o: Pick & { all?: boolean; json?: boolean }) => {
        const res = ok<{ changed: string[] }>(await apiPost(deps, "/cli/mcp/set-tools", { name, tools, enabled: on, ...(o.all ? { all: true } : {}), ...(await readWhere(deps, o)) }));
        emit(o.json, res, () => (res.changed.length ? `${fmt.success(on ? "on" : "off")}: ${res.changed.join(", ")}` : `Nothing changed: those tools were already ${on ? "on" : "off"}`));
      });
  }

  mcp
    .command("rm")
    .alias("remove")
    .description("Remove a server and its tool list (admins). Its key's Vault entry stays until a person deletes it on the Vault page")
    .argument("<name>", "Server name")
    .option(...TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(async (name: string, o: Pick & { json?: boolean }) => {
      const res = ok<{ name: string; key_secret_short_id?: string }>(await apiPost(deps, "/cli/mcp/remove", { name, ...(await readWhere(deps, o)) }));
      emit(o.json, res, () => `${fmt.success("removed")} ${res.name}${res.key_secret_short_id ? `\nIts key is still in the Vault as ${res.key_secret_short_id}: delete it there` : ""}`);
    });
}
