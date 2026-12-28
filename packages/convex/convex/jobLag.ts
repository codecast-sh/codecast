// How late the backend starts scheduled jobs. On Dec 28 2026 six commit statuses reached GitHub 26 minutes after they
// were scheduled, and nothing showed that jobs were waiting (ct-120859). Every two minutes this asks for one empty job
// and sends how long the last one took to start, or how long the one still waiting has waited, as the PostHog event
// `scheduled_job_lag`, which a metric watch reads. The probe is an action, like the posts it stands for, so it waits
// for a free action slot as they do.
//
// The cron measures from its own run, never through the queue it measures. When crons stand still too, or no action
// slot is free, no event arrives at all: a watch on it must read silence as late.
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import { captureServerEvent } from "./analytics";
import { skipsOptionalWork } from "./lib/optionalWork";
import { jobQueueChecksOn } from "./lib/systemConfigRead";

export type JobLag = { seconds: number; waiting: boolean };

const seconds = (ms: number) => Math.max(0, Math.round(ms / 1000));

/** The lag as it stands, asking for the next probe once the last one has started. Null on the first pass, and while the checks are switched off. */
export const take = internalMutation({
  args: {},
  handler: async (ctx): Promise<JobLag | null> => {
    if (!(await jobQueueChecksOn(ctx))) return null;
    const now = Date.now();
    const last = await ctx.db.query("job_probes").first();
    if (last && last.started_at === undefined) {
      const job = await ctx.db.system.get(last.job_id);
      if (job?.state.kind === "pending" || job?.state.kind === "inProgress") return { seconds: seconds(now - last.asked_at), waiting: true };
    }
    // A probe that failed or was canceled measured nothing: the next one does.
    const next = { job_id: await ctx.scheduler.runAfter(0, internal.jobLag.probe, { asked_at: now }), asked_at: now, started_at: undefined, last_ms: last?.started_at === undefined ? undefined : last.started_at - last.asked_at };
    if (last) await ctx.db.patch(last._id, next);
    else await ctx.db.insert("job_probes", next);
    return last?.started_at === undefined ? null : { seconds: seconds(last.started_at - last.asked_at), waiting: false };
  },
});

/** lib/optionalWork, asked by query so that no busy module loads it (entryClosure.test.ts). */
export const optionalWorkSkipped = internalQuery({ args: {}, handler: async (ctx): Promise<boolean> => skipsOptionalWork(ctx) });

export const probe = internalAction({
  args: { asked_at: v.number() },
  handler: async (ctx, args): Promise<null> => await ctx.runMutation(internal.jobLag.started, { asked_at: args.asked_at, started_at: Date.now() }),
});

export const started = internalMutation({
  args: { asked_at: v.number(), started_at: v.number() },
  handler: async (ctx, args): Promise<null> => {
    const row = await ctx.db.query("job_probes").first();
    if (row?.asked_at === args.asked_at) await ctx.db.patch(row._id, { started_at: args.started_at });
    return null;
  },
});

export const sample = internalAction({
  args: {},
  handler: async (ctx): Promise<JobLag | null> => {
    const lag: JobLag | null = await ctx.runMutation(internal.jobLag.take, {});
    if (lag) await captureServerEvent("scheduled_job_lag", lag);
    return lag;
  },
});
