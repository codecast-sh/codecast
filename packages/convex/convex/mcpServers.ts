// Shared MCP servers (docs/architecture/shared-mcp-servers.md): the registry.
//
// An admin registers a remote MCP server once for a workspace. Its key lives
// in the Vault, in an entry this registry owns (`managed_by`, lib/managedSecret):
// the Vault never shows, reads, replaces, deletes or approves it for anyone,
// so only this module's admin-only key set changes it, and only its actions
// ever decrypt it, to call the server. No query or action here returns it,
// writes it to a log or puts it in an error, and no row names the entry.
//
// Access is the workspace's, the way every workspace table does it (CLAUDE.md
// "Workspace access vs routing"): any member reads a server and its tools, only
// the workspace's admins (the owner, for a personal one) add or remove a
// server, set its key or refresh its tools. A tool starts off, and only a
// person signed in to the app turns one on, never an api token (an agent holds
// one): the server's `readOnlyHint` is shown as its claim and decides nothing.
// The person approves the definition they saw: a refresh that finds another
// name, description, schema or hint turns the tool off again, and a tool the
// server no longer lists is dropped and starts off if it returns.
//
// The gateway that calls an enabled tool for a session (and logs every call)
// is the next piece. It reads what this module stores through `keyFor`, serves
// the stored definition, and calls a tool only while the hash of that
// definition equals the one a person approved (`approved_hash`).
import { v } from "convex/values";
import { action, internalMutation, internalQuery, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { getAuthUserId } from "@convex-dev/auth/server";
import { heldKeysFor, workspaceKey, parseWorkspaceKey } from "./lib/accessKeys";
import { isTeamAdmin } from "./privacy";
import { MANAGED_BY_MCP_SERVER } from "./lib/managedSecret";
import { encryptSecret, decryptSecret } from "./secrets";
import { nextShortId } from "./counters";
import { displayName } from "./lib/displayNames";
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
  toolDefinitionHash,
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
  return await isTeamAdmin(ctx, userId, ws.teamId);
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
          changed_at: r.changed_at,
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
    // Who may add comes first: a non-admin makes the backend resolve no address at all.
    const where: { workspace: string; team_id?: Id<"teams"> } | { error: string } = await ctx.runQuery(internalApi.mcpServers.resolveAdd, { user_id: userId, name, team_id: args.team_id, personal: args.personal });
    if ("error" in where) return where;
    // The address is a person's typed word, so it is judged before it is kept and again before every call.
    const refusal = await outboundUrlRefusal(base.url, { policy: mcpPrivateHostPolicy() });
    if (refusal) return { error: `That address is not reachable from codecast's servers: ${refusal}` };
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
  handler: async (ctx, args): Promise<{ removed: true; name: string } | { error: string }> => {
    const userId = await requireCaller(ctx, args.api_token);
    const server = await findServer(ctx, userId, args.name, args, true);
    if ("error" in server) return server;
    const refusal = (await heldKey(ctx, server)) ? keyChangeRefusal(server, !!(await getAuthUserId(ctx)), "removes the server and its key") : null;
    if (refusal) return { error: refusal };
    for (const tool of await ctx.db.query("mcp_server_tools").withIndex("by_server", (q: any) => q.eq("server_id", server._id)).collect()) await ctx.db.delete(tool._id);
    // The key's Vault entry is this registry's: it goes with the server, value and all.
    if (server.key_secret_id) await dropKeyEntry(ctx, server.key_secret_id);
    await ctx.db.delete(server._id);
    return { removed: true, name: server.name };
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
    if (!secret || secret.workspace !== args.workspace || secret.managed_by !== MANAGED_BY_MCP_SERVER || !secret.value_id) return null;
    return (await ctx.db.get(secret.value_id))?.value_enc ?? null;
  },
});

/** Delete a key entry and its value: the registry's own, so the Vault's events, versions and approvals never held any of it. */
async function dropKeyEntry(ctx: Ctx, secretId: Id<"secrets">): Promise<void> {
  for (const value of await ctx.db.query("secret_values").withIndex("by_secret", (q: any) => q.eq("secret_id", secretId)).collect()) await ctx.db.delete(value._id);
  await ctx.db.delete(secretId);
}

