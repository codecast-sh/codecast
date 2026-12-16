// Shared MCP servers (mcp_servers, mcp_server_tools): store-fed. The settings
// section mounts the feeders; every read goes through the store with the
// readers below. Both collections are workspace-scoped, so the readers go
// through useWorkspaceCollection and never enumerate the raw store.
import { useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useSyncCollection } from "./useSyncCollection";
import { useWorkspaceCollection } from "./useWorkspaceCollection";

const api = _api as any;

/** Feeders: the viewer's servers and every tool of them (snapshot sync, see the registry). */
export function useSyncMcpServers(enabled = true) {
  const servers = useSyncCollection("mcpServers", api.mcpServers.list, enabled ? {} : "skip");
  const tools = useSyncCollection("mcpServerTools", api.mcpServers.listTools, enabled ? {} : "skip");
  return { servers, tools };
}

/** The fields a server row draws. The feed never carries the address, and the tool counts are the tools' own (the server row's are the CLI's). */
export const mcpServerSig = (s: any) => `${s.name}|${s.host}|${s.has_key ? 1 : 0}|${s.can_manage ? 1 : 0}|${s.refreshed_at ?? 0}|${s.last_error ?? ""}`;
export const mcpToolSig = (t: any) => `${t.enabled ? 1 : 0}|${t.name}|${t.description ?? ""}|${t.read_only_hint ?? ""}|${t.enabled_by_name ?? ""}|${t.enabled_at ?? 0}|${t.changed_at ?? 0}`;

export function useMcpServers(): any[] {
  const rows = useWorkspaceCollection<any>("mcpServers", mcpServerSig);
  return useMemo(() => [...rows].sort((a, b) => a.name.localeCompare(b.name)), [rows]);
}

/** Every tool of the active workspace, by server id, each server's tools by name. */
export function useMcpToolsByServer(): Map<string, any[]> {
  const rows = useWorkspaceCollection<any>("mcpServerTools", mcpToolSig);
  return useMemo(() => {
    const out = new Map<string, any[]>();
    for (const t of rows) (out.get(t.server_id) ?? out.set(t.server_id, []).get(t.server_id)!).push(t);
    for (const list of out.values()) list.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }, [rows]);
}
