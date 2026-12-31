// Which machines may speak for a repository's CI (`cast ci runners`; the rule is lib/ciRunner.ts). Off, any machine of a
// team admin may. On, only the pool's machines: those reserved "ci: <owner/name>" and those added here by device id.
import { v } from "convex/values";
import { mutation, query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUserOrToken } from "./lib/auth";
import { teamFor, routedTeamFor } from "./ciVerdicts";
import { teamKey } from "./deployTargetsCi";
import { poolOf, runnerRefusal, type RunnerCaller } from "./lib/ciRunner";
import { ownDevice } from "./lib/ownDevice";
import { isTeamAdmin } from "./privacy";

/** A machine that spoke for the CI this recently is one turning the list on must not lock out. */
export const SPOKE_MS = 7 * 24 * 60 * 60_000;

type Spoke = { host: string; user_id: Id<"users"> | null; device_id: string | null; at: number };

/** Each machine that lately recorded a verdict or claimed a run, newest first, as its token named it. */
async function spokeLately(ctx: any, team: Id<"teams">, repository: string, now: number): Promise<Spoke[]> {
  const rows: Doc<"commit_ci">[] = await ctx.db.query("commit_ci")
    .withIndex("by_repository_updated", (q: any) => q.eq("repository", repository).gte("updated_at", now - SPOKE_MS)).order("desc").take(200);
  const leases: Doc<"ci_leases">[] = [];
  for (const lane of ["linux", "darwin"] as const) for (const status of ["running", "done"] as const) {
    leases.push(...(await ctx.db.query("ci_leases").withIndex("by_repository_lane_status", (q: any) => q.eq("repository", repository).eq("lane", lane).eq("status", status).gte("queued_at", now - SPOKE_MS)).order("desc").take(200)));
  }
  const all = [
    ...rows.filter((r) => r.kind === "runner").map((r) => ({ workspace: r.workspace, host: r.host, by: r.recorded_by as RunnerCaller | undefined, at: r.updated_at })),
    // A lease finished with no holder (superseded, adopted) was claimed by nobody.
    ...leases.filter((l) => l.claimed_at).map((l) => ({ workspace: l.workspace, host: l.host, by: l.claimed_by as RunnerCaller | undefined, at: l.claimed_at! })),
  ].filter((r) => r.workspace === teamKey(team)).sort((a, b) => b.at - a.at);
  const seen = new Map<string, Spoke>();
  for (const r of all) {
    const key = `${r.host ?? "?"}|${r.by?.user_id ?? ""}|${r.by?.device_id ?? ""}`;
    if (!seen.has(key)) seen.set(key, { host: r.host ?? "?", user_id: r.by?.user_id ?? null, device_id: r.by?.device_id ?? null, at: r.at });
  }
  // A host's writes from before callers were kept say nothing once a later one names its machine.
  return [...seen.values()].filter((s) => s.user_id || ![...seen.values()].some((o) => o.host === s.host && o.user_id && o.at >= s.at));
}

async function described(ctx: any, team: Id<"teams">, repository: string, runners: NonNullable<Doc<"ci_pools">["runners"]>, now: number) {
  const out = [];
  for (const s of await spokeLately(ctx, team, repository, now)) {
    const refused = s.user_id
      ? await runnerRefusal(ctx, { user_id: s.user_id, ...(s.device_id ? { device_id: s.device_id } : {}) }, team, repository, { runners })
      : "it last wrote before codecast kept which machine writes";
    out.push({ host: s.host, device_id: s.device_id, at: s.at, counts: !refused, refused });
  }
  return out;
}

/** The list, whether it is on, and every machine that spoke for the CI lately with whether it counts under the list. */
export const list = query({
  args: { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")), repository: v.string() },
  handler: async (ctx, args) => {
    const { team, repository } = await teamFor(ctx, args);
    const pool = await poolOf(ctx, team, repository);
    return {
      repository, pool: !!pool, on: !!pool?.runners,
      runners: (pool?.runners ?? []).map((r) => ({ device_id: r.device_id, at: r.at })),
      spoke: await described(ctx, team, repository, pool?.runners ?? [], Date.now()),
    };
  },
});

/**
 * Turn the list on or off, and add or remove machines of the caller's by device id (`cast machines`). Turning it on, or
 * taking a machine off it, is refused while it would silence a machine that spoke for the CI lately, unless `force`: a
 * pool whose verdicts are refused holds every landing.
 */
export const set = mutation({
  args: {
    api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")), repository: v.string(),
    on: v.optional(v.boolean()), add: v.optional(v.array(v.string())), remove: v.optional(v.array(v.string())), force: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    const { team, repository } = await routedTeamFor(ctx, userId, args.repository, args.team_id);
    if (!(await isTeamAdmin(ctx, userId, team))) throw new Error(`Only an admin of ${repository}'s team names its CI machines.`);
    const pool = await poolOf(ctx, team, repository);
    if (!pool) throw new Error(`${repository} has no CI pool.`);
    const now = Date.now();
    if (args.on === false) {
      await ctx.db.patch(pool._id, { runners: undefined, updated_at: now });
      return { repository, on: false, runners: 0 };
    }
    if (!pool.runners && args.on !== true) throw new Error(`${repository}'s list is off: turn it on with the machines it starts from.`);
    const runners = (pool.runners ?? []).filter((r) => !(args.remove ?? []).includes(r.device_id));
    for (const id of new Set(args.add ?? [])) {
      if (!(await ownDevice(ctx, userId, id))) throw new Error(`${id} is not a machine of yours (cast machines).`);
      if (!runners.some((r) => r.user_id === userId && r.device_id === id)) runners.push({ user_id: userId, device_id: id, at: now, by: userId });
    }
    if (!args.force) {
      const silenced = (await described(ctx, team, repository, runners, now)).filter((s) => !s.counts);
      if (silenced.length) throw new Error(`This would refuse machines that ran ${repository}'s CI in the last 7 days: ${silenced.map((s) => `${s.host} (${s.refused})`).join("; ")}`);
    }
    await ctx.db.patch(pool._id, { runners, updated_at: now });
    return { repository, on: true, runners: runners.length };
  },
});
