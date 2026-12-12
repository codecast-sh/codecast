// One-time backfill: priorities read only the places the person types (Jason,
// 2026-12-11). Before that rule, the pass filed workers and station agents on
// their pins alone, the classifier asked about workers, and a worker inherited
// its parent's placement, so milestones filled with sessions nobody typed in.
// This lets go of each such session, as the pass's unmap does
// (priorityPassSessions sessionMover, then a recount of every priority it
// touched), and drops the milestone refs that name one.
//
// A session goes when its owner never typed in it (lib/priorityPassSchedule
// personTyped) and its filing was a machine's: the pass's or the classifier's,
// or a known link on a worker or station that matches its parent's priority
// and milestone exactly, which is what inheritance wrote (linkFromTask and
// linkFromPlan never link a worker: lib/priorityLinks linksFromWork). It stays
// when the person placed it, when a known link put it there otherwise (an
// ordinary session's task, plan or Start, or a worker a milestone's Start
// created, dispatch milestoneStart, wherever its parent sits), and when it is
// a fork or handoff, which still inherits its parent's placement. The milestone
// refs it drops can name any session the same test lets go, ordinary ones
// included (refs_dropped). A second run changes nothing. A run reads at most
// SESSION_BUDGET sessions and goes on from where it stopped in the next.
// Run it after deploy.sh:
//   packages/convex/run.sh priorityTypedBackfill:run '{}'                              (dry run, one page)
//   packages/convex/run.sh priorityTypedBackfill:run '{"auto":true}'                   (dry run, every page)
//   packages/convex/run.sh priorityTypedBackfill:run '{"dryRun":false,"auto":true}'
// Dry run by default; auto:true drains the table page by page.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { personTyped } from "./lib/priorityPassSchedule";
import { sessionMover } from "./priorityPassSessions";
import { findConversationByAnyRefWhere } from "./conversationSessionLookup";

/** The most sessions one run reads. */
export const SESSION_BUDGET = 1000;
const SESSION_PAGE = 200;
/** The most sessions one run releases: each release's patch hooks read the session's owners and log (priorityFixSessionBackfill RELEASE_BUDGET). */
export const RELEASE_BUDGET = 100;

const workerOrStation = (c: Doc<"conversations">) => !!c.is_subagent || !!c.workflow_run_id || !!c.is_workflow_sub || !!c.is_workflow_primary;
const forkOrHandoff = (c: Doc<"conversations">) => !c.is_subagent && (!!c.forked_from || !!c.handed_off_from_conversation_id || !!c.parent_message_uuid);

type Kept = "kept_person" | "kept_link" | "kept_fork" | "kept_typed";

/** A known link on a worker or station that is just what inheritance wrote: its parent's priority and milestone. */
async function inherited(ctx: { db: any }, c: Doc<"conversations">): Promise<boolean> {
  const parent: Doc<"conversations"> | null = c.parent_conversation_id ? await ctx.db.get(c.parent_conversation_id) : null;
  return !!parent && String(parent.priority_id ?? "") === String(c.priority_id ?? "") && (parent.priority_step_key ?? null) === (c.priority_step_key ?? null);
}

/** Why a session stays, or null when it goes: nobody typed in it and a machine filed it. */
async function keeps(ctx: { db: any }, c: Doc<"conversations">): Promise<Kept | null> {
  if (c.priority_set_by === "person") return "kept_person";
  if (forkOrHandoff(c)) return "kept_fork";
  if (c.priority_set_by === "link" && !(workerOrStation(c) && (await inherited(ctx, c)))) return "kept_link";
  return (await personTyped(ctx, c)) ? "kept_typed" : null;
}

const resumeArg = v.object({ priority_id: v.id("priorities"), after: v.number() });

export const run = internalMutation({
  args: { dryRun: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())), numItems: v.optional(v.number()), auto: v.optional(v.boolean()), resume: v.optional(resumeArg) },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 25;
    const cursor = args.cursor ?? null;
    const page = await ctx.db.query("priorities").paginate({ cursor, numItems });
    const again = (rest: Record<string, unknown>) => ctx.scheduler.runAfter(0, (internal as any).priorityTypedBackfill.run, { dryRun, numItems, auto: true, ...rest });
    const { move, recount } = sessionMover(ctx);
    // A run that stopped inside a priority starts again at it, from the session it stopped at.
    let resume = args.resume && page.page.some((p) => String(p._id) === String(args.resume!.priority_id)) ? args.resume : undefined;
    const counts = { released: 0, refs_dropped: 0, kept_person: 0, kept_link: 0, kept_fork: 0, kept_typed: 0, sessions_read: 0, priorities: 0 };
    const finish = async (out: Record<string, unknown>) => {
      if (!dryRun) await recount();
      return { dryRun, ...counts, ...out };
    };
    let budget = SESSION_BUDGET;
    for (const listed of page.page) {
      if (resume && String(listed._id) !== String(resume.priority_id)) continue;
      let after = resume?.after ?? 0;
      resume = undefined;
      for (;;) {
        if (budget < SESSION_PAGE) {
          const at = { priority_id: listed._id as Id<"priorities">, after };
          if (args.auto) await again({ cursor, resume: at });
          return finish({ done: false, cursor, resume: at });
        }
        const sessions: Doc<"conversations">[] = await ctx.db.query("conversations").withIndex("by_priority", (q: any) => q.eq("priority_id", listed._id).gt("_creationTime", after)).take(SESSION_PAGE);
        budget -= sessions.length;
        counts.sessions_read += sessions.length;
        for (const conv of sessions) {
          const kept = await keeps(ctx, conv);
          if (kept) { counts[kept]++; continue; }
          if (!dryRun && counts.released >= RELEASE_BUDGET) {
            const at = { priority_id: listed._id as Id<"priorities">, after: conv._creationTime - 1 };
            if (args.auto) await again({ cursor, resume: at });
            return finish({ done: false, cursor, resume: at });
          }
          counts.released++;
          if (!dryRun) await move(conv, undefined);
        }
        if (sessions.length < SESSION_PAGE) break;
        after = sessions[sessions.length - 1]._creationTime;
      }
      // A milestone ref naming a session that goes (resolved as readers resolve it: the owner's own, oldest first) goes too,
      // or the milestone keeps showing it as linked (priorityRead stepReach).
      const p: Doc<"priorities"> | null = await ctx.db.get(listed._id);
      if (p) {
        const steps = p.steps ?? [];
        const named = new Map<string, boolean>();
        for (const s of steps) for (const r of s.refs) {
          if (r.kind !== "session" || named.has(r.id)) continue;
          const conv: Doc<"conversations"> | null = await findConversationByAnyRefWhere(ctx, r.id, (c: Doc<"conversations">) => String(c.user_id) === String(p.user_id), (c: Doc<"conversations">) => c._creationTime);
          named.set(r.id, !!conv && !(await keeps(ctx, conv)));
        }
        const dropped = steps.reduce((n, s) => n + s.refs.filter((r) => r.kind === "session" && named.get(r.id)).length, 0);
        if (dropped) {
          counts.refs_dropped += dropped;
          if (!dryRun) await ctx.db.patch(p._id, { steps: steps.map((s) => ({ ...s, refs: s.refs.filter((r) => !(r.kind === "session" && named.get(r.id))) })), updated_at: Date.now() });
        }
      }
      counts.priorities++;
    }
    if (args.auto && !page.isDone) await again({ cursor: page.continueCursor });
    return finish({ done: page.isDone, cursor: page.continueCursor });
  },
});
