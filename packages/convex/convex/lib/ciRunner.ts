// Who may speak for a repository's CI: record a verdict, or register the pool, queue, claim, beat and finish its runs
// (ciVerdicts.ts, ciLeases.ts). Deploys, the CLI release and Land act on what these say, so a team seat is not enough.
//
//  - The caller is an admin of the team GitHub routes the repository to: every pool host runs as one.
//  - Once the pool names its machines (`cast ci runners --on`), the caller's token is also bound to one of them: a
//    device an admin added, or one of the caller's own reserved "ci: <owner/name> ..." (what ci-pool-hosts.sh register
//    sets, so a new pool host counts with no further step). The device is the one the server bound the token to at its
//    mint, never one the request names.
import type { Doc, Id } from "../_generated/dataModel";
import { deviceTokenCaller } from "../apiTokens";
import { isTeamAdmin } from "../privacy";
import { normalizeRepository } from "./gitRefs";
import { ownDevice } from "./ownDevice";
import { teamKey } from "./repoTeam";

export type RunnerCaller = { user_id: Id<"users">; device_id?: string };

export async function poolOf(ctx: any, team: Id<"teams">, repository: string): Promise<Doc<"ci_pools"> | null> {
  const rows: Doc<"ci_pools">[] = await ctx.db.query("ci_pools").withIndex("by_repository", (q: any) => q.eq("repository", repository)).take(10);
  return rows.find((r) => r.workspace === teamKey(team)) ?? null;
}

/** Whether a machine's reservation says it is this repository's CI pool host ("ci: owner/name pool"). */
export function reservedForCiOf(reservedFor: string | null | undefined, repository: string): boolean {
  const named = /^ci:\s*([^\s/]+\/[^\s/]+)(?:\s|$)/i.exec(reservedFor?.trim() ?? "")?.[1];
  return !!named && normalizeRepository(named) === repository;
}

/** Why this caller may not speak for the repository's CI, or null when it may. */
export async function runnerRefusal(ctx: any, caller: RunnerCaller, team: Id<"teams">, repository: string, pool: Pick<Doc<"ci_pools">, "runners"> | null): Promise<string | null> {
  if (!(await isTeamAdmin(ctx, caller.user_id, team))) return `Only a machine of an admin of ${repository}'s team speaks for its CI: run it with --no-record to keep the verdict on this machine.`;
  if (!pool?.runners) return null;
  if (!caller.device_id) return `${repository} takes CI verdicts only from its CI machines, and this sign-in is not bound to a machine: run cast auth here.`;
  if (pool.runners.some((r) => r.user_id === caller.user_id && r.device_id === caller.device_id)) return null;
  const device = await ownDevice(ctx, caller.user_id, caller.device_id);
  if (reservedForCiOf(device?.reserved_for, repository)) return null;
  return `${repository} takes CI verdicts only from its CI machines, and ${device?.label ?? caller.device_id.slice(0, 8)} is not one (cast ci runners lists them).`;
}

/** The caller as its token proves it: a bound token names its machine, any other names none. */
export async function runnerCaller(ctx: any, userId: Id<"users">, apiToken: string | undefined): Promise<RunnerCaller> {
  const token = await deviceTokenCaller(ctx, apiToken);
  return { user_id: userId, ...(token && token.userId === userId && token.boundDeviceId ? { device_id: token.boundDeviceId } : {}) };
}

/** The caller, refused unless it may speak for the repository's CI. */
export async function requireRunner(ctx: any, userId: Id<"users">, apiToken: string | undefined, team: Id<"teams">, repository: string): Promise<RunnerCaller> {
  const caller = await runnerCaller(ctx, userId, apiToken);
  const refused = await runnerRefusal(ctx, caller, team, repository, await poolOf(ctx, team, repository));
  if (refused) throw new Error(refused);
  return caller;
}
