// The last check before a temporary session's rows are deleted: everything outside it that can point at it, found
// by index where the table has one and by a paged read where it has none. A hit makes the session permanent
// instead. The write paths that create a pointer call makePermanent themselves and the sweep runs traceOf, but a
// write path that is missed must never cost a pointed-at session: this is the net under both.
//
// A pointer can only be created after the session exists, so a table with no useful index is read from the
// conversation's creation on. A table whose pointer is written when its row is created (a decision, a comment, a share,
// an update, a chat line) is read only up to the moment the session was marked: its writers call makePermanent from then
// on, so a later row can only be a pointer the hooks already acted on, and the read does not grow with the deployment's
// traffic since the mark. Three exceptions point from a row that is older than the session, an array on a plan, a task or
// a doc (addMessage appends the session to any task or plan a message names, whoever owns it, and a doc takes any session
// linked into it): those read every row of the owner, from the start. A write that stores the session's id in a teammate's doc, plan or task says so on the session (named_outside, nameOutside in lib/accessKeys), which traceOf asks first, so where the row goes later does not matter. Rows written before that field existed are looked for: a teammate's doc, plan or task in any team of the owner (a personal session writes into them too) is read only if it was written since the session began, by the team it is routed to and by the workspace that decides who can write, because either can change after the write and leave the other (tasks.update moves team_id, a linked session made private moves the workspace): it can name the session only through a write made from it, a doc's writer (content_writer.session), an entry on a doc or a plan (entries[].session_id, which holds whatever id the client sent, a short one included) or a task's review verdict (tasks.update), and these stamp updated_at (a link goes only into the owner's own docs, read above, and a plan's session list is stamped too), so the read does not grow with the team's history. A row written before the mark is found this way, and one written after it by the makePermanent those writes call. The session's own words
// can name a task or a plan too (`ct-`, `pl-`), possibly one of someone outside its team: those are read from the messages.
// A row of a teammate's that lists the session is found through entity_conversations (indexed by conversation), not by reading the team.
// Everything resumes from `trace_scan` on the temporary row.
import type { Doc } from "../_generated/dataModel";
import { PLAN_MENTION, TASK_MENTION, mentionsOf, type PermanentReason } from "./accessKeys";
import type { PurgeBudget } from "./purgeTree";
import { PAGE, readPage, type Range, type ScanPlace } from "./temporaryScan";
import { traceOf } from "./temporaryTraces";

type Ctx = { db: any };
type Who = { ctx: Ctx; names: (value: unknown) => boolean; /** A field a writer fills with the short id the client sent: a doc's writer, the session of an entry on a doc or a plan. */ writtenBy: (value: unknown) => boolean; budget: PurgeBudget };
type Hit = (row: any, who: Who) => PermanentReason | null | Promise<PermanentReason | null>;
type Step = { name: string; range: (conv: Doc<"conversations">, markedAt: number | undefined) => Range | null; hit: Hit; /** Rows per page, for a hit that reads more than its row. */ page?: number; /** Large rows (a doc, a plan with its logs, a message): read in small pages at the weight lib/deletionPlans charges, so a pass stays under Convex's read limits. */ heavy?: boolean };
const HEAVY = { page: 25, weight: 10 } as const;

const ARMED = new Set(["scheduled", "running", "paused"]);
const created = (table: string) => (conv: Doc<"conversations">, markedAt: number | undefined): Range => ({ table, index: "by_creation_time", eqs: [], key: "_creationTime", from: conv._creationTime, ...(markedAt !== undefined ? { to: markedAt } : {}) });
const owned = (table: string) => (conv: Doc<"conversations">): Range => ({ table, index: "by_user_id", eqs: [["user_id", conv.user_id]], key: "_creationTime" });
/** The docs, plans or tasks of one workspace written since the session began: only a write made from the session can name it, and every such write stamps updated_at
 *  (whole milliseconds, where _creationTime carries a fraction: floored, so a write in the same millisecond counts). `workspace` is the access key a write is
 *  checked against; undefined reads the rows from before the key was stored, whose access is computed on read (resolveWorkspaceKey). */
