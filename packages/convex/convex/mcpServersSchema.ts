// Shared MCP servers (docs/architecture/shared-mcp-servers.md): one server a
// workspace's admins register once, one key in the Vault, every member's
// sessions use it through the backend. Spliced into schema.ts with one spread.
//
// `workspace` is ACCESS, as on every workspace table (CLAUDE.md "Workspace
// access vs routing"): one equality against a key the viewer holds. Written at
// create and never changed. `team_id` is routing and grants nothing.

import { defineTable } from "convex/server";
import { v } from "convex/values";

export const mcpServerTables = {
  mcp_servers: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    /** `mcp-N`, from the counter: names the server's Vault entry, so a server removed and added again never meets the old one's key. */
    short_id: v.string(),
    /** What `cast mcp connect <name>` takes. Unique inside a workspace. */
    name: v.string(),
    /** An https address a person typed: normalized on save, run through the outbound guard on save and before every call. */
    url: v.string(),
    /** The Vault entry that holds the key, created and replaced only through this registry. The key is never on this row. */
    key_secret_id: v.optional(v.id("secrets")),
    /** The header the key travels in, and the word before it ("Bearer"; empty for a bare key). */
    auth_header: v.string(),
    auth_scheme: v.string(),
    /** The last tool refresh: when, by whom, and why it failed (scrubbed of the key and the address, and cut). */
    refreshed_at: v.optional(v.number()),
    refreshed_by: v.optional(v.id("users")),
    last_error: v.optional(v.string()),
    created_by: v.id("users"),
    created_at: v.number(),
    updated_by: v.optional(v.id("users")),
    updated_at: v.number(),
  })
    .index("by_workspace", ["workspace"])
    .index("by_workspace_name", ["workspace", "name"]),

  /**
   * One row per tool a server listed. `enabled` is a person's, signed in to
   * the app (an api token only turns one off), and starts false: the server's
   * `readOnlyHint` only suggests, a tool that appears on a later refresh
   * starts off, and a refresh never turns one on. A refresh keeps the flag of
   * a tool whose definition still hashes to `approved_hash`, turns off one
   * that changed, and deletes the row of one that is gone (so a tool that
   * comes back starts off again).
   */
  mcp_server_tools: defineTable({
    server_id: v.id("mcp_servers"),
    /** The server's workspace, so a read is one equality and a row carries its own access key. */
    workspace: v.string(),
    name: v.string(),
    description: v.optional(v.string()),
    input_schema_json: v.string(),
    read_only_hint: v.optional(v.boolean()),
    enabled: v.boolean(),
    enabled_by: v.optional(v.id("users")),
    enabled_at: v.optional(v.number()),
    /** The hash (toolDefinitionHash) of the definition a person turned the tool on for. Set with `enabled`, cleared with it. */
    approved_hash: v.optional(v.string()),
    /** A refresh found the definition no longer matches `approved_hash` and turned the tool off. A person's next toggle on clears it. */
    changed_at: v.optional(v.number()),
  })
    .index("by_server", ["server_id"])
    .index("by_server_name", ["server_id", "name"]),
};
