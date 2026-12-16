// `cast mcp call | describe | calls` (docs/architecture/shared-mcp-servers.md, the
// gateway): how an agent on a machine uses a shared MCP server. The agent already
// runs `cast`, so a call is a command, the way `cast connector do` is: the
// backend makes the call with the server's key, which this machine never holds,
// and hands back the answer as text.
//
//   cast mcp describe <server> [tool]       The stored definition a person approved
//   cast mcp call <server> <tool> [--arg k=v ...] [--args -]
//   cast mcp calls <server> [--limit n]     The log of calls (admins)
//   cast mcp connect <server>               A stdio MCP server an agent config names (mcpConnect.ts)
//
// Routes: /cli/mcp/call | describe | calls in http.ts (convex/mcpGateway.ts). The
// session this runs in rides along (detectCurrentSessionId), so the backend
// keeps the call to that session's workspace and records which session made it.
import type { Command } from "commander";
import type { PublishDeps } from "./castApi.js";
import { apiPost } from "./castApi.js";
import { fmt } from "./colors.js";
import { callArgs } from "./connectorCommand.js";
import { JSON_OPTION, ago, collect, emit, fail } from "./externalDataCli.js";
import { stdinText } from "./sendBody.js";
import type { JsonSchema } from "@codecast/shared/contracts/appConnector";
import { mcpUnsafeTextRe } from "@codecast/shared/contracts/mcpServers";
import { MCP_CALL_DEADLINE_MS, MCP_CALL_RETENTION_DAYS, type McpCallResult, type McpCallRow, type McpToolDefinition } from "@codecast/shared/contracts/mcpGateway";

type Where = { team_id?: string; personal?: true };
type Helpers = {
  where: (o: { team?: string; personal?: boolean }) => Promise<Where>;
  ok: <T extends object>(res: T | { error: string }) => T;
  options: ReadonlyArray<readonly [string, string]>;
  /** Serves `mcp connect`; the command's own, loaded when it runs. A test hands its own. */
  serve?: (server: string, scope: Scope, session: () => string | undefined) => Promise<void>;
};
type Scope = { team?: string; personal?: boolean };
/** The deps this reads: the group's, whose `flow.callingSession` names the calling session only from exact evidence. */
export type McpDeps = PublishDeps & { flow?: { callingSession: () => string | undefined } };

/**
 * Text a server, a caller or a person's display name wrote, made safe to print:
 * every character of the shared unsafe set (controls, DEL, the line separators
 * and the bidi marks, overrides and isolates: `MCP_UNSAFE_TEXT_CHARS`) shows as
 * a visible \xNN, \uNNNN or \u{NNNNN} escape, so it can never move the cursor, write the
 * clipboard, reorder the line or add a forged one. A name or a log line is one
 * line, so a newline and a tab are escaped too. Pass `lines` for text that is
 * meant to span lines (a description, a schema, an answer): those two stay.
 */
export function plain(text: string, lines = false): string {
  return text.replace(mcpUnsafeTextRe(lines ? undefined : "[\\n\\t]"), (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    const hex = code.toString(16);
    return code < 0x100 ? `\\x${hex.padStart(2, "0")}` : code <= 0xffff ? `\\u${hex.padStart(4, "0")}` : `\\u{${hex}}`;
  });
}

/** One line per call: when, outcome, tool, who and which session, how long and how big, and why it was refused or failed. */
export function formatCalls(server: string, calls: McpCallRow[], now: number = Date.now()): string {
  if (!calls.length) return `No calls to ${plain(server)} in the last ${MCP_CALL_RETENTION_DAYS} days`;
  const width = Math.max(...calls.map((c) => plain(c.tool).length));
  const lines = calls.map((c) => {
    const status = c.status === "ok" ? fmt.success("ok     ") : c.status === "started" ? fmt.muted("started") : fmt.error(plain(c.status).padEnd(7));
    const who = `${plain(c.person)}${c.session ? ` (${plain(c.session)})` : c.no_session ? " (no session)" : ""}${c.via === "person" ? "" : " by token"}`;
    const held = c.repeats && c.repeats > 1 ? ` x${c.repeats}` : "";
    const size = c.status === "ok" || c.status === "error" ? `  ${c.ms} ms, ${c.bytes} bytes` : "";
    const why = c.error ? fmt.muted(`  ${plain(c.error)}`) : "";
    return `${fmt.muted(ago(c.at, now).padEnd(8))} ${status} ${plain(c.tool).padEnd(width)}  ${who}${held}${size}${why}`;
  });
  return `${lines.join("\n")}\n${fmt.muted(`${calls.length} newest, kept ${MCP_CALL_RETENTION_DAYS} days. Arguments and answers are never recorded`)}`;
}

/** The stored definition of one tool, as an agent reads it before calling. */
export function formatDefinition(server: string, tool: McpToolDefinition): string {
  const schema = (() => {
    try {
      return JSON.stringify(JSON.parse(tool.input_schema_json), null, 2);
    } catch {
      return tool.input_schema_json;
    }
  })();
  return `${fmt.highlight(plain(`${server}.${tool.name}`))}${tool.read_only_hint ? fmt.muted("  server says read only") : ""}\n${plain(tool.description ?? "", true)}\n\n${fmt.muted("Input schema")}\n${plain(schema, true)}`;
}

