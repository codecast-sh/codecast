// The audit log of data access for regulated teams: the open touchpoints that
// have no read of their own to ride (a conversation or a call video opened in
// an app, a file saved from a thread), the CLI routes' records, the staff
// record run.sh writes before it runs anything, and the admin's paged read.
// Every write goes through lib/accessLog.ts, which writes nothing for a team
// that is not regulated.
import { v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalMutation, internalQuery, mutation, query } from "./functions";
import type { Id } from "./_generated/dataModel";
import { recordRowAccess, recordStaffRead } from "./lib/accessLog";
import { checkConversationAccess } from "./privacy";
import { beforeOrNamed, personNamer } from "./lib/personNaming";
import { readableConversation } from "./conversations";
import { resolveCallRef } from "./callReads";
import { requireTeamAdmin } from "./lib/access";
import { verifyApiToken } from "./apiTokens";
import { callerRunsWithoutMemory, memoryVerdict, triggerSession, type MemoryVerdict } from "./lib/noMemoryDecide";
import { NO_MEMORY_WRITE_REFUSAL } from "./lib/noMemory";

const appClient = v.union(v.literal("web"), v.literal("desktop"), v.literal("mobile"));

/**
 * A person opened a conversation, or saved a file from one, in an app. Called
 * once per open by clients whose viewer belongs to a regulated team; the
 * server decides again from the conversation's own team.
 */
export const noteConversationAccess = mutation({
  args: {
    conversation_id: v.id("conversations"),
    action: v.union(v.literal("open"), v.literal("download")),
    client: appClient,
    detail: v.optional(v.string()),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv) return false;
    if ((await checkConversationAccess(ctx, userId, conv, args.share_token)) === "denied") return false;
    const actor = userId ? { userId } : { label: "Share link holder" };
    return recordRowAccess(ctx, "conversations", conv, { actor, action: args.action, client: args.client, detail: args.detail });
  },
});

/** A person opened a call's recording in an app (the call page's player). */
export const noteCallRecordingOpen = mutation({
  args: { call: v.string(), client: appClient },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return false;
    const t = await resolveCallRef(ctx, userId, args.call);
    if (!t) return false;
    return recordRowAccess(ctx, "transcripts", t, { actor: { userId }, action: "open", client: args.client, detail: "recording" });
  },
});

/** The CLI read a conversation (`cast read`, `cast diff`: /cli/read) or exported it (/cli/export). */
export const recordCliConversation = internalMutation({
  args: { api_token: v.string(), conversation_id: v.string(), action: v.union(v.literal("open"), v.literal("export")) },
  handler: async (ctx, args) => {
    const access = await readableConversation(ctx, args.api_token, args.conversation_id);
    if ("error" in access) return false;
    return recordRowAccess(ctx, "conversations", access.conv, { actor: { userId: access.user._id }, action: args.action, client: "cli" });
  },
});

/** The CLI fetched a call's recording files (`cast call snap`: /cli/calls/recordings). */
export const recordCliCallRecording = internalMutation({
  args: { api_token: v.string(), call: v.string() },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return false;
    const t = await resolveCallRef(ctx, auth.userId, args.call);
    if (!t) return false;
    return recordRowAccess(ctx, "transcripts", t, { actor: { userId: auth.userId }, action: "download", client: "cli", detail: "recording" });
  },
});

/**
 * A staff read through the admin key: packages/convex/run.sh calls this
 * before it runs the function it was asked for. Internal, so only an admin
 * key reaches it. `actor` is the staff member's git identity and machine.
 */
