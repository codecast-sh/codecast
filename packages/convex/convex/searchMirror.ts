import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { clipText } from "./lib/wellFormed";

// Recent-window mirror for message content search (ct-37627).
//
// Why this exists: search_content_v2 spans every message ever written (~3.6M
// rows and growing). A Convex search query scores the ENTIRE posting list for
// a term before take() applies, so any common token ("test", "green") blows
// the query budget no matter how few results we ask for. The titles tier never
// fails for one reason only: its corpus is small. This mirror gives message
// content the same property — a physically small table holding just the last
// MIRROR_WINDOW_MS of message text, with its own search index. Bounded corpus
// = bounded scan, by construction rather than by query-planner luck.
//
// One walker does everything: the cursor starts WINDOW ms in the past and
// walks messages forward by _creationTime forever. Until it reaches "now" it
// is the backfill; afterwards it is the tail sync. Each step also deletes
// mirror rows that have aged out of the window. A second, fresh walk copies
// new messages within seconds; the main walk trails by SWEEP_LAG_MS and
// re-copies what a fresh message grew by since. Any other rewrite of a stored
// message reaches its row in the same transaction (updateMirroredMessage).
//
// Cutover is data-driven: fetchMessageSearchPool (conversations.ts) serves
// from the mirror only while the cursor is fresher than LIVE_SLACK; if this
// cron falls behind or dies, search falls back to the deep index (old
// behavior, still breaker-protected client-side) instead of going dark.

// Tuning note: lowering this takes effect within minutes (GC prunes, index
// shrinks); RAISING it needs a one-shot backfill (reset the cursor back).
// 30d balances "covers what people actually content-search" against posting-
// list size at current fleet write rates (~tens of thousands of msgs/day).
export const MIRROR_WINDOW_MS = 30 * 86_400_000;
const SWEEP_LAG_MS = 10 * 60_000;
// A message younger than this still has its settle walk ahead of it, so text it
// only grew by can wait for that one copy. The minute short of SWEEP_LAG_MS is
// for a rewrite that commits after a settle walk has already read its row.
const SETTLE_AHEAD_MS = SWEEP_LAG_MS - 60_000;
// The fresh walk trails "now" by a few seconds so a transaction that took its
// _creationTime just before the walk but committed just after is not skipped
// (the settle walk would still catch it, ten minutes later).
const FRESH_LAG_MS = 5_000;
// The fresh walk spans at most SWEEP_LAG_MS of messages; this caps its share
// of a tick's read budget so the settle walk keeps room to backfill.
const MAX_FRESH_ROWS = 300;
export const MIRROR_LIVE_SLACK_MS = 30 * 60_000;
// Search relevance only needs the text, and giant tool dumps drown BM25
// anyway — cap what we mirror per message.
const MAX_CONTENT_CHARS = 32_000;
// Stay well under the per-mutation write budget even if every row is at cap.
// The plan crosses from a query to a mutation as a function argument, so this
// also keeps it well under the argument size limit (3 bytes a char at worst).
const MAX_BATCH_CONTENT_CHARS = 2_000_000;
// Each mirrored row costs ~2 system ops (dedup .first() + insert/patch) plus
// at most one conversation get (cached per batch — messages cluster by
// conversation) on top of the scan reads, against a ~4096 ops/transaction
// ceiling. Unbounded, a dense-content backlog aborts the mutation atomically —
// the cursor never advances and the cron hot-loops the same batch every 15s
// (found during the 2026-07-13 outage postmortem). Worst case with these
// caps: the plan query reads 1200 + 300 messages + ≤600 conversations; the
// apply mutation does 600×3 upsert ops (dedup, the message as it stands now,
// write) + ~400 GC ≈ 2200, still margin.
const MAX_UPSERTS_PER_RUN = 600;
const MAX_BATCH_ROWS = 1200;
const GC_BATCH = 200;

type MirrorDb = Pick<import("./_generated/server").MutationCtx["db"], "query" | "insert" | "patch" | "delete" | "get">;
type MirrorReadDb = Pick<MirrorDb, "query" | "get">;
type MirrorBudget = { copied: number; content: number; broke: boolean };
type MirrorDoc = {
  message_id: Id<"messages">;
  conversation_id: Id<"conversations">;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  timestamp: number;
  tool_calls_count?: number;
  tool_results_count?: number;
  source_created_at: number;
  user_id?: Id<"users">;
  team_id?: Id<"teams">;
};

