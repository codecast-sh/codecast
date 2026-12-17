// A published page's workspace, and the stored copy the gallery indexes.
// Leaf module (imports accessKeys only) so lib/access.ts and teamScopeSweep can
// restamp pages without joining the function modules' import graph.
import type { Doc, Id } from "../_generated/dataModel";
import { computeWorkspaceKey, resolveWorkspaceKey, type WorkspaceKey } from "./accessKeys";

type Ctx = { db: any };

/** A page's workspace: the task or plan it is evidence for, else the session
 *  that published it (team-visible session → its team), else its owner's
 *  personal space. `seen` caches docs already read (many pages share one
 *  session or task). This is the live rule; `artifacts.workspace` is a stored
 *  copy of it that only narrows which rows the gallery reads. */
export async function pageWorkspace(ctx: Ctx, row: Doc<"artifacts">, seen: Map<string, any> = new Map()): Promise<WorkspaceKey> {
  const read = async (id: string | undefined) => {
    if (!id) return null;
    if (!seen.has(id)) seen.set(id, await ctx.db.get(id as any));
    return seen.get(id) ?? null;
  };
  const bound = row.task_id ? await read(row.task_id) : row.plan_id ? await read(row.plan_id) : null;
  if (bound) return resolveWorkspaceKey(ctx, bound);
  const conv = await read(row.session_conversation_id);
  return computeWorkspaceKey({ user_id: row.user_id }, conv);
}

/** Rewrite the stored key of one page when it no longer matches the live rule. */
export async function stampPageWorkspace(ctx: Ctx, id: Id<"artifacts">, seen?: Map<string, any>): Promise<boolean> {
  const row = await ctx.db.get(id);
  if (!row) return false;
  const key = await pageWorkspace(ctx, row, seen);
  if (row.workspace === key) return false;
  await ctx.db.patch(id, { workspace: key });
  return true;
}

/** Restamp every page whose workspace follows this conversation, task or plan. */
export async function restampPagesLinkedTo(
  ctx: Ctx,
  links: { conversation?: Id<"conversations">; tasks?: Id<"tasks">[]; plans?: Id<"plans">[] },
): Promise<number> {
  const rows: Doc<"artifacts">[] = [];
  if (links.conversation) {
    rows.push(...(await ctx.db.query("artifacts").withIndex("by_session_conversation", (q: any) => q.eq("session_conversation_id", links.conversation)).collect()));
  }
  for (const t of links.tasks ?? []) rows.push(...(await ctx.db.query("artifacts").withIndex("by_task", (q: any) => q.eq("task_id", t)).collect()));
  for (const p of links.plans ?? []) rows.push(...(await ctx.db.query("artifacts").withIndex("by_plan", (q: any) => q.eq("plan_id", p)).collect()));
  const seen = new Map<string, any>();
  const done = new Set<string>();
  let n = 0;
  for (const row of rows) {
    if (done.has(String(row._id))) continue;
    done.add(String(row._id));
    if (await stampPageWorkspace(ctx, row._id, seen)) n++;
  }
  return n;
}
