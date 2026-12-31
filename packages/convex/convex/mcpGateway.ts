// Shared MCP servers, the gateway (docs/architecture/shared-mcp-servers.md): what
// runs one tool call for a session and records every call.
//
// A session's agent reaches a shared server only through here, and only a tool
// a person turned on whose stored definition still hashes to the one they
// approved (`approved_hash`), and that the server marks read only: tools that
// change things wait for a later step. The gateway serves that stored definition
// and never what the server says now. And nothing refreshes a server on a
// schedule, so each call also lists the server's tools after the handshake and
// reads the named one the way a refresh does: unless it hashes to what a person
// approved, no tools/call is sent, the row is `denied` and the tool turns off with
// `changed_at` (`changed`). The extra list counts inside the call's one deadline.
// The read only hint is the server's own word, so a server can still mislabel a
// writing tool: the person who turns a tool on carries that judgment. The key is decrypted
// in the action that makes the call (`keyFor`), rides in one header and is
// dropped with the call; what the server answers is scrubbed of it, of the
// header value and of the address before it is cut and returned. Every
// request goes through the outbound guard under one deadline per call.
//
// Access is the workspace's, as in the registry: any member's session may call,
// only the workspace's admins read the log. A session that resolves to a
// workspace (its team when it is team visible, else its owner's own) uses only
// that workspace's servers, so a session whose folder is personal does not spend a
// team's key by accident. That is advisory: the session is the client's word
// (`cast` sends the one it runs in), and a call that names none is allowed and
// reaches any workspace the caller holds. The membership check is the access rule
// itself, and such a call is marked `no_session` in the log.
//
// Every call that names a server the caller can use is a row of `mcp_calls`,
// written before the server is asked (so a call whose action dies leaves its
// trace) and finished after. A row whose action died is never closed: it stays
// `started`, and the log shows it as it is until retention removes it. A call that cannot be tied to a server and a
// workspace (an unknown name, an outsider, a session that is not the caller's or
// not known yet, a name too long to be one) has no workspace to be logged in,
// and leaves no row. The row holds who, which server and tool, when, how long,
// how big and the outcome, never the arguments or the answer, and no sentence
// the server wrote. Every string a caller supplies is bounded before it is read
// or stored. A row carries the server's name, and the log is read by workspace and
// name, so it outlives the server: a removed server's last 30 days stay readable to
// the workspace's admins, and so do those of a server added again under its name.
import { v } from "convex/values";
import { action, internalMutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { workspaceKey } from "./lib/accessKeys";
import { resolveSessionConversation } from "./lib/access";
import { teamVisibleConvTeam } from "./privacy";
import { namerFor } from "./lib/personNaming";
import { clipText } from "./lib/wellFormed";
import { McpError, McpToolChanged, callTool } from "./lib/mcpHttpClient";
import { administers, findServer, keyFor, recount, serverById, type Server } from "./mcpServers";
import { heldKeysFor } from "./lib/accessKeys";
import { RECORDS_KEPT } from "./lib/recordsKept";
import type { MutationCtx } from "./_generated/server";
import { serverNameProblem, toolDefinitionHash } from "@codecast/shared/contracts/mcpServers";
import {
  MCP_CALLS_PAGE,
  MCP_CALLS_PER_PERSON_PER_MINUTE,
  MCP_CALLS_PER_SESSION_PER_MINUTE,
  MCP_CALLS_PER_WORKSPACE_PER_MINUTE,
  MCP_CALL_RETENTION_DAYS,
  MCP_MAX_ARGS_BYTES,
  MCP_MAX_SERVER_NAME_CHARS,
  MCP_MAX_SESSION_REF_CHARS,
  MCP_MAX_TOOL_NAME_CHARS,
  MCP_RATE_WINDOW_MS,
  type McpCallResult,
  type McpCallRow,
  type McpToolDefinition,
} from "@codecast/shared/contracts/mcpGateway";

// The generated api types do not know this module yet: the established way for a new one.
const internalApi = internal as any;

type Ctx = { db: any };
type Place = { team_id?: Id<"teams">; personal?: boolean };

const pickArgs = { team_id: v.optional(v.id("teams")), personal: v.optional(v.boolean()) };
const viaValidator = v.union(v.literal("person"), v.literal("token"));
const UNAUTHORIZED = "Unauthorized: sign in, or run `cast auth` on this machine";
const TURN_ON = "a person turns it on in the app, under Settings, Shared MCP servers";
const MAX_ERROR_CHARS = 300;
export const READ_ONLY_ONLY = (tool: string) => `${tool} can change things (the server does not mark it read only), and only read-only tools can be called for now`;

/** The characters a tool name may have, the rule a stored name already passed (normalizeTools). Nothing else reaches a row or a sentence. */
const PRINTABLE = /^[\x21-\x7e]+$/;

/**
 * A caller's names are read and stored only when they are the length and the
 * characters a name can have: nothing else is a name, and a control character in
 * one would reach a row, a sentence and an admin's terminal. The sentences never
 * repeat what was sent.
 */
function inputProblem(a: { name?: string; tool?: string; conversation_ref?: string }): string | null {
  if (a.name !== undefined) {
    if (a.name.length > MCP_MAX_SERVER_NAME_CHARS) return `That server name is too long: a server name is at most ${MCP_MAX_SERVER_NAME_CHARS} characters`;
    // The lookup trims the name (findServer), so the rule reads the same name.
    const problem = serverNameProblem(a.name.trim());
    if (problem) return problem;
  }
  if (a.tool !== undefined) {
    if (a.tool.length > MCP_MAX_TOOL_NAME_CHARS) return `That tool name is too long: a tool name is at most ${MCP_MAX_TOOL_NAME_CHARS} characters`;
    if (!PRINTABLE.test(a.tool)) return "That is not a tool name: a tool name is printable characters with no spaces";
  }
  if (a.conversation_ref !== undefined) {
    if (a.conversation_ref.length > MCP_MAX_SESSION_REF_CHARS) return "That session id is too long";
    if (!PRINTABLE.test(a.conversation_ref)) return "That is not a session id";
  }
  return null;
}

const utf8 = (text: string): number => new TextEncoder().encode(text).length;
const keyOf = (pick: Place, userId: Id<"users">): string | undefined =>
  pick.team_id ? workspaceKey({ type: "team", teamId: pick.team_id }) : pick.personal ? workspaceKey({ type: "personal", userId }) : undefined;

/**
 * The server a call or a definition read names, and the session behind it.
 * A session that is given must be known and the caller's own, and then it keeps
 * to its own workspace: its team when it is team visible, else its owner's. A
 * server named in another workspace is refused with where it is. No session
 * means any workspace the caller holds, and a name held in two is refused with
 * how to say which (findServer). A session id that does not resolve is refused,
 * never read as no session, so a stale id cannot widen what a call reaches.
 */
async function serverFor(
  ctx: Ctx,
  userId: Id<"users">,
  asked: string,
  pick: Place,
  sessionRef: string | undefined,
): Promise<{ server: Server; conversation: Doc<"conversations"> | null } | { error: string }> {
  // The name as the lookup reads it: every sentence below says this one, never the edges a caller padded it with.
  const name = asked.trim();
  if (!sessionRef) {
    const found = await findServer(ctx, userId, name, pick, false);
    return "error" in found ? found : { server: found, conversation: null };
  }
  const conversation: Doc<"conversations"> | null = await resolveSessionConversation(ctx as any, userId, sessionRef);
  if (!conversation) return { error: "This session is not known to codecast yet: try again in a moment" };
  // A teammate can see a team visible session and still it is not theirs: calls are logged under, and held to the minute of, the person who owns it.
  if (String(conversation.user_id) !== String(userId)) return { error: "This session belongs to someone else: a call runs in your own session" };
  const team = teamVisibleConvTeam(conversation);
  const own: Place = team ? { team_id: team } : { personal: true };
  const explicit = keyOf(pick, userId);
  if (explicit && explicit !== keyOf(own, userId)) {
    return { error: "This session works in another workspace than the one you named: a session uses the shared servers of its own workspace" };
  }
  const found = await findServer(ctx, userId, name, own, false);
  if ("error" in found) {
    const elsewhere = await findServer(ctx, userId, name, {}, false);
    return "error" in elsewhere ? found : { error: `${name} is in another workspace than this session's: a session uses the shared servers of its own workspace (its team's, or yours alone when it is personal)` };
  }
  return { server: found, conversation };
}

async function toolRow(ctx: Ctx, server: Server, name: string): Promise<Doc<"mcp_server_tools"> | null> {
  return await ctx.db.query("mcp_server_tools").withIndex("by_server_name", (q: any) => q.eq("server_id", server._id).eq("name", name)).first();
}

/**
 * Why a stored tool may not be called, or null. It is on, a person approved a
 * definition, that is the definition stored now, and the stored text still
 * hashes to it, so a row edited or half written serves nothing. And the server
 * marks it read only: a tool it marks as writing, or leaves unmarked, waits.
 */
async function toolRefusal(ctx: Ctx, row: Doc<"mcp_server_tools"> | null, serverName: string, tool: string): Promise<string | null> {
  if (!row) return `${serverName} has no tool ${tool}: cast mcp tools ${serverName} lists them`;
  if (row.changed_at && !row.enabled) return `${tool} changed on the server since a person turned it on, so it is off until a person reads the change and turns it on again in the app`;
  if (!row.enabled) return `${tool} is off: ${TURN_ON}`;
  if (!row.approved_hash || row.approved_hash !== row.definition_hash) return `${tool} is not the definition a person approved: ${TURN_ON}`;
  const detail = await ctx.db.query("mcp_tool_details").withIndex("by_tool", (q: any) => q.eq("tool_id", row._id)).first();
  const stored = detail ? await toolDefinitionHash({ name: row.name, description: detail.description, input_schema_json: detail.input_schema_json, read_only_hint: row.read_only_hint }) : null;
  if (stored !== row.approved_hash) return `${tool} is not the definition a person approved: ${TURN_ON}`;
  // Step 1 calls read only tools. The hint is the server's word and is part of the approved hash, so a call checks it live too.
  if (row.read_only_hint !== true) return READ_ONLY_ONLY(tool);
  return null;
}

/**
 * The rolling minute's rule, counted from the log itself. A session (or, with no
 * session, a person's own calls) gets MCP_CALLS_PER_SESSION_PER_MINUTE, a person
 * across all their sessions MCP_CALLS_PER_PERSON_PER_MINUTE, and a workspace
 * MCP_CALLS_PER_WORKSPACE_PER_MINUTE. The first two count every call the caller
 * made, refused ones too, so a loop of refusals is held and the log stays
 * bounded. The workspace counts only calls that reached, or were about to reach,
 * the server (`started`, `ok`, `error`), so refused calls cannot lock a team out.
 * A call held back counts toward none, so a client that waits is let through.
 *
 * Every read is one status at a time through an index that starts with the status
 * and is bounded at the limit it feeds, so a refused row is never read by a count
 * it is not part of, and the work does not grow with a loop of refusals. The
 * person's counts come first, and the workspace's only once they pass. A held
 * back row has a status of its own, outside every counted range, so the repeat
 * that is patched onto it conflicts with no one else's count. Returns the
 * sentence, and the held back row when this person already has one for the server
 * in the last minute.
 */
const PERSON_STATUSES = ["started", "ok", "error", "denied"] as const;
const SERVER_STATUSES = ["started", "ok", "error"] as const;

export async function rateRefusal(
  ctx: Ctx,
  server: Server,
  userId: Id<"users">,
  conversationId: Id<"conversations"> | undefined,
  now: number,
): Promise<{ error: string; held?: Doc<"mcp_calls"> } | null> {
  const since = now - MCP_RATE_WINDOW_MS;
  const oldestFirst = (rows: Doc<"mcp_calls">[]) => rows.sort((a, b) => a.created_at - b.created_at);
  const wait = (oldest: number) => Math.max(1, Math.ceil((oldest + MCP_RATE_WINDOW_MS - now) / 1000));
  // The held row of this person on this server, found by its own index so no other server's rows can crowd it out.
  const heldBack = async (): Promise<Doc<"mcp_calls"> | undefined> =>
    (await ctx.db
      .query("mcp_calls")
      .withIndex("by_user_server_status_created", (q: any) => q.eq("user_id", userId).eq("server_id", server._id).eq("status", "limited").gt("created_at", since))
      .first()) ?? undefined;
  const person: Doc<"mcp_calls">[] = [];
  for (const status of PERSON_STATUSES) {
    person.push(...(await ctx.db.query("mcp_calls").withIndex("by_user_status_created", (q: any) => q.eq("user_id", userId).eq("status", status).gt("created_at", since)).take(MCP_CALLS_PER_PERSON_PER_MINUTE)));
  }
  oldestFirst(person);
  const session = person.filter((r) => String(r.conversation_id ?? "") === String(conversationId ?? ""));
  if (session.length >= MCP_CALLS_PER_SESSION_PER_MINUTE) {
    return { error: `Too many calls from this ${conversationId ? "session" : "person"}: ${MCP_CALLS_PER_SESSION_PER_MINUTE} a minute. Try again in ${wait(session[0].created_at)} seconds`, held: await heldBack() };
  }
  if (person.length >= MCP_CALLS_PER_PERSON_PER_MINUTE) {
    return { error: `Too many calls from you across your sessions: ${MCP_CALLS_PER_PERSON_PER_MINUTE} a minute. Try again in ${wait(person[0].created_at)} seconds`, held: await heldBack() };
  }
  const reached: Doc<"mcp_calls">[] = [];
  for (const status of SERVER_STATUSES) {
    reached.push(...(await ctx.db.query("mcp_calls").withIndex("by_workspace_status_created", (q: any) => q.eq("workspace", server.workspace).eq("status", status).gt("created_at", since)).take(MCP_CALLS_PER_WORKSPACE_PER_MINUTE)));
  }
  if (reached.length >= MCP_CALLS_PER_WORKSPACE_PER_MINUTE) {
    return { error: `Too many calls on this workspace's servers: ${MCP_CALLS_PER_WORKSPACE_PER_MINUTE} a minute. Try again in ${wait(oldestFirst(reached)[0].created_at)} seconds`, held: await heldBack() };
  }
  return null;
}

/**
 * Open a call: resolve the server for the caller's session (a call that names no
 * server the caller can use is refused with no row, as above), refuse what must
 * be refused once it has (each such refusal is a row), and write the row the call
 * will finish. Returns what the action needs to call the server, none
 * of it ever sent to a client.
 */
export const begin = internalMutation({
  args: {
    user_id: v.id("users"),
    via: viaValidator,
    conversation_ref: v.optional(v.string()),
    name: v.string(),
    tool: v.string(),
    arg_bytes: v.number(),
    ...pickArgs,
  },
  handler: async (ctx, a) => {
    const found = await serverFor(ctx, a.user_id, a.name, a, a.conversation_ref);
    if ("error" in found) return found;
    const { server, conversation } = found;
    const now = Date.now();
    const base = {
      workspace: server.workspace,
      team_id: server.team_id,
      server_id: server._id,
      server_name: server.name,
      tool: a.tool.slice(0, MCP_MAX_TOOL_NAME_CHARS),
      user_id: a.user_id,
      via: a.via,
      conversation_id: conversation?._id,
      ms: 0,
      bytes: 0,
      arg_bytes: a.arg_bytes,
      created_at: now,
    };
    const refuse = async (status: "denied" | "limited", error: string) => {
      await ctx.db.insert("mcp_calls", { ...base, status, error: clipText(error, MAX_ERROR_CHARS) });
      return { error };
    };
    const limit = await rateRefusal(ctx, server, a.user_id, conversation?._id, now);
    if (limit) {
      // One row per person and server per minute: further attempts in it are counted on that row, so a loop cannot grow the log.
      if (limit.held) {
        await ctx.db.patch(limit.held._id, { repeats: (limit.held.repeats ?? 1) + 1 });
        return { error: limit.error };
      }
      return await refuse("limited", limit.error);
    }
    if (a.arg_bytes > MCP_MAX_ARGS_BYTES) return await refuse("denied", `The arguments are over ${MCP_MAX_ARGS_BYTES / 1024} KB`);
    const row = await toolRow(ctx, server, a.tool);
    const refusal = await toolRefusal(ctx, row, server.name, a.tool);
    if (refusal) return await refuse("denied", refusal);
    const callId: Id<"mcp_calls"> = await ctx.db.insert("mcp_calls", { ...base, status: "started" });
    return {
      call_id: callId,
      tool_id: (row as Doc<"mcp_server_tools">)._id,
      // The approval the call is held to: the action checks the server's own listing against it.
      approved_hash: (row as Doc<"mcp_server_tools">).approved_hash as string,
      target: {
        id: server._id,
        name: server.name,
        url: server.url,
        workspace: server.workspace,
        auth_header: server.auth_header,
        auth_scheme: server.auth_scheme,
        key_secret_id: server.key_secret_id,
      },
    };
  },
});

/** Close a call's row with its outcome. Only a call that is still open: a finished row is never rewritten. */
export const finish = internalMutation({
  args: {
    call_id: v.id("mcp_calls"),
    status: v.union(v.literal("ok"), v.literal("error"), v.literal("denied")),
    ms: v.number(),
    bytes: v.number(),
    error: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const row = await ctx.db.get(a.call_id);
    if (!row || row.status !== "started") return;
    await ctx.db.patch(a.call_id, { status: a.status, ms: a.ms, bytes: a.bytes, error: a.error === undefined ? undefined : clipText(a.error, MAX_ERROR_CHARS) });
  },
});

/**
 * The server's own listing no longer matches what a person approved (the tool
 * changed, or is no longer offered), seen just before a call: close the call as
 * `denied` and turn the tool off with `changed_at`, as a refresh would, so it
 * stays off until a person reads the change. Only while the tool is still on under
 * the approval the call was held to: a person who approved a newer definition
 * meanwhile is not undone. Returns the sentence the agent is told.
 */
export const changed = internalMutation({
  args: { call_id: v.id("mcp_calls"), tool_id: v.id("mcp_server_tools"), approved_hash: v.string(), kind: v.union(v.literal("changed"), v.literal("gone")), ms: v.number() },
  handler: async (ctx, a): Promise<string> => {
    const row = await ctx.db.get(a.tool_id);
    const name = row?.name ?? "The tool";
    const said =
      a.kind === "changed"
        ? `${name} changed on the server since a person turned it on, so it is off until a person reads the change and turns it on again in the app`
        : `${name} changed on the server: it is no longer offered, so it is off until a person reads the change and turns it on again in the app`;
    if (row && row.enabled && row.approved_hash === a.approved_hash) {
      await ctx.db.patch(row._id, { enabled: false, enabled_by: undefined, enabled_at: undefined, approved_hash: undefined, changed_at: Date.now() });
      await recount(ctx, row.server_id);
    }
    const call = await ctx.db.get(a.call_id);
    if (call && call.status === "started") await ctx.db.patch(call._id, { status: "denied", ms: a.ms, bytes: 0, error: clipText(said, MAX_ERROR_CHARS) });
    return said;
  },
});

/**
 * `cast mcp call`: run one tool of a shared server for the caller's session
 * and return what it answered, scrubbed and cut. A refusal is `{ error }`, a
 * sentence that says what to do about it.
 */
export const call = action({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.optional(v.string()),
    name: v.string(),
    tool: v.string(),
    args_json: v.optional(v.string()),
    ...pickArgs,
  },
  handler: async (ctx, a): Promise<McpCallResult | { error: string }> => {
    const userId: Id<"users"> | null = await ctx.runQuery(internalApi.secrets.callerOf, { api_token: a.api_token });
    if (!userId) return { error: UNAUTHORIZED };
    const tooLong = inputProblem({ name: a.name, tool: a.tool, conversation_ref: a.conversation_id });
    if (tooLong) return { error: tooLong };
    const raw = a.args_json?.trim() ?? "";
    const opened: { error: string } | { call_id: Id<"mcp_calls">; tool_id: Id<"mcp_server_tools">; approved_hash: string; target: any } = await ctx.runMutation(internalApi.mcpGateway.begin, {
      user_id: userId,
      via: a.api_token ? "token" : "person",
      conversation_ref: a.conversation_id,
      name: a.name,
      tool: a.tool,
      arg_bytes: utf8(raw),
      team_id: a.team_id,
      personal: a.personal,
    });
    if ("error" in opened) return opened;
    const started = Date.now();
    const close = async (status: "ok" | "error" | "denied", extra: { bytes?: number; error?: string } = {}) => {
      await ctx.runMutation(internalApi.mcpGateway.finish, { call_id: opened.call_id, status, ms: Date.now() - started, bytes: extra.bytes ?? 0, ...(extra.error ? { error: extra.error } : {}) });
    };
    // Refused before the server was asked: it does not count against the workspace's minute.
    const refuse = async (error: string) => {
      await close("denied", { error });
      return { error };
    };
    let args: Record<string, unknown> = {};
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return await refuse("The arguments must be a JSON object");
        args = parsed as Record<string, unknown>;
      } catch {
        return await refuse("The arguments are not JSON");
      }
    }
    const endpoint = await keyFor(ctx, opened.target);
    if ("error" in endpoint) return await refuse(endpoint.error);
    try {
      const out = await callTool(endpoint.endpoint, a.tool, args, { approvedHash: opened.approved_hash });
      await close(out.isError ? "error" : "ok", { bytes: out.bytes, ...(out.isError ? { error: "The tool reported an error" } : {}) });
      return { text: out.text, is_error: out.isError, truncated: out.truncated, bytes: out.bytes, ms: Date.now() - started };
    } catch (error) {
      if (error instanceof McpToolChanged) {
        const error_: string = await ctx.runMutation(internalApi.mcpGateway.changed, { call_id: opened.call_id, tool_id: opened.tool_id, approved_hash: opened.approved_hash, kind: error.kind, ms: Date.now() - started });
        return { error: error_ };
      }
      // A client-written sentence is safe to keep. The server's own words go back to the agent (scrubbed) and stay out of the log: it may quote the arguments.
      const known = error instanceof McpError;
      await close("error", { error: known && !error.fromServer ? error.message : known ? "The server answered with an error" : "The call failed" });
      return { error: known ? error.message : "The call failed" };
    }
  },
});