// What one tick will write, read from a snapshot. `base_cursor` is the
// settle cursor the plan started from (null when the state row did not exist
// yet), so applying it after another tick moved the cursor is refused.
export type MirrorPlan = {
  now: number;
  base_cursor: number | null;
  docs: MirrorDoc[];
  cursor: number;
  fresh_cursor: number;
  scanned: number;
  fresh_scanned: number;
  caught_up: boolean;
};

// The mirror's rules in one place: what a message's row holds, or null when the
// message has no text to search and so has no row. The owner stamps come from
// the conversation and are added by the walk.
type MirrorSource = Pick<
  Doc<"messages">,
  "_id" | "_creationTime" | "conversation_id" | "role" | "content" | "timestamp" | "tool_calls" | "tool_results"
>;
function mirrorFieldsOf(msg: MirrorSource): Omit<MirrorDoc, "user_id" | "team_id"> | null {
  if (!msg.content?.trim()) return null;
  return {
    message_id: msg._id,
    conversation_id: msg.conversation_id,
    role: msg.role,
    content: clipText(msg.content, MAX_CONTENT_CHARS),
    timestamp: msg.timestamp,
    tool_calls_count: msg.tool_calls?.length,
    tool_results_count: msg.tool_results?.length,
    source_created_at: msg._creationTime,
  };
}

const mirrorRowOf = (db: Pick<MirrorDb, "query">, messageId: Id<"messages">) =>
  db
    .query("message_search_recent")
    .withIndex("by_message_id", (q) => q.eq("message_id", messageId))
    .first();

const sameMirrorRow = (existing: Record<string, unknown>, doc: Record<string, unknown>) =>
  Object.keys(doc).every((k) => existing[k] === doc[k]);

// Read messages created in (from, ceiling), oldest first, into mirror docs.
// Returns where the walk stopped: the ceiling once drained, or just before the
// first row a spent budget skipped (the next run re-reads it).
async function walkMessages(
  db: MirrorReadDb,
  from: number,
  ceiling: number,
  limit: number,
  budget: MirrorBudget,
  convScope: Map<string, { user_id?: Id<"users">; team_id?: Id<"teams"> }>,
  out: MirrorDoc[],
): Promise<{ cursor: number; scanned: number }> {
  const rows = await db
    .query("messages")
    .withIndex("by_creation_time", (q) => q.gt("_creationTime", from).lt("_creationTime", ceiling))
    .order("asc")
    .take(limit);
  let cursor = from;
  for (const msg of rows) {
    cursor = msg._creationTime;
    const fields = mirrorFieldsOf(msg);
    if (!fields) continue;
    if (budget.content - fields.content.length < 0 || budget.copied >= MAX_UPSERTS_PER_RUN) {
      budget.broke = true;
      return { cursor: msg._creationTime - 0.0001, scanned: rows.length };
    }
    budget.content -= fields.content.length;
    budget.copied++;
    const convKey = msg.conversation_id.toString();
    let scope = convScope.get(convKey);
    if (!scope) {
      const conv = await db.get(msg.conversation_id);
      scope = { user_id: conv?.user_id, team_id: conv?.team_id };
      convScope.set(convKey, scope);
    }
    out.push({ ...fields, user_id: scope.user_id, team_id: scope.team_id });
  }
  // Drained below the limit = nothing else exists before the ceiling, so the
  // ceiling IS the watermark. Without this, a quiet fleet leaves the cursor
  // pinned to the last message and "lag" grows while fully caught up.
  // (-1ms so a row landing exactly at the ceiling gets re-scanned, not skipped.)
  if (rows.length < limit) cursor = Math.max(cursor, ceiling - 1);
  return { cursor, scanned: rows.length };
}