/** The key entry a server holds, when it holds one: a pointer to an entry that is gone counts as no key. */
async function heldKey(ctx: Ctx, server: Server): Promise<Doc<"secrets"> | null> {
  const entry = server.key_secret_id ? await ctx.db.get(server.key_secret_id) : null;
  return entry && entry.managed_by === MANAGED_BY_MCP_SERVER && entry.workspace === server.workspace ? entry : null;
}

/**
 * The Vault's Ask first rule, for the key the registry owns: an api token (what
 * an agent holds) fills a key that is missing and never replaces or deletes one
 * that is set, because a key swapped for one the agent chose sends the next
 * call's traffic to that key's owner. A person signed in to the app does both.
 */
const keyChangeRefusal = (server: Server, person: boolean, change: string): string | null =>
  person ? null : `${server.name}'s key is held, so only a person ${change}: do it in the app, under Settings, Shared MCP servers`;

/**
 * Store the server's key in the entry the registry owns, creating it when the
 * server has none (or its entry is gone). The entry is Ask first and managed
 * from its first moment, so the Vault never lists, reads or redacts it and no
 * window opens between "created" and "guarded". A replacement overwrites the
 * value in place and keeps no earlier one: an admin sets the key again, and a
 * stale key has no use. The name comes from the server's short id and is
 * checked free in the workspace, so a server removed and added again never
 * meets its predecessor's entry or a person's own secret.
 */
