// Whose a machine is: the one ownership test every device-targeted write uses, and every reader that says whether such
// a write would be accepted (deployTargetsState's can_rollback). A leaf, so readers take it without startQueue's graph.
import type { Id } from "../_generated/dataModel";

/** The user's own device row by device id, or null. */
export async function ownDevice(ctx: { db: any }, userId: Id<"users">, deviceId: string) {
  return await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId))
    .first();
}

// A read-only pass (the live flow's view, liveFlows.liveFlowView) counts each
// machine's working runs, and each runner's own, once. Loads are keyed by seat
// and by the agents a flow needs, so leads seated in different folders of one
// checkout, and the view's own count beside its queue's, would each read every
// run on the same machines and every run's task again: Union's view read past
// the 100 MB a query may (Nov 22). A sweep plans through a pass, since its
// planning writes nothing, but starts its runs outside one: each start's check
// (orgLine slotStillFree) must count the runs started before it.
const passes = new WeakMap<object, Map<string, Promise<unknown>>>();

/** A ctx for one read-only pass: what readOnce reads through it is read once. A pass inside a pass is that same pass. */
export function readOnlyPass<C extends object>(ctx: C): C {
  if (passes.has(ctx)) return ctx;
  const pass = Object.create(ctx) as C;
  passes.set(pass, new Map());
  return pass;
}

/** `read`, once per read-only pass and key, and every time outside one. */
export function readOnce<T>(ctx: object, key: string, read: () => Promise<T>): Promise<T> {
  const memo = passes.get(ctx);
  if (!memo) return read();
  if (!memo.has(key)) memo.set(key, read());
  return memo.get(key) as Promise<T>;
}

/** A person's machines. Every lead's pool asks for its runner's, and for each teammate's: a device row is about 14 kB. */
export const devicesOf = (ctx: { db: any }, user: string): Promise<any[]> =>
  readOnce(ctx, `devices:${user}`, () => ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", user)).collect());
