// Settings > Shared MCP servers (convex/mcpServers.ts, docs/architecture/
// shared-mcp-servers.md). Members see each server of the workspace and its
// tools. A workspace admin turns a tool on or off here, and only here: turning
// one on is a person's choice, made through the shared review, which reads the
// tool's whole definition and confirms only the one it showed. Turning one off
// is one press. An admin also sets or replaces a server's key and removes a
// server here, as a person, by the server's id (the backend checks the row's
// workspace against the workspaces the person holds). Removing is a store action
// like the tool switch. The key goes straight to the backend and never through
// the store, which persists to the browser: it is typed into the dialog and
// nowhere else. Adding a server stays on the CLI, and the empty state says which
// command does it.
import { useMemo } from "react";
import { useAction } from "convex/react";
import { Plug } from "lucide-react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { SettingsPanel, SettingsSection } from "../../../components/settings/ui";
import { McpEmptyState, McpServerList } from "../../../components/settings/McpServerList";
import type { ManageServer } from "../../../components/settings/McpServerManage";
import { useSyncMcpServers, useMcpServers, useMcpToolsByServer } from "../../../hooks/useSyncMcpServers";
import { useT } from "../../../hooks/useI18n";
import { useInboxStore } from "../../../store/inboxStore";

const api = _api as any;

export default function McpServersPage() {
  const t = useT();
  const feed = useSyncMcpServers();
  const servers = useMcpServers();
  const toolsByServer = useMcpToolsByServer();
  const setTool = useInboxStore((s) => s.setMcpTool);
  const setKey = useAction(api.mcpServers.setKeyById);
  const removeServer = useInboxStore((s) => s.removeMcpServer);
  const manage = useMemo<ManageServer>(() => ({
    saveKey: async (server, key) => {
      const res = (await setKey({ server_id: server._id, key })) as { error?: string };
      return res.error ?? null;
    },
    // Optimistic and refused by the server's own check: a refusal puts the row back.
    remove: async (server) => { removeServer(server._id); return null; },
  }), [setKey, removeServer]);
  return (
    <SettingsPanel>
      <SettingsSection title={t("Shared MCP servers")} icon={Plug}>
        {servers.length > 0 ? (
          <McpServerList servers={servers} toolsByServer={toolsByServer} toolsReady={feed.tools.ready} setTool={setTool} manage={manage} />
        ) : feed.servers.ready ? (
          // Cold cache and no answer yet is a blank, never "none": an empty list is a fact only once the server has said so.
          <McpEmptyState />
        ) : null}
      </SettingsSection>
    </SettingsPanel>
  );
}
