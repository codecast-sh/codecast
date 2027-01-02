// Backfill conversations.parked_wake_kind (lib/parkedWake.ts) for rows written
// before the wrapper kept it, repairing the `blocks` mirrors a blocker stamp
// rests on. Candidates come without a conversations scan, in phases: the
// spawners of live runs (workflow_runs.by_status, one phase per live status),
// then the sessions holding open tasks with a blocker or a wait, then each
// priority's own session (a priority asleep before the "priority" stamp
// existed was never restamped), then the sessions armed triggers belong to:
// a --spawn trigger's creator ("spawn"), and the lead of a worker an inject
// trigger keeps asleep ("worker"). No index holds tasks by a non-empty
// blocked_by, so the tasks phase pages the table; priorities page theirs.
// A candidate that is a worker keeping its lead parked brings the lead along.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { ARMED_TRIGGER_STATUSES } from "@codecast/shared/contracts/armedTrigger";
import { LIVE_RUN_STATUSES, stampParkedWake, workerParksLead, type ParkedWakeKind } from "./lib/parkedWake";

const PHASES = [...LIVE_RUN_STATUSES.map((s) => `runs:${s}` as const), "tasks" as const, "priorities" as const, ...ARMED_TRIGGER_STATUSES.map((s) => `triggers:${s}` as const)];
type Phase = (typeof PHASES)[number];
const RUN_PAGE = 100;
const TASK_PAGE = 500;

/**
 * One page of one phase. Start with no args (or `{ dry: true }`), then call
 * again with the returned `next` spread in until `next` is null. `numItems`
 * sizes each page (default 100 runs, 500 tasks or 500 priorities) and rides `next`.
 */
export const backfill = internalMutation({
  args: {
    dry: v.optional(v.boolean()),
    phase: v.optional(v.union(...PHASES.map((p) => v.literal(p)))),
    cursor: v.optional(v.string()),
    numItems: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const phase: Phase = args.phase ?? PHASES[0];
    const cursor = args.cursor ?? null;
    const convIds = new Set<string>();
    let page: { page: any[]; isDone: boolean; continueCursor: string };
    if (phase === "tasks") {
      page = await ctx.db.query("tasks").paginate({ cursor, numItems: args.numItems ?? TASK_PAGE });
      for (const task of page.page) {
        if (isTerminalTaskStatus(task.status) || (!task.blocked_by?.length && !task.waits?.length)) continue;
        const bound = await ctx.db.query("conversations").withIndex("by_active_task", (q) => q.eq("active_task_id", task._id)).order("desc").take(20);
        for (const c of bound) convIds.add(String(c._id));
      }
    } else if (phase === "priorities") {
      page = await ctx.db.query("priorities").paginate({ cursor, numItems: args.numItems ?? TASK_PAGE });
      for (const p of page.page) if (p.session_id) convIds.add(String(p.session_id));
    } else if (phase.startsWith("triggers:")) {
      const status = phase.slice("triggers:".length) as (typeof ARMED_TRIGGER_STATUSES)[number];
      page = await ctx.db.query("agent_tasks").withIndex("by_status_run_at", (q) => q.eq("status", status)).paginate({ cursor, numItems: args.numItems ?? TASK_PAGE });
      for (const t of page.page) {
        if (t.originating_conversation_id) convIds.add(String(t.originating_conversation_id));
        else if (t.created_by_conversation_id) convIds.add(String(t.created_by_conversation_id));
      }
    } else {
      const status = phase.slice("runs:".length) as (typeof LIVE_RUN_STATUSES)[number];
      page = await ctx.db.query("workflow_runs").withIndex("by_status", (q) => q.eq("status", status)).paginate({ cursor, numItems: args.numItems ?? RUN_PAGE });
      for (const run of page.page) if (run.spawner_conversation_id) convIds.add(String(run.spawner_conversation_id));
    }
    const stamped: Record<ParkedWakeKind, number> = { run: 0, blocker: 0, worker: 0, worker_rest: 0, priority: 0, priority_rest: 0, spawn: 0, wait: 0, none: 0 };
    let repaired = 0;
    const queue = [...convIds];
    for (let i = 0; i < queue.length; i++) {
      const id = ctx.db.normalizeId("conversations", queue[i]);
      const conv = id ? await ctx.db.get(id) : null;
      if (!conv) continue;
      const r = await stampParkedWake(ctx, ctx.db, conv, !!args.dry);
      if (r.changed) stamped[r.changed]++;
      repaired += r.repaired;
      const lead = conv.parent_conversation_id ? String(conv.parent_conversation_id) : null;
      if (lead && !convIds.has(lead) && workerParksLead(r.changed ? { ...conv, parked_wake_kind: r.changed } : conv)) {
        convIds.add(lead);
        queue.push(lead);
      }
    }
    const after = PHASES[PHASES.indexOf(phase) + 1];
    const size = args.numItems === undefined ? {} : { numItems: args.numItems };
    const next = !page.isDone ? { phase, cursor: page.continueCursor, ...size } : after ? { phase: after, ...size } : null;
    return { dry: !!args.dry, phase, scanned: page.page.length, candidates: convIds.size, stamped, repaired, next };
  },
});