// Two walks per tick. The fresh walk copies messages seconds after they land,
// so the session you were just in is searchable right away. The settle walk
// trails by SWEEP_LAG_MS and re-copies the same rows once post-insert patches
// (streamed text, dedup) have landed; it owns the backfill and the liveness
// cursor.
//
// Planning is read-only and runs as a query. The walks read the conversation
// of every message they copy, and those are exactly the conversations
// addMessages is patching: inside a mutation each such read put the tick in
// an OCC loop (up to 21 retries a firing on 2026-12-10, a minute per firing,
// so the cron skipped ~200 runs an hour). A query reads a snapshot and never
// conflicts; the mutation that applies the plan touches only mirror tables.
export async function planMirrorAdvance(
  ctx: { db: MirrorReadDb },
  args: { batch?: number; now: number },
): Promise<MirrorPlan> {
  const now = args.now;
  const state = await ctx.db.query("search_mirror_state").first();
  const baseCursor = state?.cursor ?? now - MIRROR_WINDOW_MS;

  // Read budget bounds the batch: message docs are read whole (tool_results
  // and all), so thousands of maximal docs approach the transaction read
  // ceiling well before the write-side content budget trips.
  const limit = Math.min(Math.max(args.batch ?? 400, 1), MAX_BATCH_ROWS);
  const ceiling = now - SWEEP_LAG_MS;
  const budget: MirrorBudget = { copied: 0, content: MAX_BATCH_CONTENT_CHARS, broke: false };
  // Conversation owner/team stamps, cached per tick — a batch's messages
  // cluster into few conversations, so this is ~1 get per conversation,
  // not per row.
  const convScope = new Map<string, { user_id?: Id<"users">; team_id?: Id<"teams"> }>();
  const docs: MirrorDoc[] = [];

  // The settle walk covers everything below its ceiling, so the fresh walk
  // never starts below it, even after an outage.
  const freshFrom = Math.max(state?.fresh_cursor ?? 0, ceiling - 1);
  const fresh = await walkMessages(ctx.db, freshFrom, now - FRESH_LAG_MS, MAX_FRESH_ROWS, budget, convScope, docs);
  const settle = budget.broke
    ? { cursor: baseCursor, scanned: 0 }
    : await walkMessages(ctx.db, baseCursor, ceiling, limit, budget, convScope, docs);

  return {
    now,
    base_cursor: state?.cursor ?? null,
    docs,
    cursor: settle.cursor,
    fresh_cursor: fresh.cursor,
    scanned: settle.scanned,
    fresh_scanned: fresh.scanned,
    // A budget break leaves unprocessed rows behind the cursor — never
    // report that as caught up, or supervisors stop driving the catch-up.
    caught_up: settle.scanned < limit && !budget.broke,
  };
}

// Upserts by message_id and skips rows whose mirrored fields are unchanged, so
// a second walk over the same span writes only what changed since the first.
export async function applyMirrorPlan(ctx: { db: MirrorDb }, plan: MirrorPlan) {
  const now = plan.now;
  const state = await ctx.db.query("search_mirror_state").first();
  if ((state?.cursor ?? null) !== plan.base_cursor) {
    return { skipped: "cursor moved since the plan was read" as const };
  }

  let written = 0;
  for (const doc of plan.docs) {
    const existing = await mirrorRowOf(ctx.db, doc.message_id);
    if (existing && sameMirrorRow(existing, doc)) continue;
    // The plan was read in an earlier transaction, so its message may have been
    // deleted or rewritten since. Writing the planned text would bring back
    // words the session no longer has until the window GC, since no walk visits
    // the message again. What gets written is the message as it stands now;
    // a row the plan agrees with needs no such read.
    const msg = await ctx.db.get(doc.message_id);
    const fields = msg && mirrorFieldsOf(msg);
    if (!fields) continue;
    const current: MirrorDoc = { ...fields, user_id: doc.user_id, team_id: doc.team_id };
    if (!existing) await ctx.db.insert("message_search_recent", current);
    else if (!sameMirrorRow(existing, current)) await ctx.db.patch(existing._id, current);
    else continue;
    written++;
  }

  // Age out rows that left the window. During backfill the mirror is young
  // and this finds nothing.
  const expired = await ctx.db
    .query("message_search_recent")
    .withIndex("by_source_created_at", (q) =>
      q.lt("source_created_at", now - MIRROR_WINDOW_MS),
    )
    .take(GC_BATCH);
  for (const row of expired) {
    await ctx.db.delete(row._id);
  }

  if (state) {
    await ctx.db.patch(state._id, { cursor: plan.cursor, fresh_cursor: plan.fresh_cursor, updated_at: now });
  } else {
    await ctx.db.insert("search_mirror_state", { cursor: plan.cursor, fresh_cursor: plan.fresh_cursor, updated_at: now });
  }

  // Liveness flag lives in its OWN row and is written only on transitions —
  // searches subscribe to it, and a per-tick patch here would re-run every
  // open search each cron cycle. Hysteresis: go live only when clearly
  // caught up (half the slack); go dead only when clearly beyond it.
  const lagMs = Math.max(0, now - plan.cursor);
  const liveRow = await ctx.db.query("search_mirror_live").first();
  const isLive = liveRow?.live ?? false;
  const shouldLive = isLive
    ? lagMs < MIRROR_LIVE_SLACK_MS
    : lagMs < MIRROR_LIVE_SLACK_MS / 2;
  if (!liveRow) {
    await ctx.db.insert("search_mirror_live", { live: shouldLive });
  } else if (liveRow.live !== shouldLive) {
    await ctx.db.patch(liveRow._id, { live: shouldLive });
  }

  return {
    scanned: plan.scanned,
    fresh_scanned: plan.fresh_scanned,
    copied: plan.docs.length,
    written,
    expired: expired.length,
    cursor: plan.cursor,
    fresh_cursor: plan.fresh_cursor,
    lag_ms: lagMs,
    live: shouldLive,
    caught_up: plan.caught_up,
  };
}

