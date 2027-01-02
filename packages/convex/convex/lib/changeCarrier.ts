// A carrier: the task a run of a change rides on when its flow needs a task and it has none (docs/architecture/changes.md
// CH8). It is never its change's task; `carrier_of` on it names the change, and it ends with it. It is bookkeeping
// (`ephemeral`, task-graph.md TG9), which is what keeps it out of lists and counts, and quiet but for a card that waits on a person.
import type { Doc } from "../_generated/dataModel";
import { nextShortId } from "../counters";
import { parseWorkspaceKey } from "./accessKeys";

type Ctx = { db: any };
type Change = Pick<Doc<"code_changes">, "_id" | "short_id" | "user_id" | "workspace">;

/** The change's carrier: the open one it has, else a new one in its workspace, named for it and linked to no session. */
export async function carrierFor(ctx: Ctx, change: Change, now: number): Promise<Doc<"tasks">> {
  const had: Doc<"tasks">[] = await ctx.db.query("tasks").withIndex("by_carrier_of", (q: any) => q.eq("carrier_of", change._id)).collect();
  const open = had.find((t) => t.status !== "done" && t.status !== "dropped");
  if (open) return open;
  const ws = parseWorkspaceKey(change.workspace);
  const id = await ctx.db.insert("tasks", {
    user_id: change.user_id, workspace: change.workspace, ...(ws?.type === "team" ? { team_id: ws.teamId } : {}), carrier_of: change._id,
    short_id: await nextShortId(ctx.db, "ct"), title: `Run of ${change.short_id}`, description: "", task_type: "chore", status: "open", priority: "medium",
    source: "agent", ephemeral: true, attempt_count: 0, created_at: now, updated_at: now,
  });
  return (await ctx.db.get(id))!;
}
