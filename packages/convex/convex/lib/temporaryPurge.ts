// What a temporary session's delete removes besides the conversation row, as
// purge trees (lib/purgeTree.ts): the shared conversation plan minus the
// tables that are traces (a pointer at the session is never deleted, it makes
// the session permanent), plus the owner-scoped tables that point at the
// session by person and conversation (a notification, a bookmark, a read
// marker), what is keyed by a session id string, and the call log. Then the
// scrub of the rows that outlive the session (lib/temporaryTables TEMPORARY_SCRUBBED).
import type { Doc } from "../_generated/dataModel";
import { conversationRowPlan } from "./deletionPlans";
import { addCount, type PurgeBudget, type PurgeCounts, type PurgeNode, type PurgeOutcome } from "./purgeTree";
import { TEMPORARY_TRACES } from "./temporaryTables";

/** Traces that are also session content in part: the session's own delivered messages go, a message it sent out or still has queued is the trace. */
const ALSO_PURGED = new Set(["pending_messages"]);

const idOf = (p: any) => p._id;
const userOf = (p: any) => p.user_id;

/** A person-scoped row about the session: an index of the person, then the conversation. */
const ownerRows = (table: string, index: string, field = "user_id"): PurgeNode =>
  ({ table, index, field, value: userOf, then: { field: "conversation_id", value: idOf } });

/** The tables a temporary session's delete purges, for a parent of `{ _id, user_id }`. `sessionIds` are every id the session held. */
export function temporaryPlan(sessionIds: ReadonlyArray<string>): PurgeNode[] {
  const shared = conversationRowPlan().filter((n) => !(n.table in TEMPORARY_TRACES) || ALSO_PURGED.has(n.table));
  const bySession = (table: string, index: string): PurgeNode[] => sessionIds.map((sid) => ({ table, index, field: "session_id", value: () => sid }));
  return [
    ...shared,
    { table: "notifications", index: "by_recipient_conversation", field: "recipient_user_id", value: userOf, then: { field: "conversation_id", value: idOf } },
    ownerRows("bookmarks", "by_user_conversation"),
    ownerRows("inbox_hides", "by_user_conversation"),
    ownerRows("session_reads", "by_user_conversation"),
    ownerRows("bucket_assignments", "by_user_conversation"),
    ownerRows("session_views", "by_user_conversation"),
    { table: "user_presence", index: "by_viewing_conversation", field: "viewing_conversation_id", value: idOf },
    { table: "mcp_calls", index: "by_conversation", field: "conversation_id", value: idOf },
    ...bySession("stable_context_spool", "by_session_id"),
    ...bySession("session_metrics", "by_session_collected"),
  ];
}

const DAY_MS = 24 * 60 * 60_000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const SCAN = 400;

type Scrubbed = Pick<Doc<"conversations">, "_id" | "user_id" | "started_at" | "updated_at"> & { team_id?: unknown; workspace?: string; project_path?: string };

/** Take the session out of the rows that outlive it. Idempotent: a row without it is not touched. A pass that
 *  reads more than its budget stops and says "more". */
export async function scrubDerived(ctx: { db: any }, conv: Scrubbed, budget: PurgeBudget, counts: PurgeCounts): Promise<PurgeOutcome> {
  const id = String(conv._id);
  const from = (conv.started_at ?? conv.updated_at ?? 0) - DAY_MS;
  const to = (conv.updated_at ?? Date.now()) + DAY_MS;
  const spend = (n: number) => { budget.left -= n; return budget.left > 0; };

  // A person's timelines for the days the session ran.
  const days = await ctx.db.query("day_timelines").withIndex("by_user_date", (q: any) => q.eq("user_id", conv.user_id).gte("date", date(from)).lte("date", date(to))).take(SCAN);
  if (!spend(days.length)) return "more";
  for (const row of days) {
    const kept = (row.events ?? []).filter((e: any) => String(e.session_id) !== id);
    if (kept.length === (row.events ?? []).length) continue;
    await ctx.db.patch(row._id, { events: kept, narrative: undefined });
    addCount(counts, "day_timelines_scrubbed");
  }
  // Digests of those days, and the weeks and months around them.
  for (const scope of ["day", "week", "month"] as const) {
    const rows = await ctx.db.query("digests").withIndex("by_user_scope_date", (q: any) => q.eq("user_id", conv.user_id).eq("scope", scope).gte("date", date(from - 31 * DAY_MS)).lte("date", date(to))).take(SCAN);
    if (!spend(rows.length)) return "more";
    for (const row of rows) {
      const kept = (row.events ?? []).filter((e: any) => String(e.session_id) !== id);
      if (kept.length === (row.events ?? []).length) continue;
      await ctx.db.patch(row._id, { events: kept, narrative: "" });
      addCount(counts, "digests_scrubbed");
    }
  }
  // What was learned across sessions: the personal and the team workspace the session could have written to.
  const workspaces = [...new Set([conv.workspace, `user:${conv.user_id}`, conv.team_id ? `team:${conv.team_id}` : undefined].filter((w): w is string => !!w))];
  for (const workspace of workspaces) {
    const rows = await ctx.db.query("project_memory").withIndex("by_workspace_project", (q: any) => (conv.project_path ? q.eq("workspace", workspace).eq("project_path", conv.project_path) : q.eq("workspace", workspace))).take(SCAN);
    if (!spend(rows.length)) return "more";
    for (const row of rows) {
      if (!(row.conversation_ids ?? []).some((c: unknown) => String(c) === id)) continue;
      const rest = row.conversation_ids.filter((c: unknown) => String(c) !== id);
      if (rest.length === 0) await ctx.db.delete(row._id);
      else await ctx.db.patch(row._id, { conversation_ids: rest });
      addCount(counts, "project_memory_scrubbed");
    }
  }
  const patterns = await ctx.db.query("patterns").withIndex("by_user_id", (q: any) => q.eq("user_id", conv.user_id)).take(SCAN * 2);
  if (!spend(patterns.length)) return "more";
  for (const row of patterns) {
    if (String(row.source_conversation_id) !== id) continue;
    await ctx.db.delete(row._id);
    addCount(counts, "patterns");
  }
  // A saved view of the session (the person's own route state).
  const views = await ctx.db.query("view_states").withIndex("by_user", (q: any) => q.eq("user_id", conv.user_id)).take(SCAN * 2);
  if (!spend(views.length)) return "more";
  for (const row of views) {
    if (String(row.conversation_id) !== id) continue;
    await ctx.db.delete(row._id);
    addCount(counts, "view_states");
  }
  return "done";
}
