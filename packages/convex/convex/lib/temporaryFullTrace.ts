// The last check before a temporary session's rows are deleted: everything outside it that can point at it, found
// by index where the table has one and by a paged read where it has none. A hit makes the session permanent
// instead. The write paths that create a pointer call makePermanent themselves and the sweep runs traceOf, but a
// write path that is missed must never cost a pointed-at session: this is the net under both.
//
// A pointer can only be created after the session exists, so a table with no useful index is read from the
// conversation's creation on. Two exceptions point from a row that is older than the session, an array on a plan or a
// task (addMessage appends the session to any task or plan a message names, whoever owns it, and the session may have
// been visible before it was marked): those read every row of the owner and of the session's team, from the start.
// Everything resumes from `trace_scan` on the temporary row.
import type { Doc } from "../_generated/dataModel";
import type { PermanentReason } from "./accessKeys";
import type { PurgeBudget } from "./purgeTree";
import { PAGE, readPage, type Range, type ScanPlace } from "./temporaryScan";
import { traceOf } from "./temporaryTraces";

type Ctx = { db: any };
type Who = { ctx: Ctx; names: (value: unknown) => boolean; budget: PurgeBudget };
type Hit = (row: any, who: Who) => PermanentReason | null | Promise<PermanentReason | null>;
type Step = { name: string; range: (conv: Doc<"conversations">) => Range | null; hit: Hit; /** Rows per page, for a hit that reads more than its row. */ page?: number };

const ARMED = new Set(["scheduled", "running", "paused"]);
const created = (table: string) => (conv: Doc<"conversations">): Range => ({ table, index: "by_creation_time", eqs: [], key: "_creationTime", from: conv._creationTime });
const owned = (table: string) => (conv: Doc<"conversations">): Range => ({ table, index: "by_user_id", eqs: [["user_id", conv.user_id]], key: "_creationTime" });
const ofTeam = (table: string) => (conv: Doc<"conversations">): Range | null => (conv.team_id ? { table, index: "by_team_id", eqs: [["team_id", conv.team_id]], key: "_creationTime" } : null);
const onPlan = (r: any, w: Who) => (listed(r.session_ids, w.names) || w.names(r.current_session_id) || w.names(r.review_verdict?.by_conversation_id) ? "plan" as const : null);
const onTask = (r: any, w: Who) => (listed(r.conversation_ids, w.names) || w.names(r.review_verdict?.by_conversation_id) ? "task" as const : null);
const listed = (list: unknown, names: Who["names"]) => Array.isArray(list) && list.some(names);

const STEPS: ReadonlyArray<Step> = [
  { name: "decisions", range: created("decisions"), hit: (r, w) => (w.names(r.conversation_id) || w.names(r.session_id) ? "decision" : null) },
  { name: "task_comments", range: created("task_comments"), hit: (r, w) => (w.names(r.conversation_id) || w.names(r.delivered_to_conversation_id) ? "task" : null) },
  {
    name: "message_shares",
    range: created("message_shares"),
    page: 10,
    hit: async (r, w) => {
      for (const m of [r.message_id, ...(r.message_ids ?? [])].slice(0, 25)) {
        w.budget.left -= 1;
        const message = m ? await w.ctx.db.get(m) : null;
        if (message && w.names(message.conversation_id)) return "share";
      }
      return null;
    },
  },
  { name: "event_groups", range: (c) => ({ table: "event_groups", index: "by_last_seen", eqs: [], key: "last_seen", from: c.started_at ?? c._creationTime }), hit: (r, w) => (w.names(r.fix_conversation_id) ? "task" : null) },
  { name: "project_updates", range: created("project_updates"), hit: (r, w) => (w.names(r.conversation_id) ? "project" : null) },
  { name: "project_update_comments", range: created("project_update_comments"), hit: (r, w) => (w.names(r.conversation_id) ? "project" : null) },
  // Rows of any owner: a teammate's plan or task may list the session, and the row can be older than the session.
  { name: "plans", range: owned("plans"), hit: onPlan },
  { name: "team_plans", range: ofTeam("plans"), hit: onPlan },
  { name: "tasks", range: owned("tasks"), hit: onTask },
  { name: "team_tasks", range: ofTeam("tasks"), hit: onTask },
  // A schedule that targets the session or last ran in it, whenever it was made: the owner's schedules, all of them.
  { name: "agent_tasks", range: (c) => ({ table: "agent_tasks", index: "by_user_run_at", eqs: [["user_id", c.user_id]], key: "run_at" }), hit: (r, w) => (w.names(r.target_conversation_id) || w.names(r.last_run_conversation_id) ? (ARMED.has(r.status) ? "schedule" : "task") : null) },
  // What anyone wrote in chat since the session began: a mention of it, one that gives context from it, a fork it started, a thread handed to it.
  {
    name: "chat_messages",
    range: created("chat_messages"),
    hit: (r, w) => (w.names(r.context_session_id) || w.names(r.fork_conversation_id) || w.names(r.origin_session_id) || w.names(r.bound_session_id) || (r.mentions ?? []).some((m: any) => m?.kind === "session" && w.names(m.conversation_id)) ? "chat" : null),
  },
];

export type FullCheck = { trace: PermanentReason | null; more: boolean; scan: ScanPlace | undefined };

/** Run the check from `scan` (undefined: the start) until it finds a pointer, finishes, or spends the budget. */
export async function fullTraceCheck(ctx: Ctx, conv: Doc<"conversations">, ids: ReadonlyArray<string>, budget: PurgeBudget, scan: ScanPlace | undefined): Promise<FullCheck> {
  const wanted = new Set([String(conv._id), ...ids]);
  const who: Who = { ctx, budget, names: (v) => v !== undefined && v !== null && wanted.has(String(v)) };
  if (!scan) {
    // The indexed pointers first: they are one read each, and most sessions end here.
    const trace = await traceOf(ctx, conv, ids);
    if (trace) return { trace, more: false, scan: undefined };
  }
  let at = scan ? STEPS.findIndex((s) => s.name === scan.step) : 0;
  let after = at >= 0 ? scan?.after ?? null : null;
  if (at < 0) at = 0;
  for (; at < STEPS.length; at++, after = null) {
    const step = STEPS[at];
    const range = step.range(conv);
    if (!range) continue;
    for (;;) {
      if (budget.left <= 0) return { trace: null, more: true, scan: { step: step.name, after } };
      const take = Math.max(1, Math.min(step.page ?? PAGE, budget.left));
      const { rows, next } = await readPage(ctx, range, after, take);
      budget.left -= rows.length + 1;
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