/**
 * What an agent reads before it calls: the stored definition a person approved,
 * for an enabled tool, never what the server says now. With a tool, the whole
 * definition. Without one, each enabled tool's name and first line.
 */
export const definitions = query({
  args: { api_token: v.optional(v.string()), conversation_id: v.optional(v.string()), name: v.string(), tool: v.optional(v.string()), ...pickArgs },
  handler: async (ctx, a): Promise<{ server: string; tools: Array<{ name: string; summary?: string }> } | { server: string; tool: McpToolDefinition } | { error: string }> => {
    const userId = await getAuthenticatedUserId(ctx, a.api_token);
    if (!userId) return { error: UNAUTHORIZED };
    const tooLong = inputProblem({ name: a.name, tool: a.tool, conversation_ref: a.conversation_id });
    if (tooLong) return { error: tooLong };
    const found = await serverFor(ctx, userId, a.name, a, a.conversation_id);
    if ("error" in found) return found;
    const { server } = found;
    if (a.tool) {
      const row = await toolRow(ctx, server, a.tool);
      const refusal = await toolRefusal(ctx, row, server.name, a.tool);
      if (refusal || !row) return { error: refusal ?? `${a.tool} is off` };
      const detail = await ctx.db.query("mcp_tool_details").withIndex("by_tool", (q: any) => q.eq("tool_id", row._id)).first();
      return { server: server.name, tool: { name: row.name, description: detail?.description, input_schema_json: detail?.input_schema_json ?? "{}", read_only_hint: row.read_only_hint } };
    }
    const rows: Doc<"mcp_server_tools">[] = await ctx.db.query("mcp_server_tools").withIndex("by_server", (q: any) => q.eq("server_id", server._id)).collect();
    // The same test a call applies, so the list never offers what a call would refuse.
    const callable = [];
    for (const r of rows) if (r.enabled && (await toolRefusal(ctx, r, server.name, r.name)) === null) callable.push({ name: r.name, summary: r.summary });
    return { server: server.name, tools: callable.sort((x, y) => x.name.localeCompare(y.name)) };
  },
});