export const storeKey = internalMutation({
  args: { user_id: v.id("users"), person: v.boolean(), server_id: v.id("mcp_servers"), value_enc: v.string(), auth_header: v.optional(v.string()), auth_scheme: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ replaced: boolean } | { error: string }> => {
    const server = await ctx.db.get(args.server_id);
    if (!server || !(await administers(ctx, args.user_id, server.workspace))) return { error: "The server changed while saving: try again" };
    const held = await heldKey(ctx, server);
    const refusal = held ? keyChangeRefusal(server, args.person, "replaces it") : null;
    if (refusal) return { error: refusal };
    const now = Date.now();
    const auth = {
      ...(args.auth_header ? { auth_header: args.auth_header } : {}),
      ...(args.auth_scheme !== undefined ? { auth_scheme: args.auth_scheme } : {}),
      last_error: undefined,
      updated_by: args.user_id,
      updated_at: now,
    };
    if (held) {
      const valueId = await ctx.db.insert("secret_values", { secret_id: held._id, workspace: held.workspace, value_enc: args.value_enc });
      for (const old of await ctx.db.query("secret_values").withIndex("by_secret", (q: any) => q.eq("secret_id", held._id)).collect()) if (old._id !== valueId) await ctx.db.delete(old._id);
      await ctx.db.patch(held._id, { value_id: valueId, updated_by: args.user_id, updated_at: now, value_updated_at: now });
      await ctx.db.patch(server._id, auth);
      return { replaced: true };
    }
    const taken = async (name: string) => !!(await ctx.db.query("secrets").withIndex("by_workspace_name", (q: any) => q.eq("workspace", server.workspace).eq("name", name)).first());
    let name = `${server.short_id}-key`;
    for (let n = 2; (await taken(name)) && n < 50; n++) name = `${server.short_id}-key-${n}`;
    const short_id = await nextShortId(ctx.db as any, "sec");
    const secretId = await ctx.db.insert("secrets", {
      workspace: server.workspace,
      team_id: server.team_id,
      short_id,
      name,
      kind: "key",
      status: "ready",
      managed_by: MANAGED_BY_MCP_SERVER,
      ask_first: true,
      created_by: args.user_id,
      created_at: now,
      updated_by: args.user_id,
      updated_at: now,
      value_updated_at: now,
    });
    const valueId = await ctx.db.insert("secret_values", { secret_id: secretId, workspace: server.workspace, value_enc: args.value_enc });
    await ctx.db.patch(secretId, { value_id: valueId });
    await ctx.db.patch(server._id, { key_secret_id: secretId, ...auth });
    return { replaced: false };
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
  handler: async (ctx, args): Promise<{ name: string; replaced: boolean } | { error: string }> => {
    const userId: Id<"users"> | null = await ctx.runQuery(internalApi.secrets.callerOf, { api_token: args.api_token });
    if (!userId) return { error: UNAUTHORIZED };
    const header = args.auth_header?.trim() || undefined;
    const scheme = args.auth_scheme === undefined ? undefined : args.auth_scheme.trim();
    const problem = keyValueProblem(args.key) ?? (header ? authHeaderProblem(header) : null) ?? (scheme !== undefined ? authSchemeProblem(scheme) : null);
    if (problem) return { error: problem };
    const target = await ctx.runQuery(internalApi.mcpServers.adminTarget, { user_id: userId, name: args.name, team_id: args.team_id, personal: args.personal });
    if ("error" in target) return target;
    const value_enc = await encryptSecret({ value: args.key }, target.workspace);
    const stored: { replaced: boolean } | { error: string } = await ctx.runMutation(internalApi.mcpServers.storeKey, {
      user_id: userId, person: !!(await getAuthUserId(ctx)), server_id: target.id, value_enc, auth_header: header, auth_scheme: scheme,
    });
    return "error" in stored ? stored : { name: target.name, replaced: stored.replaced };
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

type Stored = { total: number; added: string[]; removed: string[]; changed: string[]; enabled: number };

/**
 * A refresh's result, stored. A tool the server still lists takes the new
 * description, schema and hint, and keeps its `enabled` flag only while the
 * definition still hashes to the one a person approved: another definition
 * turns the tool off and records when (`changed_at`, reported as "changed, now
 * off"), because the person approved what they saw. A tool the server no
 * longer lists is deleted (so one that returns starts off), and a tool it
 * lists for the first time is inserted off.
 */
export const storeTools = internalMutation({
  args: { user_id: v.id("users"), server_id: v.id("mcp_servers"), tools: v.array(toolValidator) },
  handler: async (ctx, args): Promise<Stored> => {
    const server = await ctx.db.get(args.server_id);
    if (!server) return { total: 0, added: [], removed: [], changed: [], enabled: 0 };
    const existing: Doc<"mcp_server_tools">[] = await ctx.db.query("mcp_server_tools").withIndex("by_server", (q: any) => q.eq("server_id", server._id)).collect();
    const have = new Map(existing.map((t) => [t.name, t]));
    const listed = new Set(args.tools.map((t) => t.name));
    const added: string[] = [];
    const changed: string[] = [];
    const now = Date.now();
    for (const tool of args.tools) {
      const row = have.get(tool.name);
      if (!row) {
        await ctx.db.insert("mcp_server_tools", { server_id: server._id, workspace: server.workspace, ...tool, enabled: false });
        added.push(tool.name);
        continue;
      }
      const drifted = row.enabled && row.approved_hash !== (await toolDefinitionHash(tool));
      await ctx.db.patch(row._id, {
        description: tool.description,
        input_schema_json: tool.input_schema_json,
        read_only_hint: tool.read_only_hint,
        ...(drifted ? { enabled: false, enabled_by: undefined, enabled_at: undefined, approved_hash: undefined, changed_at: now } : {}),
      });
      if (drifted) changed.push(tool.name);
    }
    const removed: string[] = [];
    for (const row of existing) {
      if (listed.has(row.name)) continue;
      await ctx.db.delete(row._id);
      removed.push(row.name);
    }
    await ctx.db.patch(server._id, { refreshed_at: now, refreshed_by: args.user_id, last_error: undefined });
    return { total: args.tools.length, added, removed, changed, enabled: existing.filter((t) => t.enabled && listed.has(t.name) && !changed.includes(t.name)).length };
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
  handler: async (ctx, args): Promise<({ name: string } & Stored) | { error: string }> => {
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
    // Turning a tool on is a person's act in the app: an api token is what an agent holds, and an agent never widens what it may call. Off stays open to either.
    const person = await getAuthUserId(ctx);
    if (args.enabled && !person) return { error: "Only a person turns a tool on: do it in codecast, under Settings, Shared MCP servers" };
    const userId = args.enabled && person ? person : await requireCaller(ctx, args.api_token);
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
      await ctx.db.patch(row._id, args.enabled
        ? { enabled: true, enabled_by: userId, enabled_at: now, approved_hash: await toolDefinitionHash(row), changed_at: undefined }
        : { enabled: false, enabled_by: undefined, enabled_at: undefined, approved_hash: undefined });
      changed.push(row.name);
    }
    return { changed };
  },
});
