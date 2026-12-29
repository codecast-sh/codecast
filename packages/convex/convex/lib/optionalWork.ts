// Work a person can do without for a while, left out while scheduled jobs start late (ct-120859): session insights, and
// a fresh title for a session that already has one. A session without a title still gets its first. The lateness is what
// jobLag.ts measured; when it is unknown, nothing is left out. Staff can decide it by hand (OPTIONAL_WORK_KEY).
import { getSystemConfig, jobQueueChecksOn, OPTIONAL_WORK_KEY } from "./systemConfigRead";

/** Scheduled jobs that start later than this are late. */
export const LATE_MS = 2 * 60_000;
/** A measurement older than this says nothing about now: jobLag.take replaces it every two minutes. */
export const LAG_STALE_MS = 6 * 60_000;

/** How late scheduled jobs start, in ms, or null when nothing measured it. */
export async function jobLagMs(ctx: { db: any }): Promise<number | null> {
  if (!(await jobQueueChecksOn(ctx))) return null;
  const probe = await ctx.db.query("job_probes").first();
  if (!probe) return null;
  const now = Date.now();
  if (probe.started_at !== undefined) return now - probe.started_at > LAG_STALE_MS ? null : probe.started_at - probe.asked_at;
  const job = await ctx.db.system.get(probe.job_id);
  if (job?.state.kind !== "pending" && job?.state.kind !== "inProgress") return null;
  // Its wait so far says little while it is young: until it starts, the probe before it still counts.
  return Math.max(now - probe.asked_at, probe.last_ms ?? 0);
}

/** Whether to leave optional work out now. */
export async function skipsOptionalWork(ctx: { db: any }): Promise<boolean> {
  const choice = await getSystemConfig(ctx, OPTIONAL_WORK_KEY);
  if (choice === "always" || choice === "never") return choice === "always";
  const lag = await jobLagMs(ctx);
  return lag !== null && lag > LATE_MS;
}