// Plan and apply against one ctx: what the action does across a query and a
// mutation, in one call, so bun tests drive the real walker with a fake ctx.
export async function performMirrorAdvance(
  ctx: { db: MirrorDb },
  args: { batch?: number; now?: number },
) {
  const plan = await planMirrorAdvance(ctx, { batch: args.batch, now: args.now ?? Date.now() });
  return applyMirrorPlan(ctx, plan);
}

// A deleted message leaves the mirror with it, or search keeps matching text
// that no longer exists (an API error banner removed after its retry).
export async function dropMirroredMessage(
  ctx: { db: Pick<MirrorDb, "query" | "delete"> },
  messageId: Id<"messages">,
) {
  const row = await mirrorRowOf(ctx.db, messageId);
  if (row) await ctx.db.delete(row._id);
}

// A message rewritten in place takes its row in the mirror with it. Every patch
// of a stored message's text, role or tool calls and results calls this, with
// the row as it was before the patch. It never creates a row: that is the
// walk's job.
//
// messages is the hottest write path, so the common cases cost nothing here:
// - nothing the mirror holds changed: no read, no write.
// - a fresh message that only grew (streamed text, tool calls arriving): no
//   read, no write. Its row holds a true prefix, and the settle walk copies the
//   whole text once.
// Anything else costs one index read, and one write when the row exists.
export async function updateMirroredMessage(
  ctx: { db: Pick<MirrorDb, "query" | "patch" | "delete"> },
  before: MirrorSource,
  patch: Partial<MirrorSource>,
) {
  const was = mirrorFieldsOf(before);
  const is = mirrorFieldsOf({ ...before, ...patch });
  if (is ? was && sameMirrorRow(was, is) : !was) return;
  const onlyGrew = !!is && is.content.startsWith(was?.content ?? "");
  if (onlyGrew && before._creationTime > Date.now() - SETTLE_AHEAD_MS) return;
  const row = await mirrorRowOf(ctx.db, before._id);
  if (row) await alignMirrorRow(ctx.db, row, is);
}

// Brings one row to what its message holds now (null: nothing to search), and
// says what that took. With `write` false it only says.
async function alignMirrorRow(
  db: Pick<MirrorDb, "patch" | "delete">,
  row: Doc<"message_search_recent">,
  fields: ReturnType<typeof mirrorFieldsOf>,
  write = true,
): Promise<"unchanged" | "updated" | "removed"> {
  if (!fields) {
    if (write) await db.delete(row._id);
    return "removed";
  }
  if (sameMirrorRow(row, fields)) return "unchanged";
  if (write) await db.patch(row._id, fields);
  return "updated";
}

// Repairs named rows by hand: each takes its message's text as it stands now,
// or goes when the message is gone or has none left. A message without a row is
// reported and left alone, since only the walk creates rows. A dry run unless
// told otherwise, safe to run again, and the answer names ids, never text:
//   packages/convex/run.sh searchMirror:alignRows '{"message_ids":["..."]}'
//   packages/convex/run.sh searchMirror:alignRows '{"message_ids":["..."],"dry_run":false}'
export const MAX_ALIGN_ROWS = 25;

export async function performAlignRows(
  ctx: { db: Pick<MirrorDb, "query" | "get" | "patch" | "delete"> },
  args: { message_ids: Id<"messages">[]; dry_run?: boolean },
) {
  if (args.message_ids.length > MAX_ALIGN_ROWS) {
    throw new Error(`At most ${MAX_ALIGN_ROWS} messages per call, got ${args.message_ids.length}`);
  }
  const dryRun = args.dry_run !== false;
  const counts = { unchanged: 0, updated: 0, removed: 0, no_row: 0 };
  const rows: { message_id: Id<"messages">; outcome: keyof typeof counts }[] = [];
  for (const messageId of new Set(args.message_ids)) {
    const row = await mirrorRowOf(ctx.db, messageId);
    const msg = row && (await ctx.db.get(messageId));
    const outcome = row ? await alignMirrorRow(ctx.db, row, msg && mirrorFieldsOf(msg), !dryRun) : "no_row";
    counts[outcome]++;
    rows.push({ message_id: messageId, outcome });
  }
  return { dry_run: dryRun, ...counts, rows };
}

