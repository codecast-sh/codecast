// Shared MCP server writes (convex/mcpServers.ts). The collections themselves
// (mcpServers, mcpServerTools) are registered in clientSyncRegistry.pool.ts,
// which gives them their store slots, persistence and pending protection; this
// slice holds the app's two gestures: a tool's switch and a server's removal.
// Each writes the draft so the row moves in the same tick, and rides `dispatch`
// to the side effect of the same name (convex/dispatch.ts), which calls the
// person-only mutation (setToolEnabled, which re-checks the hash the review
// showed; removeById) and throws on a refusal, so the client puts its paint back.
// Who turned a tool on and when are the server's to say, so only `enabled` is
// written: a name or a time written here would never match the echo and would
// hold the row. A key typed in the app is no gesture of the store: it goes
// straight to the backend, since the outbox persists to the browser.
import { action } from "./mutativeMiddleware";

export type McpSliceActions = {
  /** A tool on or off. On is a person's choice made through the confirm review (components/settings/McpToolReview), and carries the hash of the definition it showed; the server refuses a tool that changed since. */
  setMcpTool: (toolId: string, enabled: boolean, hash?: string) => void;
  /** A server gone from the list, with its tools and its key (the backend deletes them): a person's, through the confirm review. */
  removeMcpServer: (serverId: string) => void;
};

type McpDraft = { mcpServers: Record<string, any>; mcpServerTools: Record<string, any> };

export function createMcpSlice(): McpSliceActions {
  return {
    setMcpTool: action(function (this: McpDraft, toolId: string, enabled: boolean, _hash?: string) {
      const row = this.mcpServerTools[toolId];
      if (row) row.enabled = enabled;
    }),
    removeMcpServer: action(function (this: McpDraft, serverId: string) {
      // Only the server's row: its tools are read through their server, so they leave the page with it, and the next snapshot drops their rows.
      delete this.mcpServers[serverId];
    }),
  } as unknown as McpSliceActions;
}
