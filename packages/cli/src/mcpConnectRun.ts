// The process half of `cast mcp connect`: the real gateway behind mcpConnect.ts,
// made of the same two routes `cast mcp call` posts to, and stdio for a session.
// Loaded only when the command runs, so a `cast` that never serves a stand-in
// does not carry it.
import { apiError, apiPost, type PublishDeps } from "./castApi.js";
import { defaultConfigDir } from "./config/configDir.js";
import { readAuthConfig } from "./config/readAuthConfig.js";
import { getVersion } from "./cliVersion.js";
import { MCP_CALL_DEADLINE_MS, type McpCallResult } from "@codecast/shared/contracts/mcpGateway";
import { notSignedIn, serveMcpConnect, type McpGateway } from "./mcpConnect.js";
import { clearWorkspaceCache, loadWorkspaceRoster, resolveWorkspaceForWrite } from "./resolveWorkspace.js";

type Where = { team_id?: string; personal?: true };
export type Scope = { team?: string; personal?: boolean };

/**
 * Deps that read the sign-in at each request and throw when there is none. The
 * CLI's own getCliEndpoint prints and exits, which would end a stand-in an agent
 * is still talking to: a machine signed in later, or a token renewed meanwhile,
 * is simply picked up by the next call.
 */
export function standInDeps(session: () => string | undefined): PublishDeps {
  return {
    getCliEndpoint: () => {
      const config = readAuthConfig(defaultConfigDir(), { onUnreadable: (m) => process.stderr.write(`[cast] ${m}\n`) });
      if (!config?.auth_token || !config.convex_url) throw notSignedIn();
      return { siteUrl: config.convex_url.replace(".cloud", ".site"), apiToken: config.auth_token };
    },
    detectCurrentSessionId: () => session() ?? null,
  };
}

/**
 * The workspace --team or --personal names, resolved the way every CLI command
 * does but on the stand-in's own deps: a missing sign-in or an unreachable backend
 * is an error the first call turns into a tool error, never a print and an exit.
 * Nothing is asked until a request needs it, so `initialize` is answered
 * whatever state the machine is in. An answer is kept for the sign-in it was
 * read under: a machine signed in as someone else meanwhile is asked again.
 */
export function lazyWhere(deps: PublishDeps, scope: Scope): () => Promise<Where> {
  const team = scope.personal ? "personal" : scope.team;
  let known: { token: string; where: Where } | undefined;
  return async () => {
    if (!team) return {};
    const token = deps.getCliEndpoint().apiToken;
    if (known?.token === token) return known.where;
    // The roster cache is the process's, and a new sign-in may see other teams.
    if (known) clearWorkspaceCache();
    const roster = await loadWorkspaceRoster(async () => await apiPost(deps, "/cli/teams", {}, { read: true, exitOnError: false }));
    try {
      const ws = resolveWorkspaceForWrite(roster, team);
      known = { token, where: ws.kind === "team" ? { team_id: ws.teamId } : { personal: true } };
      return known.where;
    } catch (err) {
      // The workspace was named wrong: the request itself is what Codecast would refuse.
      throw apiError(err instanceof Error ? err.message : String(err), 400);
    }
  };
}

/** How long one describe waits for the backend. A listing makes one per tool, so a hung backend must not hold each for the CLI's own 45 s and its retry. */
export const DESCRIBE_TIMEOUT_MS = 10_000;

export function gatewayOver(deps: PublishDeps, server: string, where: () => Promise<Where>, opts: { describeTimeoutMs?: number } = {}): McpGateway {
  const session = () => deps.detectCurrentSessionId() ?? undefined;
  return {
    // No retry: the agent asks again when it wants to, and a listing falls back to the summary of a tool whose definition is late.
    describe: async (tool) =>
      apiPost(deps, "/cli/mcp/describe", { name: server, ...(tool ? { tool } : {}), conversation_id: session(), ...(await where()) }, { read: true, exitOnError: false, retries: 0, timeoutMs: opts.describeTimeoutMs ?? DESCRIBE_TIMEOUT_MS }),
    // A call may act, so it is never retried. One call stops after the deadline, and this waits a little longer than it.
    call: async (tool, args): Promise<McpCallResult> =>
      apiPost(deps, "/cli/mcp/call", { name: server, tool, args_json: JSON.stringify(args), conversation_id: session(), ...(await where()) }, { exitOnError: false, timeoutMs: MCP_CALL_DEADLINE_MS + 30_000 }),
  };
}

/**
 * `resolve`'s answer once it has one. This process lives with one agent session
 * (its env and its process tree are fixed when the agent starts it), so a found
 * id is kept, and the process walk behind it is paid once and not on each of the
 * 1 + N describes of a listing. No answer is not kept: the next call looks again.
 * An agent that keeps its MCP servers through /clear or an in-app resume keeps
 * this process, so later calls stay under the session it was started with (the
 * same person and agent process, not a guess).
 */
export function onceFound(resolve: () => string | undefined): () => string | undefined {
  let found: string | undefined;
  return () => (found ??= resolve());
}

export async function runMcpConnect(server: string, scope: Scope, session: () => string | undefined): Promise<void> {
  const deps = standInDeps(onceFound(session));
  const gateway = gatewayOver(deps, server, lazyWhere(deps, scope));
  process.stderr.write(`[cast] serving the shared MCP server ${server} on stdio\n`);
  await serveMcpConnect(server, gateway, { input: process.stdin, output: process.stdout, log: (line) => process.stderr.write(`[cast] ${line}\n`) }, { version: getVersion() });
}
