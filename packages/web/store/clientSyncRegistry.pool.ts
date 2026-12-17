// What a team shares, registered in CLIENT_SYNC_REGISTRY by spread
// (store/clientSyncRegistry.ts): its account pool (convex/accountPool.ts) and
// its shared MCP servers (convex/mcpServers.ts).
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const POOL_SYNC_COLLECTIONS = {
  // Every account in the pools of the viewer's teams (accountPool.listPool):
  // one row per account per team, with its contributor, the holder's meter
  // and who spent it this week. Snapshot: the answer is the whole visible
  // set, so a share taken back is gone on the next push. localFirst: the
  // share pill (setAccountShares) adds a stub row or drops rows on the draft;
  // the stub carries the row's natural key (share_key: account and team), so
  // the server row supersedes it. The meter and the split are nested and
  // change with no scalar beside them, so they compare by content.
  accountPool: {
    persistence: { kind: "collection", key: "accountPool" },
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: { rowKey: "share_key", deepFields: ["usage", "split"] },
    feeds: ["accountPool.listPool"],
    writtenBy: ["accountPool"],
  },
  // Shared MCP servers of the viewer's workspaces (mcpServers.list): host, key
  // set or not, last refresh. Never the key and never the address. Snapshot:
  // the answer is the whole visible set, so a removed server is gone on the
  // next push.
  mcpServers: {
    persistence: { kind: "collection", key: "mcpServers" },
    hydration: { phase: "deferred" },
    localFirst: true,
    sync: {},
    feeds: ["mcpServers.list"],
    writtenBy: ["mcpServers"],
  },
  // Each server's tools (mcpServers.listTools): name, the server's description
  // and claim, on or off, who turned it on. localFirst: the toggle
  // (setMcpTool, store/mcpSlice.ts) flips `enabled` on the draft and rides a
  // dispatch side effect to the person-only mutation. No schema in the row.
  mcpServerTools: {
    persistence: { kind: "collection", key: "mcpServerTools" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, server_id",
    sync: {},
    feeds: ["mcpServers.listTools"],
    writtenBy: ["mcpServers"],
  },
} as const satisfies Record<string, ClientSyncRegistryEntry>;
