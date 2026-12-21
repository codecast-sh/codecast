// What an agent reads about the parks on an open decision (`cast decide ls`/`show`): who set it aside, until when or
// what, and why, so it does not ask again. A park is checked against its parker only, so each reader sees the thing it
// waits on only when they may read that thing too.
import type { Doc, Id } from "../_generated/dataModel";
import type { ParkedOn } from "@codecast/shared/contracts/decisionPark";
import { canAccessPlan, canAccessTask } from "./access";
import { userMayRead } from "./decisionAccess";
import { decisionParks } from "./decisionInbox";

type Ctx = { db: any };

/** Whether `readerId` may read the thing a park waits on. A park is checked against its parker only, so another reader
 *  of the decision sees what it waits on only when that task, plan or decision is theirs to read too. */
async function parkTargetReadable(ctx: Ctx, readerId: Id<"users">, on: ParkedOn): Promise<boolean> {
  const table = on.kind === "task" ? "tasks" : on.kind === "plan" ? "plans" : "session_decisions";
  const id = ctx.db.normalizeId(table, on.id);
  const row: any = id ? await ctx.db.get(id) : null;
  if (!row) return false;
  if (on.kind === "task") return canAccessTask(ctx as any, readerId, row);
  if (on.kind === "plan") return canAccessPlan(ctx as any, readerId, row);
  return userMayRead(ctx, readerId, row);
}

/** Each row as the CLI shows it, an open one with the parks people put on it (`parks`, lib/decisionInbox decisionParks):
 *  who parked it and why, and what it waits on only when the reader may read that thing. */
export async function withParks<Row extends Doc<"session_decisions">, T extends object>(ctx: Ctx, readerId: Id<"users">, rows: Row[], shape: (r: Row) => T): Promise<Array<T & { parks?: Awaited<ReturnType<typeof decisionParks>> }>> {
  const now = Date.now();
  const out = [];
  for (const r of rows) {
    const parks = r.status === "pending" ? await decisionParks(ctx, r._id, now) : [];
    for (const p of parks) if (p.on && !(await parkTargetReadable(ctx, readerId, p.on))) delete p.on;
    out.push(parks.length ? { ...shape(r), parks } : shape(r));
  }
  return out;
}