/**
 * The workspace and name a log is read under, for a server named in the CLI: the
 * live server when there is one, and else the one workspace of the caller's that
 * holds rows under that name (a server that was removed). A name with rows in two
 * of the caller's workspaces is refused with how to say which. Access is still the
 * workspace's: only a key the caller holds is looked in, and the admin check follows.
 */
async function logPlace(ctx: Ctx, userId: Id<"users">, asked: string, pick: Place): Promise<{ workspace: string; name: string } | { error: string }> {
  const name = asked.trim();
  const live = await findServer(ctx, userId, name, pick, false);
  if (!("error" in live)) return { workspace: live.workspace, name: live.name };
  if (!live.error.startsWith("No shared MCP server")) return live;
  const held = await heldKeysFor(ctx, userId);
  const keys = pick.team_id ? [workspaceKey({ type: "team", teamId: pick.team_id })] : pick.personal ? [workspaceKey({ type: "personal", userId })] : [...held];
  const had: string[] = [];
  for (const key of keys) {
    if (!held.has(key)) continue;
    const row = await ctx.db.query("mcp_calls").withIndex("by_workspace_server_created", (q: any) => q.eq("workspace", key).eq("server_name", name)).first();
    if (row) had.push(key);
  }
  if (had.length === 0) return live;
  if (had.length > 1) return { error: `${name} has a log in more than one of your workspaces: add --team <team> or --personal to say which` };
  return { workspace: had[0], name };
}

