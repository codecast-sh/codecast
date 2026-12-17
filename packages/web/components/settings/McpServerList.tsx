// The list behind Settings > Shared MCP servers (convex/mcpServers.ts, docs/architecture/
// shared-mcp-servers.md). Members see each server of the workspace and its
// tools. A workspace admin turns a tool on or off here, and only here: turning
// one on is a person's choice, made through the shared review (McpToolReview),
// which shows the tool, the server's host, the server's own description and
// input schema and its read only claim as a claim, and sends back the hash of
// what it showed. Turning one off is one press. An admin also sets or replaces
// a server's key and removes a server here (McpServerManage): a held key is
// changed by a person only. Adding a server stays on the CLI, and the empty
// state says which command does it. An admin also opens a server's call log
// (McpCallLog). The key is never on this page: no row of either collection
// holds it.
import { useState } from "react";
import { useT } from "../../hooks/useI18n";
import { formatRelative } from "../../lib/utils";
import { McpCallLog } from "./McpCallLog";
import { McpServerManage, type ManageServer } from "./McpServerManage";
import { McpToolReview } from "./McpToolReview";

export type SetTool = (toolId: string, enabled: boolean, hash?: string) => void;

type Hooks = { setTool: SetTool; manage: ManageServer; toolsReady: boolean };

/** Each server with its tools. The rows come from the store; `setTool` is the store's own action, and `manage` reaches the server. */
export function McpServerList({ servers, toolsByServer, ...hooks }: { servers: any[]; toolsByServer: Map<string, any[]> } & Hooks) {
  return (
    <ul className="divide-y divide-sol-border/60" data-mcp-servers>
      {servers.map((s) => <ServerRow key={s._id} server={s} tools={toolsByServer.get(s._id) ?? []} {...hooks} />)}
    </ul>
  );
}

export function McpEmptyState() {
  const t = useT();
  return (
    <div className="px-4 py-5 text-sm text-sol-text-muted sm:px-5" data-mcp-empty>
      <div>{t("No shared MCP servers")}</div>
      <code className="mt-2 block text-xs text-sol-text-dim">cast mcp add &lt;name&gt; &lt;https-url&gt; --team &lt;team&gt;</code>
    </div>
  );
}

function ServerRow({ server, tools, setTool, manage, toolsReady }: { server: any; tools: any[] } & Hooks) {
  const t = useT();
  const onCount = tools.filter((x) => x.enabled).length;
  return (
    <li className="px-4 py-3 sm:px-5" data-mcp-server={server.name}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-sm font-medium text-sol-text">{server.name}</span>
        <span className="text-xs text-sol-text-muted">{server.host}</span>
        <span className={server.has_key ? "text-xs text-sol-green" : "text-xs text-sol-orange"} data-mcp-key={server.has_key ? "set" : "unset"}>
          {server.has_key ? t("Key set") : t("No key")}
        </span>
        <span className="ml-auto text-xs tabular-nums text-sol-text-dim">
          {/* The tools are the store's one home for this fact: counting them here keeps an optimistic switch and its count in step. */}
          {/* Before the tools feed has arrived nothing is known: no count, and no claim of none. */}
          {!toolsReady ? null : tools.length > 0 ? t("{on} of {total} on", { on: onCount, total: tools.length }) : server.refreshed_at ? t("No tools") : t("Not read yet")}
          {server.tools_left_out ? <span data-mcp-left-out> · {t("{n} left out: unsafe text", { n: server.tools_left_out })}</span> : null}
          {server.refreshed_at ? ` · ${formatRelative(server.refreshed_at)}` : ""}
        </span>
      </div>
      {server.last_error && <div className="mt-1 text-xs text-sol-red" data-mcp-error>{server.last_error}</div>}
      {tools.length > 0 && (
        <ul className="mt-2 divide-y divide-sol-border/40" data-mcp-tools>
          {tools.map((tool) => <ToolRow key={tool._id} tool={tool} host={server.host} canManage={!!server.can_manage} setTool={setTool} />)}
        </ul>
      )}
      {server.can_manage && <McpServerManage server={server} toolsOn={onCount} toolsKnown={toolsReady} manage={manage} />}
      {server.can_manage && <McpCallLog server={server} />}
      {server.can_manage && <code className="mt-2 block text-xs text-sol-text-dim">cast mcp refresh {server.name}</code>}
    </li>
  );
}

function ToolRow({ tool, host, canManage, setTool }: { tool: any; host: string; canManage: boolean; setTool: SetTool }) {
  const t = useT();
  const [reviewing, setReviewing] = useState(false);
  const changed = !tool.enabled && !!tool.changed_at;
  return (
    <li className="flex items-center gap-3 py-1.5" data-mcp-tool={tool.name}>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-mono text-xs text-sol-text">{tool.name}</span>
          {tool.read_only_hint === true ? (
            <span className="text-xs text-sol-text-dim" title={t("The server's own claim")}>{t("Server says read only")}</span>
          ) : (
            <span className="text-xs text-sol-orange" title={t("Only read-only tools can be called for now")} data-mcp-not-callable>{t("Not callable yet")}</span>
          )}
          {changed && <span className="text-xs text-sol-orange" data-mcp-changed>{t("Changed, now off")}</span>}
        </div>
        {tool.description && <div className="truncate text-xs text-sol-text-muted" title={tool.description}>{tool.description.split("\n")[0]}</div>}
      </div>
      {!canManage ? (
        <span className={tool.enabled ? "text-xs text-sol-green" : "text-xs text-sol-text-dim"}>{tool.enabled ? t("On") : t("Off")}</span>
      ) : tool.enabled ? (
        <span className="inline-flex items-center gap-2">
          <span className="text-xs text-sol-green">{t("On")}</span>
          <button type="button" className="text-xs text-sol-text-muted hover:text-sol-text" onClick={() => setTool(tool._id, false)} data-mcp-off>{t("Turn off")}</button>
        </span>
      ) : (
        <button type="button" className="text-xs text-sol-text-muted hover:text-sol-text" aria-haspopup="dialog" aria-expanded={reviewing} onClick={() => setReviewing(true)} data-mcp-review>{t("Review")}</button>
      )}
      {reviewing && (
        <McpToolReview
          tool={tool}
          host={host}
          wasChanged={changed}
          onClose={() => setReviewing(false)}
          onConfirm={(hash) => { setReviewing(false); setTool(tool._id, true, hash); }}
        />
      )}
    </li>
  );
}
