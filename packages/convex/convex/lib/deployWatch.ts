import type { Doc } from "../_generated/dataModel";
import { carriedTasks } from "./carriedWork";

/**
 * A fix is in production only once its deploy is live, so its watch (LE12)
 * runs from then: each carried problem that shipped (done, or still in its
 * watch) is watched until `until`, never shortened, and only evidence from
 * after `live` reopens it (signals.ts watchReopens).
 */
export async function watchFromLive(ctx: any, d: Doc<"deploys">, live: number, until: number, only?: ReadonlySet<string>, dry = false): Promise<Array<{ task: string; watch_from: number | null; watch_until: number | null }>> {
  const moved: Array<{ task: string; watch_from: number | null; watch_until: number | null }> = [];
  for (const id of carriedTasks(d.carries)) {
    const task = await ctx.db.get(id);
    if (!task || task.status !== "done" || (only && !only.has(task.short_id))) continue;
    if ((task.watch_until ?? 0) >= until) continue;
    moved.push({ task: task.short_id, watch_from: task.watch_from ?? null, watch_until: task.watch_until ?? null });
    if (!dry) await ctx.db.patch(task._id, { watch_from: live, watch_until: until });
  }
  return moved;
}
