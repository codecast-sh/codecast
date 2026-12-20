// Reading the authority audit (lib/authorityEvents.ts is the writer). A person
// reads the events they caused, the events filed in a workspace they hold
// (their own, and every team they belong to: a team's membership, role and
// proposal events carry `team:<id>`), and, when asking about one session, the
// events on a conversation they can access. Each row comes back with the
// names of the people, sessions, roles, teams and token it mentions.
import { v } from "convex/values";
import { query } from "./functions";
import { getUserOrToken } from "./lib/auth";
import { canAccessConversation, heldKeysFor } from "./lib/access";
import { AUTHORITY_EVENT_KINDS } from "./lib/authorityEvents";
import { callerFirst, findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { personName } from "./lib/sessionTell";

const kindValidator = v.union(...AUTHORITY_EVENT_KINDS.map((k) => v.literal(k)));

/** Rows one index walk reads while looking for a kind. */
export const KIND_SCAN_MAX = 4000;

export const list = query({
  args: {
    api_token: v.optional(v.string()),
    kind: v.optional(kindValidator),
    /** A conversation id, session id or short id; the events on that session. */
    session: v.optional(v.string()),
    since: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getUserOrToken(ctx, args.api_token);
    if (!userId) throw new Error("Unauthorized");
    const limit = Math.min(Math.max(args.limit ?? 100, 1), 500);
    const since = args.since ?? 0;
    const range = (q: any) => q.gte("created_at", since);
    // A kind is matched while the index is walked, newest first, so the
    // newest `limit` rows OF that kind come back; cutting to `limit` first and
    // matching after returned nothing whenever newer rows of other kinds
    // filled the cut. The walk is bounded so a rare kind cannot read a whole
    // audit log.
    const take = async (idx: string, key: string, value: any): Promise<any[]> => {
      const walk = ctx.db.query("authority_events").withIndex(idx as any, (q: any) => range(q.eq(key, value))).order("desc");
      if (!args.kind) return await walk.take(limit);
      const out: any[] = [];
      let read = 0;
      for await (const row of walk) {
        if (row.kind === args.kind) out.push(row);
        if (out.length >= limit || ++read >= KIND_SCAN_MAX) break;
      }
      return out;
    };

    let rows: any[];
    if (args.session) {
      // Any ref a person holds: a short id (`cast audit --session jx7c6zk`),
      // a session id, a conversation id. A short id two conversations share
      // resolves to the one the reader can open.
      const conv = await findConversationByAnyRefWhere(ctx, args.session, (c) => canAccessConversation(ctx, userId, c), callerFirst(userId));
      if (!conv) throw new Error("Session not found");
      rows = await take("by_conversation_created", "conversation_id", conv._id);
    } else {
      const held = await heldKeysFor(ctx, userId);
      const sets = await Promise.all([
        take("by_actor_created", "actor_user_id", userId),
        ...[...held].map((key) => take("by_workspace_created", "workspace", key)),
      ]);
      const seen = new Set<string>();
      rows = sets.flat().filter((r) => !seen.has(String(r._id)) && seen.add(String(r._id)));
    }
    const out = rows
      .filter((r) => !args.kind || r.kind === args.kind)
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, limit);
    const labels = await labelsFor(ctx, out);
    return out.map((r) => ({ ...r, labels: Object.fromEntries(idsOf(r).filter((id) => labels.has(id)).map((id) => [id, labels.get(id)!])) }));
  },
});

// The ids a row names: who acted and through what, what it was about, and
// the owners an owners change moved between.
function idsOf(r: any): string[] {
  const ids = [r.actor_user_id, r.actor_conversation_id, r.actor_token_id, r.conversation_id, r.target_user_id, r.role_id, r.team_id];
  if (r.kind === "session_owners_changed") {
    for (const s of [r.detail?.before, r.detail?.after]) {
      if (!s || typeof s !== "object") continue;
      ids.push(...(Array.isArray(s.people) ? s.people : []), s.implicit, s.team, s.role, s.parent);
    }
  }
  if (r.kind === "session_wait_passed_up") ids.push(r.detail?.before?.answered_by?.id);
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0).map(String))];
}

// A name for each id, read once: a person's display name, a session's short
// id (never its title, which the reader may not be able to open), a role's
// @handle, a team's name, a token's own name (the machine it was minted on).
async function labelsFor(ctx: any, rows: any[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of new Set(rows.flatMap(idsOf))) {
    const table = (["users", "conversations", "org_roles", "teams", "api_tokens"] as const).find((t) => ctx.db.normalizeId(t, id));
    if (!table) continue;
    const doc: any = await ctx.db.get(id);
    if (!doc) continue;
    const label = table === "users" ? personName(doc)
      : table === "conversations" ? doc.short_id ?? String(doc._id).slice(0, 7)
      : table === "org_roles" ? `@${doc.handle}`
      : doc.name;
    if (label) out.set(id, String(label));
  }
  return out;
}
