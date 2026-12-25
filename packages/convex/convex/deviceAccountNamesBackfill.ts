// One-time backfill: a device_account_names row for every machine that reported accounts before the table existed. A
// machine writes its own row on its next heartbeat; one that is asleep or stopped never does, and the sessions it ran on
// a pooled account would read as on a removed one. A second run changes nothing. Run it after deploy.sh:
//   packages/convex/run.sh deviceAccountNamesBackfill:run '{}'                              (dry run, one page)
//   packages/convex/run.sh deviceAccountNamesBackfill:run '{"dryRun":false,"auto":true}'
// Pages are small because a heartbeat rewrites the rows it reads.
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import { setDeviceAccountNames } from "./lib/deviceAccountNames";

export const run = internalMutation({
  args: { dryRun: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())), numItems: v.optional(v.number()), auto: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 10;
    const page = await ctx.db.query("devices").paginate({ cursor: args.cursor ?? null, numItems });
    const counts = { machines: page.page.length, added: 0, changed: 0, removed: 0, same: 0, no_person: 0 };
    // A dry run asks the same question of a db that writes nothing.
    const db = dryRun ? { query: (t: any) => ctx.db.query(t), insert: async () => null, patch: async () => null, delete: async () => null } : ctx.db;
    for (const d of page.page) {
      // A deleted account's machines stay in `devices`: their logins are not copied anywhere new.
      if (!(await ctx.db.get(d.user_id))) { counts.no_person++; continue; }
      counts[await setDeviceAccountNames({ db }, d.user_id, d.device_id, d)]++;
    }
    if (args.auto && !page.isDone) await ctx.scheduler.runAfter(0, (internal as any).deviceAccountNamesBackfill.run, { dryRun, numItems, auto: true, cursor: page.continueCursor });
    return { dryRun, ...counts, done: page.isDone, cursor: page.continueCursor };
  },
});
