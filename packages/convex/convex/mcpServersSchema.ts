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
    /** The tool counts the list shows, kept here (refresh and every toggle write them) so a list never reads the tools to count them. */
    tools_total: v.optional(v.number()),
    tools_enabled: v.optional(v.number()),
    /** Tools the last refresh left out because their name or schema held unsafe text. Absent when none. */
    tools_left_out: v.optional(v.number()),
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
    /** The first line of the server's description, cut: what a list draws. The whole text is in mcp_tool_details. */
    summary: v.optional(v.string()),
    read_only_hint: v.optional(v.boolean()),
    /** toolDefinitionHash of the stored definition (name, whole description, schema, hint): what a switch is checked against. */
    definition_hash: v.string(),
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

  /**
   * What only an opened tool draws: the server's whole description and input
   * schema (its property descriptions are text an agent reads). One row per
   * tool, read through `toolDetail` and never in a list, so a server with big
   * schemas cannot make the list too big to read. Written with the tool row.
   */
  mcp_tool_details: defineTable({
    tool_id: v.id("mcp_server_tools"),
    server_id: v.id("mcp_servers"),
    workspace: v.string(),
    description: v.optional(v.string()),
    input_schema_json: v.string(),
  })
    .index("by_tool", ["tool_id"])
    .index("by_server", ["server_id"]),

  /**
   * The log of every call the gateway ran or refused (mcpGateway.ts): who, which
   * server and tool, when, how long, how big, and the outcome. Never the
   * arguments and never the answer. `workspace` is access: only the workspace's
   * admins read it, by workspace and `server_name`, so it outlives its server
   * (removed, or removed and added again) and ages out with retention
   * (MCP_CALL_RETENTION_DAYS).
   */
  mcp_calls: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    server_id: v.id("mcp_servers"),
    /** The server's name when the call was made: the log is read by workspace and name, so it outlives the server row and a re-add under the same name. */
    server_name: v.string(),
    tool: v.string(),
    user_id: v.id("users"),
    via: v.union(v.literal("person"), v.literal("token")),
    conversation_id: v.optional(v.id("conversations")),
    status: v.union(v.literal("started"), v.literal("ok"), v.literal("error"), v.literal("denied"), v.literal("limited")),
    /** A sentence the backend wrote: a refusal, or what failed. Never the server's own words. */
    error: v.optional(v.string()),
    ms: v.number(),
    bytes: v.number(),
    arg_bytes: v.number(),
    /** Further attempts held back in the same minute, counted here rather than as rows. */
    repeats: v.optional(v.number()),
    created_at: v.number(),
  })
    .index("by_workspace_server_created", ["workspace", "server_name", "created_at"])
    // The minute's counts read one status at a time, bounded, so a refused row is never in a range it does not belong to.
    .index("by_workspace_status_created", ["workspace", "status", "created_at"])
    .index("by_user_status_created", ["user_id", "status", "created_at"])
    .index("by_user_server_status_created", ["user_id", "server_id", "status", "created_at"])
    .index("by_created", ["created_at"])
    // A temporary session's delete removes the calls made in it (lib/temporaryPurge).
    .index("by_conversation", ["conversation_id"]),
};
