// The rows that outlive a temporary session and still name it (lib/temporaryTables TEMPORARY_SCRUBBED), taken
// clean of it, a step at a time. Each step is a table; the unbounded ones read pages by hand (lib/temporaryScan) and
// the pass's place is kept on the temporary row (`scrub_scan`), so a pass that spends its budget stops at a page
// boundary and the next one goes on from there: the job always ends, however many rows there are. Idempotent: a row
// without the session is not touched.
//
// Shared summaries are never cleared on account of one session: a day or digest that covers other sessions
// loses only this session's lines, and one that held only this session goes. Their prose stays as written
// (nothing here can regenerate it).
import type { Doc } from "../_generated/dataModel";
import { addCount, purgeChildren, type PurgeBudget, type PurgeCounts, type PurgeNode } from "./purgeTree";
import { PAGE, readPage, type Range, type ScanPlace } from "./temporaryScan";

type Ctx = { db: any };
type Scrubbed = Pick<Doc<"conversations">, "_id" | "user_id" | "started_at" | "updated_at"> & { team_id?: unknown; workspace?: string; project_path?: string };
type Done = string | null;
type Step = { name: string; run: (s: State, after: Done) => Promise<Done> };
type State = { ctx: Ctx; conv: Scrubbed; id: string; budget: PurgeBudget; counts: PurgeCounts };

const DAY_MS = 24 * 60 * 60_000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** Days a session can leave events on: bounded by how long it ran, so one read covers them. */
const SCAN = 400;
/** People per pass in the sweep over a team's members: each costs a few index reads. */
const PEOPLE = 25;

/** A step over a table's rows in pages, `apply` run on each; returns where to go on from (null: this table is done). The
 *  cursor names the last row read, so a row `apply` deletes moves nothing and a run of equal keys is never read twice. */
function paged(name: string, range: (s: State) => Range | null, apply: (s: State, row: any) => Promise<void>): Step {
  return {
    name,
    run: async (s, after) => {
      const r = range(s);
      if (!r) return null;
      const { rows, next } = await readPage(s.ctx, r, after, Math.max(1, Math.min(PAGE, s.budget.left)));
      s.budget.left -= rows.length + 1;
      for (const row of rows) await apply(s, row);
      return next;
    },
  };
}

/** One read of the few rows a session can leave events on (its days, weeks, months), its lines taken out. */
function summaries(name: string, read: (s: State) => Promise<any[]>): Step {
  return {
    name,
    run: async (s) => {
      const rows = await read(s);
      // A day's or a digest's events can run long: a row costs what lib/deletionPlans charges a heavy one.
      s.budget.left -= rows.length * 10 + 1;
      for (const row of rows) {
        const events: any[] = row.events ?? [];
        const kept = events.filter((e) => String(e.session_id) !== s.id);
        if (kept.length === events.length) continue;
        if (kept.length === 0) await s.ctx.db.delete(row._id);
        else await s.ctx.db.patch(row._id, { events: kept });
        addCount(s.counts, `${name}_scrubbed`);
      }
      return null;
    },
  };
}

const window = (s: State) => {
  const from = (s.conv.started_at ?? s.conv.updated_at ?? 0) - DAY_MS;
  return { from, to: (s.conv.updated_at ?? Date.now()) + DAY_MS };
};
const digestsOf = (scope: "day" | "week" | "month") => async (s: State) => {
  const { from, to } = window(s);
  return await s.ctx.db.query("digests").withIndex("by_user_scope_date", (q: any) => q.eq("user_id", s.conv.user_id).eq("scope", scope).gte("date", date(from - 31 * DAY_MS)).lte("date", date(to))).take(SCAN);
};

/** What other people of the session's team may hold about it from when it was shared (a notification, a bookmark, a
 *  read marker): found by person, since none of these tables has an index that leads on the conversation. */
const peopleNodes = (person: unknown, conv: Scrubbed): PurgeNode[] => {
  const mine = (table: string, index: string): PurgeNode => ({ table, index, field: table === "notifications" ? "recipient_user_id" : "user_id", value: () => person, then: { field: "conversation_id", value: () => conv._id } });
  const byEntity: PurgeNode = { table: "notifications", index: "by_recipient_entity", field: "recipient_user_id", value: () => person, then: { field: "entity_id", value: () => String(conv._id) } };
  return [byEntity, mine("notifications", "by_recipient_conversation"), mine("bookmarks", "by_user_conversation"), mine("inbox_hides", "by_user_conversation"), mine("session_reads", "by_user_conversation"), mine("bucket_assignments", "by_user_conversation"), mine("session_views", "by_user_conversation")];
};