export const alignRows = internalMutation({
  args: { message_ids: v.array(v.id("messages")), dry_run: v.optional(v.boolean()) },
  handler: async (ctx, args) => performAlignRows(ctx, args),
});

export const planAdvance = internalQuery({
  args: { batch: v.optional(v.number()), now: v.number() },
  handler: async (ctx, args): Promise<MirrorPlan> => planMirrorAdvance(ctx, args),
});

const mirrorDocValidator = v.object({
  message_id: v.id("messages"),
  conversation_id: v.id("conversations"),
  role: v.union(v.literal("user"), v.literal("assistant"), v.literal("system"), v.literal("tool")),
  content: v.string(),
  timestamp: v.number(),
  tool_calls_count: v.optional(v.number()),
  tool_results_count: v.optional(v.number()),
  source_created_at: v.number(),
  user_id: v.optional(v.id("users")),
  team_id: v.optional(v.id("teams")),
});

export const applyAdvance = internalMutation({
  args: {
    plan: v.object({
      now: v.number(),
      base_cursor: v.union(v.number(), v.null()),
      docs: v.array(mirrorDocValidator),
      cursor: v.number(),
      fresh_cursor: v.number(),
      scanned: v.number(),
      fresh_scanned: v.number(),
      caught_up: v.boolean(),
    }),
  },
  handler: async (ctx, args) => applyMirrorPlan(ctx, args.plan),
});

export const advance = internalAction({
  args: { batch: v.optional(v.number()) },
  handler: async (ctx, args): Promise<Awaited<ReturnType<typeof applyMirrorPlan>>> => {
    const plan: MirrorPlan = await ctx.runQuery(internal.searchMirror.planAdvance, { batch: args.batch, now: Date.now() });
    return ctx.runMutation(internal.searchMirror.applyAdvance, { plan });
  },
});

// One-shot migration: stamp user_id/team_id onto mirror rows written before
// those fields existed. Stateless forward cursor (source_created_at) passed in
// and returned by the caller, so a driving loop never re-visits rows whose
// conversation has been deleted (those stay unstamped). Safe to re-run; the
// tail walker stamps all new rows, so once this completes it is dead code.
export async function performBackfillScopes(
  ctx: {
    db: Pick<import("./_generated/server").MutationCtx["db"], "query" | "patch" | "get">;
  },
  args: { cursor?: number; batch?: number },
) {
  const batch = Math.min(Math.max(args.batch ?? 400, 1), 800);
  const rows = await ctx.db
    .query("message_search_recent")
    .withIndex("by_source_created_at", (q) => q.gt("source_created_at", args.cursor ?? 0))
    .order("asc")
    .take(batch);
  const convScope = new Map<string, { user_id?: any; team_id?: any }>();
  let patched = 0;
  let cursor = args.cursor ?? 0;
  for (const row of rows) {
    cursor = row.source_created_at;
    if (row.user_id !== undefined) continue;
    const convKey = row.conversation_id.toString();
    let scope = convScope.get(convKey);
    if (!scope) {
      const conv = await ctx.db.get(row.conversation_id);
      scope = { user_id: conv?.user_id, team_id: conv?.team_id };
      convScope.set(convKey, scope);
    }
    if (scope.user_id === undefined) continue;
    await ctx.db.patch(row._id, { user_id: scope.user_id, team_id: scope.team_id });
    patched++;
  }
  return { scanned: rows.length, patched, cursor, done: rows.length < batch };
}

export const backfillScopes = internalMutation({
  args: { cursor: v.optional(v.number()), batch: v.optional(v.number()) },
  handler: async (ctx, args) => performBackfillScopes(ctx, args),
});

// Monitoring probe: how far behind is the mirror, and how big is it (sampled)?
export const status = internalQuery({
  args: {},
  handler: async (ctx) => {
    const state = await ctx.db.query("search_mirror_state").first();
    if (!state) return { initialized: false };
    const liveRow = await ctx.db.query("search_mirror_live").first();
    const now = Date.now();
    return {
      initialized: true,
      cursor: state.cursor,
      cursor_iso: new Date(state.cursor).toISOString(),
      behind_ms: Math.max(0, now - SWEEP_LAG_MS - state.cursor),
      fresh_behind_ms: state.fresh_cursor === undefined ? null : Math.max(0, now - FRESH_LAG_MS - state.fresh_cursor),
      live: liveRow?.live ?? false,
      updated_at_iso: new Date(state.updated_at).toISOString(),
    };
  },
});
