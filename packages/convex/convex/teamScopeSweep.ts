import { v } from "convex/values";
import { internalMutation, internalAction } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { currentWorkspaceKey, linkedConversationId, resolveWorkspaceKey, rewriteWorkspaceKey, tasksMoved } from "./lib/access";
import { planDocRepair } from "./lib/planDoc";
import { pageWorkspace } from "./lib/pageWorkspace";

// Workspace reconciler + backfill for the stored ACCESS key on work items.
//
// Every task/plan/doc/project carries `workspace` ("team:<id>" | "user:<id>"),
// written at create and rewritten by recomputeWorkspaceForConversation when a
// linked conversation's visibility changes. A stored value can only go stale
// if that propagation misses a row, so this sweep is the proof: it recomputes
// the key from today's rules (linked conversation's team visibility, else the
// raw team tag, else personal to the row's OWNER; a doc that only lists a
// session keeps its own, currentWorkspaceKey) and reports every row whose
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
      if (row.carrier_of) continue; // in its change's workspace, which never moves (changes.md CH8)
      const conv = args.table === "artifacts" ? null : await convOf(linkedConversationId(row));
      const expected = args.table === "artifacts" ? await pageWorkspace(ctx, row, convCache) : currentWorkspaceKey(row, conv);
      // A document limited to its owner is no drift, and the key kept for its return is what its people had:
      // correcting that here could open it wider than it was.
      if (row.owner_limit) continue;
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
        await rewriteWorkspaceKey(ctx, args.table, row, expected);
        if (args.table === "tasks") movedTasks.push(row._id);
      }
    }
    await tasksMoved(ctx, movedTasks);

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

/**
 * Backfill: the docs of plans made from a session before a plan's doc took that
 * session (lib/planDoc.ts planDocRepair). Counts only, unless `apply`; the key
 * a doc loses is kept for its owner. Idempotent: a doc in line is passed over.
 *
 *   packages/convex/run.sh teamScopeSweep:planDocs '{}'                 # count
 *   packages/convex/run.sh teamScopeSweep:planDocs '{"apply": true}'    # repair
 */
export const planDocsPage = internalMutation({
  args: { cursor: v.optional(v.string()), apply: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("plans").paginate({ cursor: args.cursor ?? null, numItems: 25 });
    let toOwner = 0;
    let linked = 0;
    for (const plan of page.page) {
      const doc = plan.doc_id && plan.created_from_conversation_id ? await ctx.db.get(plan.doc_id) : null;
      const repair = doc && await planDocRepair(ctx, plan, doc);
      if (!doc || !repair) continue;
      const { workspace, ...links } = repair;
      const held = await resolveWorkspaceKey(ctx, doc);
      if (held !== workspace) toOwner++; else linked++;
      if (!args.apply) continue;
      await rewriteWorkspaceKey(ctx, "docs", doc, workspace, held);
      await ctx.db.patch(doc._id, links);
    }
    return { scanned: page.page.length, toOwner, linked, cursor: page.continueCursor, isDone: page.isDone };
  },
});

export const planDocs = internalAction({
  args: { apply: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const total = { scanned: 0, toOwner: 0, linked: 0, applied: !!args.apply };
    for (let cursor: string | undefined; ; ) {
      const res: any = await ctx.runMutation(internal.teamScopeSweep.planDocsPage, { cursor, apply: args.apply });
      total.scanned += res.scanned;
      total.toOwner += res.toOwner;
      total.linked += res.linked;
      if (res.isDone) return total;
      cursor = res.cursor;
    }
  },
});