const writtenSince = (table: "docs" | "plans" | "tasks", workspace: string | undefined) => since(table, "by_workspace_updated", "workspace", workspace);
const since = (table: "docs" | "plans" | "tasks", index: string, field: string, value: unknown) => (conv: Doc<"conversations">): Range => ({ table, index, eqs: [[field, value]], key: "updated_at", from: Math.floor(conv._creationTime) });
/** The teams whose docs the session's person can write into (cliDocWriter and docs.addComment take any doc they can reach, in any of their teams, a personal session included). */
const TEAMS_READ = 100;
async function teamsOf(ctx: Ctx, conv: { user_id: unknown; team_id?: unknown }): Promise<unknown[]> {
  const memberships = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", conv.user_id)).take(TEAMS_READ);
  const ids = new Set<string>([...memberships.map((m: any) => String(m.team_id)), ...(conv.team_id ? [String(conv.team_id)] : [])]);
  return [...ids].sort();
}
const logged = (r: any, w: Who) => ["progress_log", "decision_log", "discoveries", "entries"].some((f) => Array.isArray(r[f]) && r[f].some((e: any) => w.names(e?.session_id)));
// An entry (plans.addComment, addLogEntry, docs.addComment) stores the id the client sent, so a short id is compared with the session's, and only with the entry's writer.
const entryBy = (r: any, w: Who) => Array.isArray(r.entries) && r.entries.some((e: any) => w.writtenBy(e?.session_id));
const onPlan = (r: any, w: Who) => (listed(r.session_ids, w.names) || w.names(r.current_session_id) || w.names(r.review_verdict?.by_conversation_id) || logged(r, w) || entryBy(r, w) ? "plan" as const : null);
// A teammate's task is read for the one field no index or association row finds: a verdict given with tasks.update (a task that lists the session is found through entity_conversations).
const verdictOn = (r: any, w: Who) => (w.names(r.review_verdict?.by_conversation_id) ? "task" as const : null);
const onTask = (r: any, w: Who) => (listed(r.conversation_ids, w.names) || w.names(r.review_verdict?.by_conversation_id) ? "task" as const : null);
const onDoc = (r: any, w: Who) => (w.names(r.conversation_id) || listed(r.related_conversation_ids, w.names) || w.names(r.content_writer?.session) || w.writtenBy(r.content_writer?.session) || logged(r, w) || entryBy(r, w) ? "doc" as const : null);
const listed = (list: unknown, names: Who["names"]) => Array.isArray(list) && list.some(names);

/** The task or plan a short id in the session's own words names, and whether it lists the session (addMessage appended it). */
const named = (table: "tasks" | "plans", re: RegExp, list: "conversation_ids" | "session_ids", reason: PermanentReason): Hit => async (r, w) => {
  if (r.role !== "user" || typeof r.content !== "string") return null;
  for (const id of mentionsOf(r.content, re).slice(0, 25)) {
    w.budget.left -= 1;
    const found = await w.ctx.db.query(table).withIndex("by_short_id", (q: any) => q.eq("short_id", id)).first();
    if (found && listed(found[list], w.names)) return reason;
  }
  return null;
};

const namedTask = named("tasks", TASK_MENTION, "conversation_ids", "task");
const namedPlan = named("plans", PLAN_MENTION, "session_ids", "plan");

const TEAM_DOCS = "team_docs";
const TEAM_PLANS = "team_plans";
const TEAM_TASKS = "team_tasks";
const STEPS: ReadonlyArray<Step> = [
  { name: "decisions", range: created("decisions"), hit: (r, w) => (w.names(r.conversation_id) || w.names(r.session_id) ? "decision" : null) },
  { name: "task_comments", range: created("task_comments"), hit: (r, w) => (w.names(r.conversation_id) || w.names(r.delivered_to_conversation_id) ? "task" : null) },
  {
    name: "message_shares",
    range: created("message_shares"),
    // One share a page: its up to 25 messages are read at the heavy weight, and the budget is only looked at between pages.
    page: 1,
    hit: async (r, w) => {
      for (const m of [r.message_id, ...(r.message_ids ?? [])].slice(0, 25)) {
        w.budget.left -= HEAVY.weight;
        const message = m ? await w.ctx.db.get(m) : null;
        if (message && w.names(message.conversation_id)) return "share";
      }
      return null;
    },
  },
  { name: "project_updates", range: created("project_updates"), hit: (r, w) => (w.names(r.conversation_id) ? "project" : null) },
  { name: "project_update_comments", range: created("project_update_comments"), hit: (r, w) => (w.names(r.conversation_id) ? "project" : null) },
  // The owner's own plans, tasks and docs: a row can list the session and be older than it, so all of them are read. A teammate's plan or
  // task that lists it is found through the association rail, entity_conversations by conversation (traceOf, which runs first and again at
  // the end). What that rail does not carry (a doc's writer or entry, a plan's entry, a task's verdict) is read from the team steps below.
  { name: "plans", range: owned("plans"), hit: onPlan, heavy: true },
  { name: "tasks", range: owned("tasks"), hit: onTask },
  { name: "docs", range: owned("docs"), hit: onDoc, heavy: true },
  // One step per team of the owner, expanded where the check runs (stepsFor).
  { name: TEAM_DOCS, range: () => null, hit: onDoc, heavy: true },
  // A teammate's plan that a comment or a log entry written from the session names (plans.addComment, addLogEntry), or that lists it.
  { name: TEAM_PLANS, range: () => null, hit: onPlan, heavy: true },
  // A teammate's task that carries a verdict given from the session (tasks.update stamps updated_at, and it is the only writer of the field).
  { name: TEAM_TASKS, range: () => null, hit: verdictOn },
  // A task assigned to the owner is theirs to write in a team they are not in (lib/access: assignment is a grant).
  { name: "assigned_tasks", range: (c) => since("tasks", "by_assignee_updated", "assignee", String(c.user_id))(c), hit: verdictOn },
  // A private huddle's board admits people by name (docs.readers, written only by callStage.grantRoomBoard), from any workspace.
  { name: "boards", range: since("docs", "by_type_updated", "doc_type", "board"), hit: onDoc, heavy: true },
  // What the session's own person typed: a short id of a task or plan outside their reach still got the session appended.
  { name: "own_words", range: (c) => ({ table: "messages", index: "by_conversation_role_timestamp", eqs: [["conversation_id", c._id], ["role", "user"]], key: "timestamp" }), heavy: true, hit: async (r, w) => (await namedTask(r, w)) ?? (await namedPlan(r, w)) },
  // A schedule that targets the session or last ran in it, whenever it was made: the owner's schedules, all of them.
  { name: "agent_tasks", range: (c) => ({ table: "agent_tasks", index: "by_user_run_at", eqs: [["user_id", c.user_id]], key: "run_at" }), hit: (r, w) => (w.names(r.target_conversation_id) || w.names(r.last_run_conversation_id) ? (ARMED.has(r.status) ? "schedule" : "task") : null) },
  // What anyone wrote in chat since the session began: a mention of it, one that gives context from it, a fork it started, a thread handed to it.
  {
    name: "chat_messages",
    range: created("chat_messages"),
    hit: (r, w) => (w.names(r.context_session_id) || w.names(r.fork_conversation_id) || w.names(r.origin_session_id) || w.names(r.bound_session_id) || (r.mentions ?? []).some((m: any) => m?.kind === "session" && w.names(m.conversation_id)) ? "chat" : null),
  },
];

