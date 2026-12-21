// One-time backfill (pl-1199): milestones are gone, and a priority's tasks and
// plans live in its `refs`. Two page types, run in order:
//
// priorities: for each priority still holding `steps` or `step_key_max`, the
// task refs of its live (not dropped) milestones whose task is in its
// workspace go into `refs`, each once and after any already there, linked by "person" when the person set anything on
// the milestone (its tier, title or done state) and by "pass" otherwise. Each
// plan the old attribution rules gave the priority or one of its milestones
// (priorityDerive attributePlans) and in its workspace becomes a plan ref by "pass". A milestone's
// session ref whose conversation (the owner's own) is on no priority is mapped
// to this one, as the pass would have, unless the person said it is not part
// of this priority, it sits in another workspace, the priority is merged or
// the person holds it (set aside, or done by them or hidden: counted as
// `sessions_held_skipped`), or it is one the lists hide or nobody typed in (a
// worker's, a subagent's, a machine's). Then `steps` and `step_key_max` are
// unset and its critical path settles (lib/priorityLinks settleStatus): an
// active priority whose linked high and urgent tasks are all done becomes
// done, and its counts are written. One already done stays done: it never had
// stored counts, so the path it has now becomes its baseline (shared
// pathStatus), and only work that makes that path worse later reopens it, not
// the open polish tasks the old rules left on a finished priority.
//
// conversations: every session on a priority loses its `priority_step_key`.
//
// Idempotent: a priority with neither field and a session with no key are
// skipped, so a second run changes nothing. Dry run by default: the counts
// say what a real run would write (`finishes`: the priorities it would mark
// done; `would_reopen`: the done ones it would reopen, which only one whose
// path got worse than counts a settle since the deploy stored can be;
// `legacy_person_active`: active rows a restore marked the person's before
// restores kept a baseline, which shared pathStatus reads as the path's;
// `done_at_moved`: done rows the settle gives a later finish time, a critical
// task that closed after it joining them, lib/priorityLinks movedDoneAt). Run it after deploy.sh:
//   packages/convex/run.sh priorityStepsToRefs:run '{}'                                  (dry run, one page)
//   packages/convex/run.sh priorityStepsToRefs:run '{"auto":true}'                       (dry run, every page, both types)
//   packages/convex/run.sh priorityStepsToRefs:run '{"dryRun":false,"auto":true}'
// `pageSize` (default 25) sets how many priorities a page reads; lower it if a page nears Convex's read limit.
// With auto, each page schedules the next and the priorities pages hand on to
// the conversations pages; each page logs its counts.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { attributePlans, type PlanFacts } from "@codecast/shared/contracts/priorityDerive";
import { pathStatus, personHeld, type PriorityLinkRef } from "@codecast/shared/contracts/priorities";
import { movedDoneAt, pathsOf, settleStatus } from "./lib/priorityLinks";
import { sessionRun } from "./lib/prioritySessionGate";
import { stepTaskRefs } from "./lib/priorityRefs";
import { moveSessionCount } from "./lib/prioritySessionCount";
import { findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { sessionVisibility } from "./lib/prioritySessionVisibility";
import { personDriven, personTyped } from "./lib/priorityPassSchedule";


/** Priorities a page reads unless `pageSize` says otherwise. */
const PRIORITY_PAGE = 25;
const CONVERSATION_PAGE = 200;

const self = () => (internal as any).priorityStepsToRefs.run;

/** What the old attribution rules read of a plan. */
function planFacts(plan: Doc<"plans">): PlanFacts {
  const size = Math.max(plan.task_ids?.length ?? 0, plan.progress?.total ?? 0);
  return { id: String(plan._id), short_id: plan.short_id, title: plan.title, status: plan.status, done: plan.progress?.done ?? 0, total: plan.progress?.total ?? size, size };
}

/** The refs a priority's milestones give it, after any it has: their tasks (lib/priorityRefs stepTaskRefs, as every reader reads them until now), then the plans the old rules attributed, each only when its row is in the priority's workspace. */
async function refsFromSteps(ctx: { db: any }, p: Doc<"priorities">): Promise<PriorityLinkRef[]> {
  const out: PriorityLinkRef[] = [...(p.refs ?? [])];
  const add = (r: PriorityLinkRef) => {
    if (!out.some((x) => x.kind === r.kind && x.id === r.id)) out.push(r);
  };
  const live = (p.steps ?? []).filter((s) => !s.dropped);
  const facts = new Map<string, PlanFacts>();
  const taskPlans = new Map<string, Array<string | null>>(live.map((s) => [s.key, []]));
  for (const { step, ref } of stepTaskRefs(p.steps)) {
    const task: Doc<"tasks"> | null = await ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", ref.id)).first();
    if (!task || task.workspace !== p.workspace) continue;
    add(ref);
    const id = task.plan_id ? String(task.plan_id) : null;
    if (id && !facts.has(id)) {
      const plan: Doc<"plans"> | null = await ctx.db.get(id as Id<"plans">);
      if (plan?.workspace === p.workspace) facts.set(id, planFacts(plan));
    }
    taskPlans.get(step)!.push(id && facts.has(id) ? id : null);
  }
  const attribution = attributePlans(live.map((s) => ({ key: s.key, taskPlans: taskPlans.get(s.key) ?? [] })), (id) => facts.get(id));
  for (const plan of [attribution.priority, ...[...attribution.steps.values()].map((x) => x.plan)]) if (plan) add({ kind: "plan", id: plan.short_id, by: "pass" });
  return out;
}

export const run = internalMutation({
  args: {
    dryRun: v.optional(v.boolean()),
    auto: v.optional(v.boolean()),
    kind: v.optional(v.union(v.literal("priorities"), v.literal("conversations"))),
    cursor: v.optional(v.union(v.string(), v.null())),
    pageSize: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const kind = args.kind ?? "priorities";
    const cursor = args.cursor ?? null;
    const pageSize = args.pageSize ?? PRIORITY_PAGE;
    const again = (rest: { kind: "priorities" | "conversations"; cursor: string | null }) => ctx.scheduler.runAfter(0, self(), { dryRun, auto: true, pageSize: args.pageSize, ...rest });

    if (kind === "conversations") {
      // Every session on a priority, by the index; one on none holds no key (every move clears both).
      const page = await ctx.db.query("conversations").withIndex("by_priority", (q: any) => q.gt("priority_id", "")).paginate({ cursor, numItems: CONVERSATION_PAGE });
      const counts = { sessions_read: page.page.length, keys_cleared: 0 };
      for (const c of page.page) {
        if (c.priority_step_key === undefined) continue;
        counts.keys_cleared++;
        if (!dryRun) await ctx.db.patch(c._id, { priority_step_key: undefined });
      }
      if (args.auto && !page.isDone) await again({ kind, cursor: page.continueCursor });
      const out = { dryRun, kind, ...counts, done: page.isDone, cursor: page.continueCursor };
      console.log("priorityStepsToRefs", JSON.stringify(out));
      return out;
    }

    const page = await ctx.db.query("priorities").paginate({ cursor, numItems: pageSize });
    const counts = { priorities_read: page.page.length, priorities_written: 0, task_refs: 0, plan_refs: 0, sessions_mapped: 0, finishes: 0, would_reopen: 0, done_at_moved: 0, legacy_person_active: 0, sessions_held_skipped: 0 };
    // A dry run writes no priority_id, so a session two priorities' milestones name counts once (the first, as a real run maps it).
    const mapped = new Set<string>();
    const visibility = sessionVisibility(ctx);
    for (const p of page.page) {
      // Restored before restores kept a baseline: shared pathStatus reads these as the path's.
      if (p.status === "active" && p.status_set_by === "person" && p.reopened_total == null) counts.legacy_person_active++;
      if (p.steps === undefined && p.step_key_max === undefined) continue;
      counts.priorities_written++;
      const refs = await refsFromSteps(ctx, p);
      const added = refs.slice((p.refs ?? []).length);
      counts.task_refs += added.filter((r) => r.kind === "task").length;
      counts.plan_refs += added.filter((r) => r.kind === "plan").length;
      // A milestone's session on no priority yet joins this one.
      const sessionRefs = new Set((p.steps ?? []).filter((s) => !s.dropped).flatMap((s) => s.refs.filter((r) => r.kind === "session").map((r) => r.id)));
      // A merged priority takes no session, and none from another workspace (lib/prioritySessionVisibility workspaceOf).
      for (const ref of p.status === "merged" ? [] : sessionRefs) {
        const conv: Doc<"conversations"> | null = await findConversationByAnyRefWhere(ctx, ref, (c: Doc<"conversations">) => String(c.user_id) === String(p.user_id), (c: Doc<"conversations">) => c._creationTime);
        // Never onto a priority the person said the session is not part of.
        if (!conv || conv.priority_id || mapped.has(String(conv._id)) || (conv.priority_not ?? []).some((id) => String(id) === String(p._id))) continue;
        if ((await visibility.workspaceOf(conv)) !== p.workspace) continue;
        // Only a session the lists show and the person typed in, as the pass maps: never a worker's, a subagent's or a machine's.
        if (!personDriven(conv) || !(await personTyped(ctx, conv))) continue;
        // Never onto one the person holds, as the pass files: a session filed there leaves the active list.
        if (personHeld(p)) {
          counts.sessions_held_skipped++;
          continue;
        }
        mapped.add(String(conv._id));
        counts.sessions_mapped++;
        if (!dryRun) {
          await ctx.db.patch(conv._id, { priority_id: p._id });
          await moveSessionCount(ctx, undefined, p._id);
        }
      }
      const tally = (next: "done" | "active" | "evaluating" | null) => {
        if (next === "done") counts.finishes++;
        if (next === "active") counts.would_reopen++;
      };
      // A real run's settle reads the path itself and says what it did.
      if (dryRun) {
        if (p.status === "merged") continue;
        const { work } = await pathsOf(ctx, { ...p, refs }, Date.now());
        const run = await sessionRun(ctx, p);
        const now = Date.now();
        const reopened_total = p.finished == null && p.reopened_total != null ? work.finished : p.reopened_total;
        const next = pathStatus({ ...p, reopened_total }, work, { sessionRun: run, asleep: (p.snoozed_until ?? 0) > now });
        tally(next);
        if (next === null && movedDoneAt(p, work, { sessionRun: run }) != null) counts.done_at_moved++;
        continue;
      }
      await ctx.db.patch(p._id, { refs, steps: undefined, step_key_max: undefined });
      tally(await settleStatus(ctx, p._id));
      const after: Doc<"priorities"> | null = await ctx.db.get(p._id);
      if (p.status === "done" && after?.status === "done" && after.done_at !== p.done_at) counts.done_at_moved++;
    }
    if (args.auto) await again(page.isDone ? { kind: "conversations", cursor: null } : { kind, cursor: page.continueCursor });
    const out = { dryRun, kind, ...counts, done: page.isDone, cursor: page.continueCursor };
    console.log("priorityStepsToRefs", JSON.stringify(out));
    return out;
  },
});
