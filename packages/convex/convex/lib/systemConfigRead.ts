// Reads of the system_config table and the CLI floor built on them. A leaf: it
// imports only the team gate and the flags package, so a module that needs the
// floor (devices.ts) does not load systemConfig.ts and what its public functions
// pull in. systemConfig.ts re-exports these, so the old import path still works.
import { userTeams } from "./teamFeatureGuard";
import { isBelowMinimum } from "@platform/flags";
import type { Id } from "../_generated/dataModel";

export async function getSystemConfig(ctx: any, key: string): Promise<string | null> {
  const config = await ctx.db
    .query("system_config")
    .withIndex("by_key", (q: any) => q.eq("key", key))
    .unique();
  return config?.value ?? null;
}

/** system_config key: "off" stops the checks on the queue of scheduled jobs: the CI statuses posted again
 *  (ciStatus.takeDueMarks), the late GitHub deliveries worked off (lateWebhooks.late) and the lateness probe (jobLag.take). Absent or anything else = on. Written by
 *  systemConfig.setJobQueueChecks. */
export const JOB_QUEUE_CHECKS_KEY = "job_queue_checks";

export const jobQueueChecksOn = async (ctx: any): Promise<boolean> => (await getSystemConfig(ctx, JOB_QUEUE_CHECKS_KEY)) !== "off";

/** system_config key: "always" leaves the optional work out (lib/optionalWork), "never" keeps it however late jobs start.
 *  Absent or anything else = automatic, by the measured lateness. Written by systemConfig.setOptionalWorkSkip. */
export const OPTIONAL_WORK_KEY = "optional_work_skip";

export const VAULT_UNKNOWN_SESSION_KEY = "vault_unknown_session";

/**
 * What a Vault read gets that names a session none of the caller's: "mark" (also when unset) lets it through, marked in
 * the trail; "refuse" stops it. Triggers (tr-N) and machines (device ids) listed after "refuse" are still only marked.
 */
export async function refusesUnknownSession(ctx: any, from: { trigger?: string; device_id?: string }): Promise<boolean> {
  const [rule, ...spared] = ((await getSystemConfig(ctx, VAULT_UNKNOWN_SESSION_KEY)) ?? "mark").trim().split(/\s+/);
  return rule === "refuse" && !spared.some((s) => s === from.trigger || s === from.device_id);
}

/** The highest of the given floors; null when none is set. */
export function highestFloor(floors: Array<string | null | undefined>): string | null {
  return floors.reduce<string | null>((top, f) => (f && (!top || isBelowMinimum(top, f)) ? f : top), null);
}

/**
 * The CLI floor a user's machines are held to: the global min_cli_version
 * raised by the floor of every team they belong to. A team floor never lowers
 * the global one. Null when nothing is set.
 */
export async function effectiveMinCliVersion(ctx: any, userId: Id<"users"> | null | undefined): Promise<string | null> {
  const global = await getSystemConfig(ctx, "min_cli_version");
  if (!userId) return global;
  const teams = await userTeams(ctx, userId);
  return highestFloor([global, ...teams.map((t) => t?.min_cli_version)]);
}
