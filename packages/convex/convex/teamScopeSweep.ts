import { v } from "convex/values";
import { internalMutation, internalAction } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { computeWorkspaceKey, linkedConversationId } from "./lib/access";
import { pageWorkspace } from "./lib/pageWorkspace";

// Workspace reconciler + backfill for the stored ACCESS key on work items.
//
// Every task/plan/doc/project carries `workspace` ("team:<id>" | "user:<id>"),
// written at create and rewritten by recomputeWorkspaceForConversation when a
// linked conversation's visibility changes. A stored value can only go stale
// if that propagation misses a row, so this sweep is the proof: it recomputes
// the key from today's rules (linked conversation's team visibility, else the
// raw team tag, else personal to the row's OWNER) and reports every row whose
// stored key disagrees. With apply it writes the recomputed key — which is
// also the one-time backfill for rows minted before the field existed.
//
//   packages/convex/run.sh teamScopeSweep:sweep '{}'                 # report only
//   packages/convex/run.sh teamScopeSweep:sweep '{"apply": true}'    # backfill / repair
//
// Published pages (artifacts) carry a stored copy of their workspace too
// (lib/pageWorkspace.ts), derived from the task or plan they are evidence for,
// else their session; they sweep after tasks and plans, whose keys they
// follow. `tables` limits a run to some tables:
//
//   packages/convex/run.sh teamScopeSweep:sweep '{"tables": ["artifacts"]}'
//
// The reconciler NEVER touches team_id: that is routing, and a mismatch
// between team_id and workspace is the legitimate "routed to team T, readable
// only by the owner" state, not drift.

const TABLES = ["tasks", "plans", "docs", "projects", "artifacts"] as const;
const tableValidator = v.union(v.literal("tasks"), v.literal("plans"), v.literal("docs"), v.literal("projects"), v.literal("artifacts"));

export const sweepPage = internalMutation({
  args: {
    table: tableValidator,
    cursor: v.optional(v.string()),
    apply: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const page = await ctx.db.query(args.table as any).paginate({
      cursor: (args.cursor || null) as any,
      numItems: 200,
    });

    const convCache = new Map<string, any>();
    const convOf = async (id: string | undefined) => {
      if (!id) return null;
      if (!convCache.has(id)) convCache.set(id, await ctx.db.get(id as any));
      return convCache.get(id) ?? null;
    };

    const findings: any[] = [];
    let missing = 0;
    let stale = 0;
    const movedTasks: Id<"tasks">[] = [];
    for (const row of page.page as any[]) {
      const conv = args.table === "artifacts" ? null : await convOf(linkedConversationId(row));
      const expected = args.table === "artifacts" ? await pageWorkspace(ctx, row, convCache) : computeWorkspaceKey(row, conv);
      const stored = typeof row.workspace === "string" && row.workspace ? row.workspace : undefined;
      if (stored === expected) continue;
      if (stored) stale++; else missing++;
      if (stored) {
        findings.push({
          table: args.table,
          short_id: row.short_id || row.slug || String(row._id),
          title: row.title,
          stored,
          expected,
          reason: args.table === "artifacts" ? "page's task, plan or session" : conv ? "linked conversation visibility" : "raw team tag / owner",
        });
      }
      if (args.apply) {
        await ctx.db.patch(row._id, { workspace: expected });
        if (args.table === "tasks") movedTasks.push(row._id);
      }
    }
    // A task whose key moved may sit on a dependency edge or parent link into
    // its old workspace, which readiness cannot read across (as in
    // recomputeWorkspaceForConversation).
    if (movedTasks.length) await ctx.scheduler.runAfter(0, internal.taskLinks.cutCrossedEdges, { task_ids: movedTasks });

    return {
      findings,
      missing,
      stale,
      cursor: page.continueCursor,
      isDone: page.isDone,
      scanned: page.page.length,
    };
  },
});

export const sweep = internalAction({
  args: { apply: v.optional(v.boolean()), tables: v.optional(v.array(tableValidator)) },
  handler: async (ctx, args) => {
    const findings: any[] = [];
    let scanned = 0;
    let missing = 0;
    let stale = 0;
    for (const table of TABLES.filter((t) => !args.tables || args.tables.includes(t))) {
      let cursor: string | undefined;
      for (;;) {
        const res: any = await ctx.runMutation(internal.teamScopeSweep.sweepPage, {
          table,
          cursor,
          apply: args.apply,
        });
        findings.push(...res.findings);
        scanned += res.scanned;
        missing += res.missing;
        stale += res.stale;
        if (res.isDone) break;
        cursor = res.cursor;
      }
    }
    return { scanned, missing, stale, applied: !!args.apply, findings };
  },
});