export const recordStaffRun = internalMutation({
  args: { actor: v.string(), fn: v.string(), args_json: v.optional(v.string()) },
  handler: async (ctx, args) => {
    let parsed: unknown = {};
    try {
      parsed = args.args_json ? JSON.parse(args.args_json) : {};
    } catch {
      parsed = args.args_json;
    }
    // A storage UUID is a public read link. Keep the audit event without
    // putting those links in detail or repeat_key, even for malformed input.
    if (/(^|\/)images(?:\.[jt]s)?:(removeLegacy|removeReferenced)$/.test(args.fn)) {
      const input = parsed as { uuids?: unknown; dryRun?: unknown } | null;
      parsed = { count: Array.isArray(input?.uuids) ? input.uuids.length : null, dryRun: input?.dryRun !== false };
    }
    // So is a session link's address: what stays is which sessions.
    if (/(^|\/)teamLinks(?:\.[jt]s)?:/.test(args.fn)) {
      const input = parsed as { team_id?: unknown; by?: unknown; ids?: unknown; links?: unknown } | null;
      const links = Array.isArray(input?.links) ? input.links.map((l) => (l as { id?: unknown } | null)?.id ?? null) : null;
      parsed = { team_id: input?.team_id ?? null, by: input?.by ?? null, ids: links ?? input?.ids ?? null };
    }
    // A row's stored hash stays out as well: the count is what is kept. Calls
    // of one size then read alike, so each gets a random value of its own, or
    // the repeat window would drop the second one.
    if (/(^|\/)apiTokens(?:\.[jt]s)?:\w+ByHash$/.test(args.fn)) {
      const input = parsed as { count?: unknown; confirm?: unknown } | null;
      parsed = { count: typeof input?.count === "number" ? input.count : null, confirm: input?.confirm === true, run: crypto.randomUUID() };
    }
    return recordStaffRead(ctx, { actor: args.actor, fn: args.fn, args: parsed });
  },
});

/** A team's access log, newest first, paged. Team admins only, and only their own team. */
export const listForTeam = query({
  args: { team_id: v.id("teams"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    await requireTeamAdmin(ctx, userId, args.team_id);
    const page = await ctx.db
      .query("access_log")
      .withIndex("by_team_at", (q) => q.eq("team_id", args.team_id))
      .order("desc")
      .paginate(args.paginationOpts);
    const namer = personNamer(ctx, userId);
    const names = new Map<string, { name: string; address: string | null } | null>();
    const who = async (id: Id<"users">) => {
      const key = String(id);
      if (!names.has(key)) {
        const u = await ctx.db.get(id);
        names.set(key, u ? { name: await beforeOrNamed(namer, u, u.name || u.email || "Unknown"), address: await namer.address(u) } : null);
      }
      return names.get(key);
    };
    const rows = [];
    for (const r of page.page) {
      const person = r.actor_user_id ? await who(r.actor_user_id) : null;
      rows.push({
        _id: r._id,
        at: r.at,
        actor: person?.name ?? r.actor_label ?? "Unknown",
        actor_email: person?.address ?? null,
        action: r.action,
        object_table: r.object_table,
        object_id: r.object_id,
        object_short_id: r.object_short_id ?? null,
        client: r.client,
        detail: r.detail ?? null,
      });
    }
    return { ...page, page: rows };
  },
});

/**
 * What the /cli/ router asks before a route that reads other sessions or writes memory (lib/noMemoryGate.ts; the decisions are lib/noMemoryDecide.ts).
 * `error` is the sentence that refuses the call, else null; `without_memory` says whether the caller runs without memory. A token that proves nobody is not refused here: the route's own handler answers Unauthorized.
 */
export const noMemoryRefusal = internalQuery({
  args: {
    api_token: v.string(),
    caller: v.object({ session_id: v.optional(v.string()), conversation_id: v.optional(v.string()) }),
    /** "read": open `targets` (or list, with `listing`). "write": keep something for later sessions. "caller": only whether the caller runs without memory. */
    kind: v.union(v.literal("read"), v.literal("write"), v.literal("caller")),
    targets: v.array(v.string()),
    listing: v.boolean(),
    batch: v.optional(v.boolean()),
    /** A trigger the call changes: the session it belongs to is one more target. */
    task_id: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<MemoryVerdict> => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: null, without_memory: false };
    const owner = args.task_id ? await triggerSession(ctx, args.task_id) : undefined;
    if (args.kind === "read") return memoryVerdict(ctx, auth.userId, args.caller, { targets: owner ? [...args.targets, owner] : args.targets, listing: args.listing, batch: args.batch });
    const without_memory = await callerRunsWithoutMemory(ctx, auth.userId, args.caller);
    return { error: args.kind === "write" && without_memory ? NO_MEMORY_WRITE_REFUSAL : null, without_memory };
  },
});