/**
 * The log of a server's calls, newest first, for its workspace's admins: in the
 * app by the server's id, in the CLI by its name. A member who is not an admin
 * is told so, and the rows carry no argument and no answer to begin with.
 */
export const calls = query({
  args: { api_token: v.optional(v.string()), server_id: v.optional(v.id("mcp_servers")), name: v.optional(v.string()), limit: v.optional(v.number()), ...pickArgs },
  handler: async (ctx, a): Promise<{ server: string; calls: McpCallRow[] } | { error: string }> => {
    const userId = await getAuthenticatedUserId(ctx, a.api_token);
    if (!userId) return { error: UNAUTHORIZED };
    if (!a.server_id && !a.name) return { error: "Name the server: cast mcp calls <name>" };
    const tooLong = inputProblem({ name: a.name });
    if (tooLong) return { error: tooLong };
    // The log is read by workspace and server name, not by the server row: a removed server, or one added again under its name, keeps its rows readable.
    const place = a.server_id ? await serverById(ctx, userId, a.server_id, false) : await logPlace(ctx, userId, a.name as string, a);
    if ("error" in place) return place;
    const { workspace, name } = place as { workspace: string; name: string };
    if (!(await administers(ctx, userId, workspace))) return { error: "Only a team admin reads the call log" };
    const asked = Number.isFinite(a.limit) ? Math.floor(a.limit as number) : MCP_CALLS_PAGE;
    const limit = Math.min(Math.max(asked, 1), MCP_CALLS_PAGE);
    const rows: Doc<"mcp_calls">[] = await ctx.db.query("mcp_calls").withIndex("by_workspace_server_created", (q: any) => q.eq("workspace", workspace).eq("server_name", name)).order("desc").take(limit);
    const people = new Map<string, string>();
    const sessions = new Map<string, string | undefined>();
    const out: McpCallRow[] = [];
    for (const r of rows) {
      const who = String(r.user_id);
      if (!people.has(who)) people.set(who, await namerFor(ctx, userId).name(await ctx.db.get(r.user_id)));
      if (r.conversation_id && !sessions.has(String(r.conversation_id))) sessions.set(String(r.conversation_id), (await ctx.db.get(r.conversation_id))?.short_id ?? undefined);
      out.push({
        _id: String(r._id),
        tool: r.tool,
        person: people.get(who) as string,
        via: r.via,
        session: r.conversation_id ? sessions.get(String(r.conversation_id)) : undefined,
        ...(r.conversation_id ? {} : { no_session: true }),
        status: r.status,
        error: r.error,
        ms: r.ms,
        bytes: r.bytes,
        arg_bytes: r.arg_bytes,
        repeats: r.repeats,
        at: r.created_at,
      });
    }
    return { server: name, calls: out };
  },
});

const PRUNE_BATCH = 500;

/** Retention (MCP_CALL_RETENTION_DAYS): the oldest rows past it, a batch at a time, until none are left. */
export async function pruneOldCalls(ctx: MutationCtx, kept = RECORDS_KEPT): Promise<number> {
  if (kept) return 0;
  const old: Doc<"mcp_calls">[] = await ctx.db
    .query("mcp_calls")
    .withIndex("by_created", (q: any) => q.lt("created_at", Date.now() - MCP_CALL_RETENTION_DAYS * 24 * 60 * 60 * 1000))
    .take(PRUNE_BATCH);
  for (const row of old) await ctx.db.delete(row._id);
  if (old.length === PRUNE_BATCH) await ctx.scheduler.runAfter(1000, internalApi.mcpGateway.prune, {});
  return old.length;
}

export const prune = internalMutation({
  args: {},
  handler: (ctx): Promise<number> => pruneOldCalls(ctx),
});
