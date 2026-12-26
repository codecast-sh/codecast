// session_starts: one small row per conversation (who, which agent, when it
// started, which team can see it), so counting sessions over a window reads
// these instead of conversation rows that carry an embedding, a diff and a
// heartbeat each. Kept in step by makeSessionStartsDb, which every wrapped
// mutation's db passes through (functions.ts): any insert, replace, delete,
// or patch of a field the row derives from re-derives it. The row's team is
// the visibility rule's answer (teamVisibleConvTeam), so a session made
// private leaves its team's count at once.

import type { Doc, Id } from "../_generated/dataModel";
import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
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
export function makeSessionStartsDb(db: any, rawDb: any, scheduler?: any): any {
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
      // A session that turns the flag on takes every session started below it along, whichever link gave it (handDownNoMemory).
      const turnsOn = fields?.no_memory === true && !walking.has(String(id)) && isConversation(id) && (await db.get(id))?.no_memory !== true;
      const res = await db.patch(id, fields);
      if (fields && DERIVED_FROM.some((f) => f in fields) && isConversation(id)) await syncSessionStart(rawDb, id);
      if (turnsOn) await handDownNoMemory(db, scheduler, handDownItems(id));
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

// A session that gets the flag after it has children (a parent linked later, a
// spawner or a plan handoff learned late) hands it down to everything started
// below it: its children, the sessions it spawned or was forked into, and the
// primaries of the runs it started. The wrapper above calls this on any patch
// that turns the flag on, so no link has to remember to. The walk is a stack of
// pages, a few pages per mutation, and the rest goes to a scheduled follow-up
// (spawn.ts handDownNoMemoryPage). It only turns the flag on and skips a row
// that has it (that row's own descendants were handed it when it got it), so a
// second run changes nothing.

const HAND_DOWN_SOURCES = ["parent", "spawned", "fork", "run"] as const;
const HAND_DOWN_PAGE = 25;
const HAND_DOWN_PAGES = 12;

export type HandDownItem = { id: Id<"conversations">; src: (typeof HAND_DOWN_SOURCES)[number]; after: number | null };
export const handDownItemsValidator = v.array(v.object({
  id: v.id("conversations"),
  src: v.union(v.literal("parent"), v.literal("spawned"), v.literal("fork"), v.literal("run")),
  after: v.union(v.number(), v.null()),
}));
const HAND_DOWN_NEXT = makeFunctionReference<"mutation", { stack: HandDownItem[] }>("spawn:handDownNoMemoryPage");
/** The rows a walk is patching now. The follow-up writes through the wrapper above, which must not start a walk of its own for them. By row, so a link written beside a walk still gets its own. */
const walking = new Set<string>();

const handDownItems = (id: Id<"conversations">): HandDownItem[] => HAND_DOWN_SOURCES.map((src) => ({ id, src, after: null }));

const BIRTH_INDEX = {
  parent: ["by_parent_conversation_id", "parent_conversation_id"],
  spawned: ["by_spawned_by", "spawned_by_conversation_id"],
  fork: ["by_forked_from", "forked_from"],
} as const;

async function childrenPage(db: any, item: HandDownItem): Promise<{ ids: Id<"conversations">[]; after: number | null }> {
  // A page is read from where the last one ended, by creation time: a function may run only one paginated query.
  const from = (q: any, field: string) => (item.after === null ? q.eq(field, item.id) : q.eq(field, item.id).gt("_creationTime", item.after));
  if (item.src === "run") {
    const runs: Doc<"workflow_runs">[] = await db.query("workflow_runs").withIndex("by_spawner", (q: any) => from(q, "spawner_conversation_id")).take(HAND_DOWN_PAGE);
    return { ids: runs.flatMap((run) => (run.primary_conversation_id ? [run.primary_conversation_id] : [])), after: runs.length === HAND_DOWN_PAGE ? runs[runs.length - 1]._creationTime : null };
  }
  const [index, field] = BIRTH_INDEX[item.src];
  const rows: Doc<"conversations">[] = await db.query("conversations").withIndex(index, (q: any) => from(q, field)).take(HAND_DOWN_PAGE);
  // A session a person dragged under this one (adopted_at) was not started here: it keeps its history, and so does all that sits below it.
  const started = item.src === "parent" ? rows.filter((c) => c.adopted_at == null) : rows;
  return { ids: started.map((c) => c._id), after: rows.length === HAND_DOWN_PAGE ? rows[rows.length - 1]._creationTime : null };
}

/** Walks `stack` (a walk's pages still to read), a few pages at a time; what is left goes to the scheduled follow-up. Without a scheduler it runs to the end. */
export async function handDownNoMemory(db: any, scheduler: any, stack: HandDownItem[]): Promise<void> {
  for (let pages = 0; stack.length; pages++) {
    if (scheduler && pages >= HAND_DOWN_PAGES) {
      await scheduler.runAfter(0, HAND_DOWN_NEXT, { stack });
      return;
    }
    const item = stack.pop()!;
    const page = await childrenPage(db, item);
    if (page.after !== null) stack.push({ ...item, after: page.after });
    for (const id of page.ids) {
      const row = await db.get(id);
      if (!row || row.no_memory === true) continue;
      walking.add(String(id));
      try { await db.patch(id, { no_memory: true }); } finally { walking.delete(String(id)); }
      stack.push(...handDownItems(id));
    }
  }
}