const STEPS: ReadonlyArray<Step> = [
  summaries("day_timelines", async (s) => {
    const { from, to } = window(s);
    return await s.ctx.db.query("day_timelines").withIndex("by_user_date", (q: any) => q.eq("user_id", s.conv.user_id).gte("date", date(from)).lte("date", date(to))).take(SCAN);
  }),
  summaries("digests", digestsOf("day")),
  summaries("digests", digestsOf("week")),
  summaries("digests", digestsOf("month")),
  // What was learned across sessions, in every workspace the session could have written to: the id leaves the list, a row it alone supported goes.
  ...[0, 1, 2].map((i) => paged(`project_memory:${i}`, (s) => {
    const workspaces = [...new Set([s.conv.workspace, `user:${s.conv.user_id}`, s.conv.team_id ? `team:${s.conv.team_id}` : undefined].filter((w): w is string => !!w))];
    return workspaces[i] ? { table: "project_memory", index: "by_workspace_project", eqs: [["workspace", workspaces[i]]], key: "project_path" } : null;
  }, async (s, row) => {
    if (!(row.conversation_ids ?? []).some((c: unknown) => String(c) === s.id)) return;
    const rest = row.conversation_ids.filter((c: unknown) => String(c) !== s.id);
    if (rest.length === 0) await s.ctx.db.delete(row._id);
    else await s.ctx.db.patch(row._id, { conversation_ids: rest });
    addCount(s.counts, "project_memory_scrubbed");
  })),
  paged("patterns", (s) => ({ table: "patterns", index: "by_user_id", eqs: [["user_id", s.conv.user_id]], key: "_creationTime" }), async (s, row) => {
    if (String(row.source_conversation_id) !== s.id) return;
    await s.ctx.db.delete(row._id);
    addCount(s.counts, "patterns");
  }),
  paged("view_states", (s) => ({ table: "view_states", index: "by_user", eqs: [["user_id", s.conv.user_id]], key: "_creationTime" }), async (s, row) => {
    if (String(row.conversation_id) !== s.id) return;
    await s.ctx.db.delete(row._id);
    addCount(s.counts, "view_states");
  }),
  // Whoever has the session open stops: the row (last_seen, last_input_at) stays, only the pointer goes.
  paged("user_presence", (s) => ({ table: "user_presence", index: "by_viewing_conversation", eqs: [["viewing_conversation_id", s.conv._id]], key: "_creationTime" }), async (s, row) => {
    await s.ctx.db.patch(row._id, { viewing_conversation_id: undefined });
    addCount(s.counts, "user_presence_cleared");
  }),
  // The person's own open session (the UI's pointer into it).
  paged("client_state", (s) => ({ table: "client_state", index: "by_user_id", eqs: [["user_id", s.conv.user_id]], key: "_creationTime" }), async (s, row) => {
    if (String(row.current_conversation_id) !== s.id) return;
    await s.ctx.db.patch(row._id, { current_conversation_id: undefined });
    addCount(s.counts, "client_state_cleared");
  }),
  // Everyone else of the team, from when the session was shared before it became temporary.
  {
    name: "people",
    run: async (s, after) => {
      if (!s.conv.team_id) return null;
      const { rows, next } = await readPage(s.ctx, { table: "team_memberships", index: "by_team_id", eqs: [["team_id", s.conv.team_id]], key: "_creationTime" }, after, Math.max(1, Math.min(PEOPLE, s.budget.left)));
      s.budget.left -= rows.length + 1;
      for (const m of rows) {
        if (String(m.user_id) === String(s.conv.user_id)) continue;
        if ((await purgeChildren(s.ctx, peopleNodes(m.user_id, s.conv), s.conv, s.budget, s.counts)) !== "done") return after ?? "";
      }
      return next;
    },
  },
  paged("recovery_passes", (s) => ({ table: "recovery_passes", index: "by_user_device", eqs: [["user_id", s.conv.user_id]], key: "device_id" }), async (s, row) => {
    if (!row.turns) return;
    const turns = row.turns.filter((turn: { id: string }) => turn.id !== s.id);
    if (turns.length === row.turns.length) return;
    await s.ctx.db.patch(row._id, { turns });
    addCount(s.counts, "recovery_passes_scrubbed");
  }),
];

export type Scrub = { outcome: "done" | "more"; place: ScanPlace | undefined };

/** Take the session out of the rows that outlive it, from `place` (undefined: the start). A pass that spends its
 *  budget stops at a page and says where, so the next one goes on from there. */
export async function scrubDerived(ctx: Ctx, conv: Scrubbed, budget: PurgeBudget, counts: PurgeCounts, place: ScanPlace | undefined): Promise<Scrub> {
  const s: State = { ctx, conv, id: String(conv._id), budget, counts };
  let at = place ? STEPS.findIndex((x, i) => `${i}:${x.name}` === place.step) : 0;
  let after: Done = at >= 0 ? place?.after ?? null : null;
  if (at < 0) at = 0;
  for (; at < STEPS.length; at++, after = null) {
    for (;;) {
      if (budget.left <= 0) return { outcome: "more", place: { step: `${at}:${STEPS[at].name}`, after } };
      const next = await STEPS[at].run(s, after);
      if (next === null) break;
      after = next === "" ? null : next;
    }
  }
  return { outcome: "done", place: undefined };
}
