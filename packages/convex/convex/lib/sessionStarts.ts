// session_starts: one small row per conversation (who, which agent, when it
// started, which team can see it), so counting sessions over a window reads
// these instead of conversation rows that carry an embedding, a diff and a
// heartbeat each. Kept in step by makeSessionStartsDb, which every wrapped
// mutation's db passes through (functions.ts): any insert, replace, delete,
// or patch of a field the row derives from re-derives it. The row's team is
// the visibility rule's answer (teamVisibleConvTeam), so a session made
// private leaves its team's count at once.

import type { Doc, Id } from "../_generated/dataModel";
import { teamVisibleConvTeam } from "../privacy";

/** The conversation fields a session_starts row derives from. */
const CARD_FIELDS = ["title", "project_path", "character_avatar", "character_name", "drawn_icon", "org_role_id", "standing_role_id"] as const;
const DERIVED_FROM = ["user_id", "team_id", "is_private", "auto_shared", "team_visibility", "agent_type", "started_at", "is_subagent", "parent_conversation_id", ...CARD_FIELDS];

export function sessionStartFields(conv: Doc<"conversations">) {
  const visible = teamVisibleConvTeam(conv);
  return {
    conversation_id: conv._id,
    user_id: conv.user_id,
    ...(visible ? { visible_team_id: visible } : {}),
    agent_type: String(conv.agent_type),
    started_at: conv.started_at,
    subagent: !!(conv.is_subagent || conv.parent_conversation_id),
    card: cardOf(conv),
  };
}

// The card holds only the fields the conversation has set, so a row compares
// equal to its re-derivation field for field.
function cardOf(conv: Doc<"conversations">) {
  const card: Record<string, any> = {};
  for (const f of CARD_FIELDS) if ((conv as any)[f] !== undefined) card[f] = (conv as any)[f];
  return card as Partial<Pick<Doc<"conversations">, (typeof CARD_FIELDS)[number]>>;
}

const sameCard = (a: Record<string, any> | undefined, b: Record<string, any>) =>
  !!a && CARD_FIELDS.every((f) => String(a[f] ?? "") === String(b[f] ?? "") && (a[f] === undefined) === (b[f] === undefined));

const same = (row: any, next: ReturnType<typeof sessionStartFields>) =>
  String(row.user_id) === String(next.user_id) &&
  String(row.visible_team_id ?? "") === String(next.visible_team_id ?? "") &&
  row.agent_type === next.agent_type &&
  row.started_at === next.started_at &&
  row.subagent === next.subagent &&
  sameCard(row.card, next.card);

/** Re-derive one conversation's row from what it is now: write it, rewrite it, or drop it with the conversation. */
export async function syncSessionStart(db: any, conversationId: Id<"conversations">): Promise<void> {
  const conv = await db.get(conversationId);
  const row = await db.query("session_starts").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId)).first();
  if (!conv) {
    if (row) await db.delete(row._id);
    return;
  }
  const next = sessionStartFields(conv);
  if (!row) await db.insert("session_starts", next);
  else if (!same(row, next)) await db.replace(row._id, next);
}

/**
 * The db a mutation sees, with session_starts following conversation writes.
 * Rows are written through the raw db: they are a derived index, not news
 * for the sync log.
 */
export function makeSessionStartsDb(db: any, rawDb: any): any {
  if (typeof rawDb?.normalizeId !== "function") return db;
  const isConversation = (id: any) => !!rawDb.normalizeId("conversations", String(id));
  return {
    ...db,
    get: (...args: any[]) => db.get(...args),
    query: (...args: any[]) => db.query(...args),
    normalizeId: (...args: any[]) => db.normalizeId(...args),
    system: db.system,
    async insert(table: string, doc: any) {
      const id = await db.insert(table, doc);
      if (table === "conversations") await syncSessionStart(rawDb, id);
      return id;
    },
    async patch(id: any, fields: any) {
      const res = await db.patch(id, fields);
      if (fields && DERIVED_FROM.some((f) => f in fields) && isConversation(id)) await syncSessionStart(rawDb, id);
      return res;
    },
    async replace(id: any, doc: any) {
      const res = await db.replace(id, doc);
      if (isConversation(id)) await syncSessionStart(rawDb, id);
      return res;
    },
    async delete(id: any) {
      const res = await db.delete(id);
      if (isConversation(id)) await syncSessionStart(rawDb, id);
      return res;
    },
  };
}

// What a new session takes from the ones it comes from, for sessions started
// without memory (lib/noMemory.ts). Here because every entry loads this file
// already, and their closure budgets (entryClosure.test.ts) are nearly full.

/** What a child session starts with: its parent's flag. A child can never turn it off. */
export function inheritNoMemory(parent: { no_memory?: boolean } | null | undefined): { no_memory?: true } {
  return parent?.no_memory === true ? { no_memory: true } : {};
}

type MemoryRef = Id<"conversations"> | Pick<Doc<"conversations">, "no_memory"> | null | undefined;

/** `{ no_memory: true }` when `requested`, or when any session a new one comes from runs without memory (a parent, the session it forks, the one that spawned it, the one it continues); else nothing, so a row without the flag stays without it. A reference is an id (read here) or a row already read. Every place that creates a conversation calls this once, and the flag is written in the insert, never patched after (but for a parent learned later). */
export async function noMemoryFor(ctx: { db: any }, requested: boolean | undefined, ...from: MemoryRef[]): Promise<{ no_memory?: true }> {
  if (requested === true) return { no_memory: true };
  for (const ref of from) {
    if (!ref) continue;
    const row = typeof ref === "string" ? await ctx.db.get(ref) : ref;
    if (inheritNoMemory(row).no_memory) return { no_memory: true };
  }
  return {};
}