export function registerMcpGatewayCommands(mcp: Command, deps: McpDeps, h: Helpers): void {
  const scoped = (cmd: Command) => {
    for (const opt of h.options) cmd.option(...opt);
    return cmd.option(...JSON_OPTION);
  };
  const session = () => deps.detectCurrentSessionId() ?? undefined;

  scoped(
    mcp
      .command("describe")
      .description("What a tool takes: its stored definition, the one a person approved. Without a tool, the tools that are on")
      .argument("<server>", "Server name")
      .argument("[tool]", "Tool name"),
  ).action(async (server: string, tool: string | undefined, o: Scope & { json?: boolean }) => {
    const res = h.ok<{ server: string; tool?: McpToolDefinition; tools?: Array<{ name: string; summary?: string }> }>(
      await apiPost(deps, "/cli/mcp/describe", { name: server, ...(tool ? { tool } : {}), conversation_id: session(), ...(await h.where(o)) }, { read: true }),
    );
    emit(o.json, res, () => {
      if (res.tool) return formatDefinition(res.server, res.tool);
      const tools = res.tools ?? [];
      if (!tools.length) return `No tools of ${res.server} are on. A person turns them on, in the app, under Settings, Shared MCP servers`;
      const width = Math.max(...tools.map((t) => plain(t.name).length));
      return tools.map((t) => `${fmt.highlight(plain(t.name).padEnd(width))}${t.summary ? `  ${fmt.muted(plain(t.summary))}` : ""}`).join("\n");
    });
  });

  scoped(
    mcp
      .command("call")
      .description("Call one tool that is on. The backend makes the call with the server's key and returns its answer as text")
      .argument("<server>", "Server name")
      .argument("<tool>", "Tool name, as cast mcp describe lists them")
      .option("--arg <k=v>", "One argument, read by the tool's declared type (repeat it)", collect, [])
      .option("--args <json>", stdinText("All arguments as one JSON object")),
  ).action(async (server: string, tool: string, o: Scope & { arg: string[]; args?: string; json?: boolean }) => {
    const where = await h.where(o);
    let args: Record<string, unknown>;
    try {
      // Typed --arg values need the declared schema, which is the stored definition the call is served from.
      let schema: JsonSchema | undefined;
      if (o.arg.length) {
        const def = h.ok<{ tool?: McpToolDefinition }>(await apiPost(deps, "/cli/mcp/describe", { name: server, tool, conversation_id: session(), ...where }, { read: true }));
        schema = def.tool ? (JSON.parse(def.tool.input_schema_json) as JsonSchema) : undefined;
      }
      args = callArgs(o.args, o.arg, schema);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    // Not a read: a call may act, so it is never retried. One call stops after the deadline, and this waits a little longer than it.
    const res = h.ok<McpCallResult>(await apiPost(deps, "/cli/mcp/call", { name: server, tool, args_json: JSON.stringify(args), conversation_id: session(), ...where }, { timeoutMs: MCP_CALL_DEADLINE_MS + 30_000 }));
    if (o.json) console.log(JSON.stringify(res, null, 2));
    else {
      console.log(plain(res.text, true));
      if (res.truncated) console.error(fmt.muted(`(the answer was cut: it was ${res.bytes} bytes)`));
    }
    // A tool that reports its own failure fails the command: the text above says why.
    if (res.is_error) process.exitCode = 1;
  });

  scoped(
    mcp
      .command("calls")
      .description("The log of calls to a server: who, which tool, when, how long and how it ended (admins)")
      .argument("<server>", "Server name")
      .option("--limit <n>", "How many, newest first (at most 50)", "20"),
  ).action(async (server: string, o: Scope & { limit: string; json?: boolean }) => {
    const res = h.ok<{ server: string; calls: McpCallRow[] }>(await apiPost(deps, "/cli/mcp/calls", { name: server, limit: Number(o.limit) || 20, ...(await h.where(o)) }, { read: true }));
    emit(o.json, res, () => formatCalls(res.server, res.calls));
  });

  const connect = mcp
    .command("connect")
    .description("Serve a shared server's tools to an agent over stdio, for an agent config to run. Holds no key and no token: calls go through this machine's sign-in")
    .argument("<server>", "Server name");
  for (const opt of h.options) connect.option(...opt);
  connect.action(async (server: string, o: Scope) => {
    // The agent's config runs this, so stdout is the protocol: nothing else may print there.
    // The workspace is resolved on the first request, on the stand-in's own deps (h.where prints and exits on a missing sign-in).
    const serve = h.serve ?? (await import("./mcpConnectRun.js")).runMcpConnect;
    // Exact evidence only (env, process tree), never detectCurrentSessionId's pick of the recently active session file:
    // the backend takes any session of the caller's, so a guess would log, limit and scope a call under another of their sessions.
    await serve(server, o, () => deps.flow?.callingSession() || undefined);
  });
}
