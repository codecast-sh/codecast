// Shared MCP servers (docs/architecture/shared-mcp-servers.md): the registry.
//
// An admin registers a remote MCP server once for a workspace. Its key lives
// in the Vault, in an Ask first entry this registry creates and replaces, and
// only this module's actions ever read it, to call the server. No query or
// action here returns it, writes it to a log or puts it in an error: the
// functions below hand back rows that hold the Vault entry's short id at most.
//
// Access is the workspace's, the way every workspace table does it (CLAUDE.md
// "Workspace access vs routing"): any member reads a server and its tools, only
// the workspace's admins (the owner, for a personal one) add or remove a
// server, set its key, refresh its tools or turn a tool on. A tool starts off,
// and nothing but a person's toggle turns it on: the server's `readOnlyHint`
// is shown as a suggestion and decides nothing, and a refresh keeps each
// listed tool's flag, drops a tool the server no longer lists and adds a new
// one off.
//
// The gateway that calls an enabled tool for a session (and logs every call)
// is the next piece. It reads what this module stores through `keyFor`.
import { v } from "convex/values";
import { action, internalMutation, internalQuery, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { heldKeysFor, workspaceKey, parseWorkspaceKey } from "./lib/accessKeys";
import { encryptSecret, decryptSecret } from "./secrets";
import { nextShortId } from "./counters";
import { displayName } from "./lib/displayNames";
import { recordSecretEvent } from "./lib/secretApprovals";
import { outboundUrlRefusal, normalizeOutboundBaseUrl } from "./lib/outboundUrlGuard";
import { mcpPrivateHostPolicy } from "./lib/privateHostAllowlist";
import { McpError, discoverTools } from "./lib/mcpHttpClient";
import {
  MCP_DEFAULT_AUTH_HEADER,
  MCP_DEFAULT_AUTH_SCHEME,
  authHeaderProblem,
  authHeaderValue,
  authSchemeProblem,
  keyValueProblem,
  serverNameProblem,
  type McpServerRow,
  type McpToolRow,
} from "@codecast/shared/contracts/mcpServers";

// The generated api types do not know this module yet: the established way for a new one.
const internalApi = internal as any;

type Server = Doc<"mcp_servers">;
type Ctx = { db: any };

/** A workspace per server is bounded, so a read of a workspace is a bounded read. */
const MAX_SERVERS_PER_WORKSPACE = 25;
const MAX_ERROR_CHARS = 300;

/** Where a call names its workspace: a team, or the caller's own. Left out, a name is looked up in every workspace the caller holds. */
const workspaceArgs = { team_id: v.optional(v.id("teams")), personal: v.optional(v.boolean()) };
type WorkspacePick = { team_id?: Id<"teams">; personal?: boolean };

const UNAUTHORIZED = "Unauthorized: sign in, or run `cast auth` on this machine";

async function requireCaller(ctx: Ctx, apiToken?: string): Promise<Id<"users">> {
  const userId = await getAuthenticatedUserId(ctx, apiToken);
  if (!userId) throw new Error(UNAUTHORIZED);
  return userId;
}

// ── Access ───────────────────────────────────────────────────────────────────

/** Whether the caller administers a workspace: the owner of a personal one, an admin member of a team. */
async function administers(ctx: Ctx, userId: Id<"users">, workspace: string): Promise<boolean> {
  const ws = parseWorkspaceKey(workspace);
  if (!ws) return false;
  if (ws.type === "personal") return String(ws.userId) === String(userId);
  const membership = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", ws.teamId)).first();
  return membership?.role === "admin";
}

/** The workspace a write names, refused unless the caller administers it. Exactly one of a team or personal. */
async function writeWorkspace(ctx: Ctx, userId: Id<"users">, pick: WorkspacePick): Promise<{ workspace: string; team_id?: Id<"teams"> } | { error: string }> {
  if (pick.team_id && pick.personal) return { error: "Choose one place for the server: a team or personal, not both" };
  if (!pick.team_id && !pick.personal) return { error: "Say where the server goes: --team <team> for the team, or --personal for you alone" };
  const workspace = pick.team_id ? workspaceKey({ type: "team", teamId: pick.team_id }) : workspaceKey({ type: "personal", userId });
  if (!(await heldKeysFor(ctx, userId)).has(workspace)) return { error: "You are not a member of that team" };
  if (!(await administers(ctx, userId, workspace))) return { error: "Only a team admin adds a shared MCP server or changes it" };
  return { workspace, team_id: pick.team_id };
}

const byName = (ctx: Ctx, workspace: string, name: string): Promise<Server | null> =>
  ctx.db.query("mcp_servers").withIndex("by_workspace_name", (q: any) => q.eq("workspace", workspace).eq("name", name)).first();

/**
 * A server by name inside the workspaces the caller holds. A name held in two
 * of them is refused with how to say which, for a read and a write alike.
 * `admin` also demands that the caller administers it; a member who is not an
 * admin is told so rather than that it does not exist.
 */
async function findServer(ctx: Ctx, userId: Id<"users">, name: string, pick: WorkspacePick, admin: boolean): Promise<Server | { error: string }> {
  if (pick.team_id && pick.personal) return { error: "Choose one place for the server: a team or personal, not both" };
  const held = await heldKeysFor(ctx, userId);
  const keys = pick.team_id ? [workspaceKey({ type: "team", teamId: pick.team_id })] : pick.personal ? [workspaceKey({ type: "personal", userId })] : [...held];
  const found: Server[] = [];
  for (const key of keys) {
    if (!held.has(key)) continue;
    const row = await byName(ctx, key, name.trim());
    if (row) found.push(row);
  }
  if (found.length === 0) return { error: `No shared MCP server ${name} that you can use: cast mcp ls lists them` };
  if (found.length > 1) return { error: `${name} is in more than one of your workspaces: add --team <team> or --personal to say which` };
  if (admin && !(await administers(ctx, userId, found[0].workspace))) return { error: "Only a team admin changes a shared MCP server" };
  return found[0];
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

async function toolCounts(ctx: Ctx, serverId: Id<"mcp_servers">): Promise<{ total: number; enabled: number }> {
  const tools: Doc<"mcp_server_tools">[] = await ctx.db.query("mcp_server_tools").withIndex("by_server", (q: any) => q.eq("server_id", serverId)).collect();
  return { total: tools.length, enabled: tools.filter((t) => t.enabled).length };
}

/** A row as every surface sees it. Built field by field, so a new column never leaks by default. */
async function rowOf(ctx: Ctx, server: Server, userId: Id<"users">): Promise<McpServerRow> {
  const canManage = await administers(ctx, userId, server.workspace);
  const secret = server.key_secret_id ? await ctx.db.get(server.key_secret_id) : null;
  const counts = await toolCounts(ctx, server._id);
  return {
    _id: String(server._id),
    short_id: server.short_id,
    name: server.name,
    host: hostOf(server.url),
    url: canManage ? server.url : undefined,
    workspace: server.workspace,
    team_id: server.team_id ? String(server.team_id) : undefined,
    can_manage: canManage,
    auth_header: server.auth_header,
    auth_scheme: server.auth_scheme,
    has_key: !!secret,
    key_secret_short_id: secret?.short_id,
    tools_total: counts.total,
    tools_enabled: counts.enabled,
    refreshed_at: server.refreshed_at,
    last_error: server.last_error,
    created_at: server.created_at,
  };
}

// ── Reads (any member) ───────────────────────────────────────────────────────

export const list = query({
  args: { api_token: v.optional(v.string()), ...workspaceArgs },
  handler: async (ctx, args): Promise<McpServerRow[]> => {
    const userId = await requireCaller(ctx, args.api_token);
    const held = await heldKeysFor(ctx, userId);
    const keys = args.team_id ? [workspaceKey({ type: "team", teamId: args.team_id })] : args.personal ? [workspaceKey({ type: "personal", userId })] : [...held];
    const rows: McpServerRow[] = [];
    for (const key of keys) {
      if (!held.has(key)) continue;
      const servers: Server[] = await ctx.db.query("mcp_servers").withIndex("by_workspace", (q: any) => q.eq("workspace", key)).take(MAX_SERVERS_PER_WORKSPACE);
      for (const server of servers) rows.push(await rowOf(ctx, server, userId));
    }
    return rows.sort((a, b) => a.name.localeCompare(b.name) || a.workspace.localeCompare(b.workspace));
  },
});

export const tools = query({
  args: { api_token: v.optional(v.string()), name: v.string(), ...workspaceArgs },
  handler: async (ctx, args): Promise<{ server: McpServerRow; tools: McpToolRow[] } | { error: string }> => {
    const userId = await requireCaller(ctx, args.api_token);
    const server = await findServer(ctx, userId, args.name, args, false);
    if ("error" in server) return server;
    const rows: Doc<"mcp_server_tools">[] = await ctx.db.query("mcp_server_tools").withIndex("by_server", (q: any) => q.eq("server_id", server._id)).collect();
    const names = new Map<string, string>();
    for (const id of new Set(rows.map((r) => r.enabled_by).filter(Boolean).map(String))) names.set(id, displayName(await ctx.db.get(id as Id<"users">)));
    return {
      server: await rowOf(ctx, server, userId),
      tools: rows
        .map((r): McpToolRow => ({
          name: r.name,
          description: r.description,
          enabled: r.enabled,
          read_only_hint: r.read_only_hint,
          enabled_by_name: r.enabled_by ? names.get(String(r.enabled_by)) : undefined,
          enabled_at: r.enabled_at,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  },
});

// ── Add and remove ───────────────────────────────────────────────────────────

export const resolveAdd = internalQuery({
  args: { user_id: v.id("users"), name: v.string(), ...workspaceArgs },
  handler: async (ctx, args): Promise<{ workspace: string; team_id?: Id<"teams"> } | { error: string }> => {
    const where = await writeWorkspace(ctx, args.user_id, args);
    if ("error" in where) return where;
    if (await byName(ctx, where.workspace, args.name)) return { error: `${args.name} is already a shared MCP server here: cast mcp ls` };
    return where;
  },
});

export const insertServer = internalMutation({
  args: {
    user_id: v.id("users"),
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    name: v.string(),
    url: v.string(),
    auth_header: v.string(),
    auth_scheme: v.string(),
  },
  handler: async (ctx, args): Promise<{ id: string; short_id: string } | { error: string }> => {
    // Checked again inside the transaction: two adds of one name race past resolveAdd.
    if (await byName(ctx, args.workspace, args.name)) return { error: `${args.name} is already a shared MCP server here: cast mcp ls` };
    const existing: Server[] = await ctx.db.query("mcp_servers").withIndex("by_workspace", (q: any) => q.eq("workspace", args.workspace)).take(MAX_SERVERS_PER_WORKSPACE);
    if (existing.length >= MAX_SERVERS_PER_WORKSPACE) return { error: `A workspace holds at most ${MAX_SERVERS_PER_WORKSPACE} shared MCP servers: remove one first` };
    const now = Date.now();
    const { user_id, ...fields } = args;
    const short_id = await nextShortId(ctx.db as any, "mcp");
    const id = await ctx.db.insert("mcp_servers", { ...fields, short_id, created_by: user_id, created_at: now, updated_by: user_id, updated_at: now });
    return { id: String(id), short_id };
  },
});

export const add = action({
  args: {
    api_token: v.optional(v.string()),
    name: v.string(),
    url: v.string(),
    auth_header: v.optional(v.string()),
    auth_scheme: v.optional(v.string()),
    ...workspaceArgs,
  },
  handler: async (ctx, args): Promise<{ id: string; short_id: string; name: string; host: string } | { error: string }> => {
    const userId: Id<"users"> | null = await ctx.runQuery(internalApi.secrets.callerOf, { api_token: args.api_token });
    if (!userId) return { error: UNAUTHORIZED };
    const name = args.name.trim();
    const header = args.auth_header?.trim() || MCP_DEFAULT_AUTH_HEADER;
    const scheme = args.auth_scheme === undefined ? MCP_DEFAULT_AUTH_SCHEME : args.auth_scheme.trim();
    const problem = serverNameProblem(name) ?? authHeaderProblem(header) ?? authSchemeProblem(scheme);
    if (problem) return { error: problem };
    const base = normalizeOutboundBaseUrl(args.url);
    if (!base.ok) return { error: base.reason };
    // The address is a person's typed word, so it is judged before it is kept and again before every call.
    const refusal = await outboundUrlRefusal(base.url, { policy: mcpPrivateHostPolicy() });
    if (refusal) return { error: `That address is not reachable from codecast's servers: ${refusal}` };
    const where: { workspace: string; team_id?: Id<"teams"> } | { error: string } = await ctx.runQuery(internalApi.mcpServers.resolveAdd, { user_id: userId, name, team_id: args.team_id, personal: args.personal });
    if ("error" in where) return where;
    const made: { id: string; short_id: string } | { error: string } = await ctx.runMutation(internalApi.mcpServers.insertServer, {
      user_id: userId,
      workspace: where.workspace,
      team_id: where.team_id,
      name,
      url: base.url,
      auth_header: header,
      auth_scheme: scheme,
    });
    if ("error" in made) return made;
    return { ...made, name, host: hostOf(base.url) };
  },
});

export const remove = mutation({
  args: { api_token: v.optional(v.string()), name: v.string(), ...workspaceArgs },
  handler: async (ctx, args): Promise<{ removed: true; name: string; key_secret_short_id?: string } | { error: string }> => {
    const userId = await requireCaller(ctx, args.api_token);
    const server = await findServer(ctx, userId, args.name, args, true);
    if ("error" in server) return server;
    for (const tool of await ctx.db.query("mcp_server_tools").withIndex("by_server", (q: any) => q.eq("server_id", server._id)).collect()) await ctx.db.delete(tool._id);
    const secret = server.key_secret_id ? await ctx.db.get(server.key_secret_id) : null;
    await ctx.db.delete(server._id);
    // The key's Vault entry is Ask first, so only a person deletes it, on the Vault page: it stays until then and nothing uses it.
    return { removed: true, name: server.name, key_secret_short_id: secret?.short_id };
  },
});

// ── The key ──────────────────────────────────────────────────────────────────

/** What an action needs to act on a server it may administer; the caller is checked here, so an action never trusts a client's claim. */
export const adminTarget = internalQuery({
  args: { user_id: v.id("users"), name: v.string(), ...workspaceArgs },
  handler: async (ctx, args) => {
    const server = await findServer(ctx, args.user_id, args.name, args, true);
    if ("error" in server) return server;
    return {
      id: server._id,
      short_id: server.short_id,
      name: server.name,
      url: server.url,
      workspace: server.workspace,
      team_id: server.team_id,
      auth_header: server.auth_header,
      auth_scheme: server.auth_scheme,
      key_secret_id: server.key_secret_id,
    };
  },
});

/**
 * The key's ciphertext, for this module's actions only (an internal query: no
 * client reaches it). Its plaintext exists inside an action for the length of
 * one call to the server.
 */
export const keyCipher = internalQuery({
  args: { secret_id: v.id("secrets"), workspace: v.string() },
  handler: async (ctx, args): Promise<string | null> => {
    const secret = await ctx.db.get(args.secret_id);
    if (!secret || secret.workspace !== args.workspace || !secret.value_id) return null;
    return (await ctx.db.get(secret.value_id))?.value_enc ?? null;
  },
});

/**
 * Create the server's Vault entry and attach it, in one transaction. The entry
 * is Ask first from its first moment, so no agent reads it and the daemon's
 * redaction feed never carries it, and no window opens between "created" and
 * "guarded". Its name comes from the server's short id, so a server removed and
 * added again never meets its predecessor's entry.
 */
export const attachNewKey = internalMutation({
  args: { user_id: v.id("users"), server_id: v.id("mcp_servers"), value_enc: v.string(), auth_header: v.optional(v.string()), auth_scheme: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ short_id: string } | { error: string }> => {
    const server = await ctx.db.get(args.server_id);
    if (!server || !(await administers(ctx, args.user_id, server.workspace))) return { error: "The server changed while saving: try again" };
    if (server.key_secret_id) return { error: "The server already has a key: try again" };
    const now = Date.now();
    const name = `${server.short_id}-key`;
    const short_id = await nextShortId(ctx.db as any, "sec");
    const secretId = await ctx.db.insert("secrets", {
      workspace: server.workspace,
      team_id: server.team_id,
      short_id,
      name,
      kind: "key",
      status: "ready",
      note: `The key for the shared MCP server ${server.name}. Set it with cast mcp key set ${server.name}`,
      ask_first: true,
      created_by: args.user_id,
      created_at: now,
      updated_by: args.user_id,
      updated_at: now,
      value_updated_at: now,
    });
    const valueId = await ctx.db.insert("secret_values", { secret_id: secretId, workspace: server.workspace, value_enc: args.value_enc });
    await ctx.db.patch(secretId, { value_id: valueId });
    const row = { _id: secretId, workspace: server.workspace, name, short_id };
    await recordSecretEvent(ctx, row, "created", { actor: args.user_id });
    await recordSecretEvent(ctx, row, "ask_first_on", { actor: args.user_id });
    await ctx.db.patch(server._id, {
      key_secret_id: secretId,
      ...(args.auth_header ? { auth_header: args.auth_header } : {}),
      ...(args.auth_scheme !== undefined ? { auth_scheme: args.auth_scheme } : {}),
      last_error: undefined,
      updated_by: args.user_id,
      updated_at: now,
    });
    return { short_id };
  },
});

export const setAuth = internalMutation({
  args: { user_id: v.id("users"), server_id: v.id("mcp_servers"), auth_header: v.optional(v.string()), auth_scheme: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.server_id, {
      ...(args.auth_header ? { auth_header: args.auth_header } : {}),
      ...(args.auth_scheme !== undefined ? { auth_scheme: args.auth_scheme } : {}),
      last_error: undefined,
      updated_by: args.user_id,
      updated_at: Date.now(),
    });
  },
});

export const setKey = action({
  args: {
    api_token: v.optional(v.string()),
    name: v.string(),
    key: v.string(),
    auth_header: v.optional(v.string()),
    auth_scheme: v.optional(v.string()),
    ...workspaceArgs,
  },
  handler: async (ctx, args): Promise<{ name: string; key_secret_short_id: string; replaced: boolean } | { error: string }> => {
    const userId: Id<"users"> | null = await ctx.runQuery(internalApi.secrets.callerOf, { api_token: args.api_token });
    if (!userId) return { error: UNAUTHORIZED };
    const header = args.auth_header?.trim() || undefined;
    const scheme = args.auth_scheme === undefined ? undefined : args.auth_scheme.trim();
    const problem = keyValueProblem(args.key) ?? (header ? authHeaderProblem(header) : null) ?? (scheme !== undefined ? authSchemeProblem(scheme) : null);
    if (problem) return { error: problem };
    const target = await ctx.runQuery(internalApi.mcpServers.adminTarget, { user_id: userId, name: args.name, team_id: args.team_id, personal: args.personal });
    if ("error" in target) return target;
    const value_enc = await encryptSecret({ value: args.key }, target.workspace);
    if (!target.key_secret_id) {
      const made: { short_id: string } | { error: string } = await ctx.runMutation(internalApi.mcpServers.attachNewKey, {
        user_id: userId, server_id: target.id, value_enc, auth_header: header, auth_scheme: scheme,
      });
      return "error" in made ? made : { name: target.name, key_secret_short_id: made.short_id, replaced: false };
    }
    // A new value in the same Vault entry: the Vault keeps the old one for 7 days and ends any approval given for it.
    // `person` is true because the one writing is the server's admin, through this registry, and not an agent holding the key's approval.
    const secret = await ctx.runQuery(internalApi.secrets.valueTarget, { user_id: userId, ref: String(target.key_secret_id), want: "ready" });
    if ("error" in secret) return { error: `The server's key entry could not be found in the Vault (${secret.error})` };
    const stored = await ctx.runMutation(internalApi.secrets.storeValue, {
      user_id: userId, id: secret.id, workspace: secret.workspace, value_enc, event: "rotated", person: true,
    });
    if (stored?.error) return { error: stored.error };
    await ctx.runMutation(internalApi.mcpServers.setAuth, { user_id: userId, server_id: target.id, auth_header: header, auth_scheme: scheme });
    return { name: target.name, key_secret_short_id: stored.short_id, replaced: true };
  },
});

/**
 * What the gateway and the refresh need to call a server: its address and
 * the header (name and whole value) the key travels in. Reads the key out of
 * the Vault, in the caller's action, and nowhere else: this is the only place
 * a key is decrypted, and what it returns is never a function's return value.
 * Null `header` means the server has no key. A key that no longer decrypts
 * (the workspace moved, the deployment key changed) is a sentence for the admin.
 */
export async function keyFor(
  ctx: { runQuery: (fn: any, args: any) => Promise<any> },
  target: { url: string; workspace: string; auth_header: string; auth_scheme: string; key_secret_id?: Id<"secrets"> },
): Promise<{ endpoint: { url: string; header?: { name: string; value: string }; key?: string } } | { error: string }> {
  if (!target.key_secret_id) return { endpoint: { url: target.url } };
  const enc: string | null = await ctx.runQuery(internalApi.mcpServers.keyCipher, { secret_id: target.key_secret_id, workspace: target.workspace });
  const payload = enc ? await decryptSecret(enc, target.workspace) : null;
  const key = payload && "value" in payload ? payload.value : undefined;
  if (!key) return { error: "The server's key no longer decrypts: set it again with cast mcp key set" };
  // A key goes into one header line, whatever the Vault holds.
  if (keyValueProblem(key)) return { error: "The server's key is not one line of plain ASCII: set it again with cast mcp key set" };
  return { endpoint: { url: target.url, key, header: { name: target.auth_header, value: authHeaderValue(target.auth_scheme, key) } } };
}

// ── Tools ────────────────────────────────────────────────────────────────────

const toolValidator = v.object({
  name: v.string(),
  description: v.optional(v.string()),
  input_schema_json: v.string(),
  read_only_hint: v.optional(v.boolean()),
});

/**
 * A refresh's result, stored. Every tool the server still lists keeps its
 * `enabled` flag and takes the new description, schema and hint; a tool the
 * server no longer lists is deleted (so one that returns starts off); a tool
 * it lists for the first time is inserted off.
 */
export const storeTools = internalMutation({
  args: { user_id: v.id("users"), server_id: v.id("mcp_servers"), tools: v.array(toolValidator) },
  handler: async (ctx, args): Promise<{ total: number; added: string[]; removed: string[]; enabled: number }> => {
    const server = await ctx.db.get(args.server_id);
    if (!server) return { total: 0, added: [], removed: [], enabled: 0 };
    const existing: Doc<"mcp_server_tools">[] = await ctx.db.query("mcp_server_tools").withIndex("by_server", (q: any) => q.eq("server_id", server._id)).collect();
    const have = new Map(existing.map((t) => [t.name, t]));
    const listed = new Set(args.tools.map((t) => t.name));
    const added: string[] = [];
    for (const tool of args.tools) {
      const row = have.get(tool.name);
      if (row) await ctx.db.patch(row._id, { description: tool.description, input_schema_json: tool.input_schema_json, read_only_hint: tool.read_only_hint });
      else {
        await ctx.db.insert("mcp_server_tools", { server_id: server._id, workspace: server.workspace, ...tool, enabled: false });
        added.push(tool.name);
      }
    }
    const removed: string[] = [];
    for (const row of existing) {
      if (listed.has(row.name)) continue;
      await ctx.db.delete(row._id);
      removed.push(row.name);
    }
    await ctx.db.patch(server._id, { refreshed_at: Date.now(), refreshed_by: args.user_id, last_error: undefined });
    return { total: args.tools.length, added, removed, enabled: existing.filter((t) => t.enabled && listed.has(t.name)).length };
  },
});

export const storeFailure = internalMutation({
  args: { user_id: v.id("users"), server_id: v.id("mcp_servers"), error: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.server_id, { refreshed_at: Date.now(), refreshed_by: args.user_id, last_error: args.error.slice(0, MAX_ERROR_CHARS) });
  },
});

export const refresh = action({
  args: { api_token: v.optional(v.string()), name: v.string(), ...workspaceArgs },
  handler: async (ctx, args): Promise<{ name: string; total: number; added: string[]; removed: string[]; enabled: number } | { error: string }> => {
    const userId: Id<"users"> | null = await ctx.runQuery(internalApi.secrets.callerOf, { api_token: args.api_token });
    if (!userId) return { error: UNAUTHORIZED };
    const target = await ctx.runQuery(internalApi.mcpServers.adminTarget, { user_id: userId, name: args.name, team_id: args.team_id, personal: args.personal });
    if ("error" in target) return target;
    const fail = async (error: string) => {
      await ctx.runMutation(internalApi.mcpServers.storeFailure, { user_id: userId, server_id: target.id, error });
      return { error };
    };
    const call = await keyFor(ctx, target);
    if ("error" in call) return await fail(call.error);
    try {
      const found = await discoverTools(call.endpoint);
      const stored = await ctx.runMutation(internalApi.mcpServers.storeTools, { user_id: userId, server_id: target.id, tools: found.tools });
      return { name: target.name, ...stored };
    } catch (error) {
      // An McpError's message is safe by construction (no key, no address beyond the host, no body). Nothing else is repeated.
      return await fail(error instanceof McpError ? error.message : "Could not read the server's tools");
    }
  },
});

export const setTools = mutation({
  args: {
    api_token: v.optional(v.string()),
    name: v.string(),
    tools: v.array(v.string()),
    enabled: v.boolean(),
    /** Turn every tool off. Never a way to turn every tool on: each one is a person's choice. */
    all: v.optional(v.boolean()),
    ...workspaceArgs,
  },
  handler: async (ctx, args): Promise<{ changed: string[] } | { error: string }> => {
    const userId = await requireCaller(ctx, args.api_token);
    const server = await findServer(ctx, userId, args.name, args, true);
    if ("error" in server) return server;
    if (args.all && args.enabled) return { error: "Turn tools on by name: each tool is your choice" };
    const rows: Doc<"mcp_server_tools">[] = await ctx.db.query("mcp_server_tools").withIndex("by_server", (q: any) => q.eq("server_id", server._id)).collect();
    const wanted = args.all ? rows : rows.filter((r) => args.tools.includes(r.name));
    const unknown = args.all ? [] : args.tools.filter((t) => !rows.some((r) => r.name === t));
    if (unknown.length) return { error: `${server.name} lists no tool named ${unknown.slice(0, 5).join(", ")}: cast mcp tools ${server.name} shows what it lists, and cast mcp refresh ${server.name} reads it again` };
    if (!wanted.length) return { error: "Name the tools to change" };
    const now = Date.now();
    const changed: string[] = [];
    for (const row of wanted) {
      if (row.enabled === args.enabled) continue;
      await ctx.db.patch(row._id, args.enabled ? { enabled: true, enabled_by: userId, enabled_at: now } : { enabled: false, enabled_by: undefined, enabled_at: undefined });
      changed.push(row.name);
    }
    return { changed };
  },
});
