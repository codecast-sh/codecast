// One-time backfill: voice naming for every team (sd-7532, Ashot,
// 2026-12-21). `voice_speakers` was staff-only; it is now on by default, and
// this turns it on for every team that never chose. A team whose admin turned
// it off (a stored false) keeps it off. A second run changes nothing.
// Run it after deploy.sh:
//   packages/convex/run.sh voiceSpeakersBackfill:run '{}'                              (dry run, one page)
//   packages/convex/run.sh voiceSpeakersBackfill:run '{"dryRun":false,"auto":true}'
// Dry run by default; auto:true drains the table page by page.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";

export const run = internalMutation({
  args: { dryRun: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())), numItems: v.optional(v.number()), auto: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 100;
    const page = await ctx.db.query("teams").paginate({ cursor: args.cursor ?? null, numItems });
    const counts = { turned_on: 0, already_on: 0, kept_off: 0, teams: page.page.length };
    for (const team of page.page) {
      const current = (team.features ?? {}) as Record<string, boolean | undefined>;
      if (current.voice_speakers === true) { counts.already_on++; continue; }
      if (current.voice_speakers === false) { counts.kept_off++; continue; }
      counts.turned_on++;
      if (!dryRun) await ctx.db.patch(team._id, { features: { ...current, voice_speakers: true } as any });
    }
    if (args.auto && !page.isDone) await ctx.scheduler.runAfter(0, (internal as any).voiceSpeakersBackfill.run, { dryRun, numItems, auto: true, cursor: page.continueCursor });
    return { dryRun, ...counts, done: page.isDone, cursor: page.continueCursor };
  },
});