/** The steps with the team docs, plans and tasks steps made two per team of the owner (by workspace and by team_id), named by team so a resumed pass finds its place, and one for the rows with no stored workspace. */
async function stepsFor(ctx: Ctx, conv: Doc<"conversations">): Promise<ReadonlyArray<Step>> {
  const teams = await teamsOf(ctx, conv);
  const perTeam = (s: Step, table: "docs" | "plans" | "tasks") => [...teams.map((t) => ({ ...s, name: `${s.name}:${String(t)}`, range: writtenSince(table, `team:${String(t)}`) })), ...teams.map((t) => ({ ...s, name: `${s.name}:routed:${String(t)}`, range: since(table, "by_team_updated", "team_id", t) })), { ...s, name: `${s.name}:unkeyed`, range: writtenSince(table, undefined) }];
  return STEPS.flatMap((s) => (s.name === TEAM_DOCS ? perTeam(s, "docs") : s.name === TEAM_PLANS ? perTeam(s, "plans") : s.name === TEAM_TASKS ? perTeam(s, "tasks") : [s]));
}

export type FullCheck = { trace: PermanentReason | null; more: boolean; scan: ScanPlace | undefined };

/** Run the check from `scan` (undefined: the start) until it finds a pointer, finishes, or spends the budget. `markedAt`: when the
 *  session was marked (absent while marking: everything up to now). */
export async function fullTraceCheck(ctx: Ctx, conv: Doc<"conversations">, ids: ReadonlyArray<string>, budget: PurgeBudget, scan: ScanPlace | undefined, markedAt?: number): Promise<FullCheck> {
  const wanted = new Set([String(conv._id), ...ids]);
  // A doc names its writer by the session's short id (cliDocWriter), and an entry may too: only those, since a short id is a 7 character prefix that other people's sessions share.
  const writer = conv.short_id;
  const who: Who = { ctx, budget, names: (v) => v !== undefined && v !== null && wanted.has(String(v)), writtenBy: (v) => !!writer && v === writer };
  if (!scan) {
    // The indexed pointers first: they are one read each, and most sessions end here.
    const trace = await traceOf(ctx, conv, ids);
    if (trace) return { trace, more: false, scan: undefined };
  }
  const steps = await stepsFor(ctx, conv);
  let at = scan ? steps.findIndex((s) => s.name === scan.step) : 0;
  let after = at >= 0 ? scan?.after ?? null : null;
  if (at < 0) at = 0;
  for (; at < steps.length; at++, after = null) {
    const step = steps[at];
    const range = step.range(conv, markedAt);
    if (!range) continue;
    for (;;) {
      if (budget.left <= 0) return { trace: null, more: true, scan: { step: step.name, after } };
      const weight = step.heavy ? HEAVY.weight : 1;
      const take = Math.max(1, Math.min(step.page ?? (step.heavy ? HEAVY.page : PAGE), Math.floor(budget.left / weight)));
      const { rows, next } = await readPage(ctx, range, after, take);
      budget.left -= rows.length * weight + 1;
      for (const row of rows) {
        const trace = await step.hit(row, who);
        if (trace) return { trace, more: false, scan: undefined };
      }
      if (next === null) break;
      after = next;
    }
  }
  return { trace: null, more: false, scan: undefined };
}
