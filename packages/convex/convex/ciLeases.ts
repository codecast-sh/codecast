// Who runs our own CI for a commit (ct-103161). Every host in a repository's CI pool runs the same daemon duty: it
// watches the repository's main, enqueues each new first-parent commit, and claims one at a time here. A claim is a
// single mutation, so two hosts asking for the same sha at once cannot both win: Convex runs mutations serializably.
// The holder's run heartbeats every 30 seconds; a lease whose heartbeat is older than LEASE_TTL_MS is dead (its host
// stopped, crashed or lost its network) and the next claim takes it over. A finished lease is never run again
// unless asked (`again`). Queued rows are the pool's demand: the pool controller wakes a host while any is waiting.

import { v } from "convex/values";
import { mutation, query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUserOrToken } from "./lib/auth";
import { teamKey } from "./deployTargetsCi";
import { routedTeamFor } from "./ciVerdicts";

/** A lease not heartbeated for this long is its dead host's no longer: the next claim takes it over. */
export const LEASE_TTL_MS = 2 * 60_000;

const lane = v.union(v.literal("linux"), v.literal("darwin"));
const event = v.union(v.literal("push"), v.literal("pull_request"));
const auth = { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")) };
const key = { repository: v.string(), sha: v.string(), lane };

const SHA = /^[0-9a-f]{40}$/;
function sha40(s: string): string {
  const x = s.toLowerCase();
  if (!SHA.test(x)) throw new Error(`"${s}" is not a full 40-character commit sha.`);
  return x;
}

/** The lease's team, for a member of the team GitHub routes the repository to (as for its CI verdicts). */
async function teamOf(ctx: any, args: { api_token?: string; team_id?: Id<"teams">; repository: string }) {
  const userId = await requireUserOrToken(ctx, args.api_token);
  return routedTeamFor(ctx, userId, args.repository, args.team_id);
}

async function leaseAt(ctx: any, team: Id<"teams">, repository: string, sha: string, l: "linux" | "darwin"): Promise<Doc<"ci_leases"> | null> {
  const rows: Doc<"ci_leases">[] = await ctx.db.query("ci_leases").withIndex("by_repository_sha_lane", (q: any) => q.eq("repository", repository).eq("sha", sha).eq("lane", l)).take(10);
  return rows.find((r) => r.workspace === teamKey(team)) ?? null;
}

/** Whether a running lease's holder is gone. */
export const leaseExpired = (row: Pick<Doc<"ci_leases">, "status" | "heartbeat_at">, now: number) => row.status === "running" && (row.heartbeat_at ?? 0) < now - LEASE_TTL_MS;

const view = (r: Doc<"ci_leases">, now: number) => ({
  id: r._id, repository: r.repository, sha: r.sha, lane: r.lane, event: r.event, landing: r.landing ?? null, before: r.before ?? null,
  status: r.status, host: r.host ?? null, run_id: r.run_id ?? null, attempts: r.attempts, heartbeat_at: r.heartbeat_at ?? null,
  expired: leaseExpired(r, now), conclusion: r.conclusion ?? null, queued_at: r.queued_at, taken_from: r.taken_from ?? null,
});

/** Commits a watcher saw land on main, queued for the pool unless already known. Returns how many were new. */
export const enqueue = mutation({
  args: { ...auth, repository: v.string(), lane, commits: v.array(v.object({ sha: v.string(), before: v.optional(v.string()) })), event: v.optional(event), landing: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const { team, repository } = await teamOf(ctx, args);
    if (args.commits.length > 100) throw new Error("Enqueue at most 100 commits at once.");
    const now = Date.now();
    let added = 0;
    for (const c of args.commits) {
      const sha = sha40(c.sha);
      if (await leaseAt(ctx, team, repository, sha, args.lane)) continue;
      await ctx.db.insert("ci_leases", {
        workspace: teamKey(team), team_id: team, repository, sha, lane: args.lane, event: args.event ?? "push",
        ...(args.landing ? { landing: args.landing } : {}), ...(c.before ? { before: sha40(c.before) } : {}),
        status: "queued", attempts: 0, queued_at: now, updated_at: now,
      });
      added++;
    }
    return { added };
  },
});

/**
 * Claim a sha for this host's run: a sha nobody holds (no row, or queued) is taken; a running lease whose heartbeat
 * is older than LEASE_TTL_MS is taken over; a live lease or a finished one is refused, with who holds it.
 */
export const claim = mutation({
  args: { ...auth, ...key, host: v.string(), run_id: v.string(), event: v.optional(event), before: v.optional(v.string()), landing: v.optional(v.string()), again: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const { team, repository } = await teamOf(ctx, args);
    const sha = sha40(args.sha);
    const now = Date.now();
    const row = await leaseAt(ctx, team, repository, sha, args.lane);
    const holder = { status: "running" as const, host: args.host, run_id: args.run_id, claimed_at: now, heartbeat_at: now, updated_at: now };
    if (!row) {
      const id = await ctx.db.insert("ci_leases", {
        workspace: teamKey(team), team_id: team, repository, sha, lane: args.lane, event: args.event ?? "push",
        ...(args.landing ? { landing: args.landing } : {}), ...(args.before ? { before: sha40(args.before) } : {}),
        ...holder, attempts: 1, queued_at: now,
      });
      return { claimed: true as const, lease: view((await ctx.db.get(id))!, now) };
    }
    if (row.status === "running" && !leaseExpired(row, now)) {
      if (row.host === args.host && row.run_id === args.run_id) return { claimed: true as const, lease: view(row, now) };
      return { claimed: false as const, reason: "held" as const, lease: view(row, now) };
    }
    if (row.status === "done" && !args.again) return { claimed: false as const, reason: "done" as const, lease: view(row, now) };
    const takeover = row.status === "running" ? { taken_from: { host: row.host ?? "?", ...(row.run_id ? { run_id: row.run_id } : {}), heartbeat_at: row.heartbeat_at ?? 0 } } : {};
    await ctx.db.patch(row._id, { ...holder, ...takeover, attempts: row.attempts + 1, conclusion: undefined, ...(args.before && !row.before ? { before: sha40(args.before) } : {}) });
    return { claimed: true as const, lease: view((await ctx.db.get(row._id))!, now), ...(row.status === "running" ? { took_over: row.host ?? "?" } : {}) };
  },
});

/** The holder's run is alive. `held: false` means another host took the sha over: the run should stop. */
export const heartbeat = mutation({
  args: { ...auth, ...key, host: v.string(), run_id: v.string() },
  handler: async (ctx, args) => {
    const { team, repository } = await teamOf(ctx, args);
    const row = await leaseAt(ctx, team, repository, sha40(args.sha), args.lane);
    if (!row || row.status !== "running" || row.host !== args.host || row.run_id !== args.run_id) return { held: false, holder: row?.host ?? null };
    const now = Date.now();
    await ctx.db.patch(row._id, { heartbeat_at: now, updated_at: now });
    return { held: true, holder: row.host };
  },
});

/** The holder's run ended: the lease is done with its conclusion (success, failure, infra, or not_triggered). */
export const finish = mutation({
  args: { ...auth, ...key, host: v.string(), run_id: v.string(), conclusion: v.string() },
  handler: async (ctx, args) => {
    const { team, repository } = await teamOf(ctx, args);
    const row = await leaseAt(ctx, team, repository, sha40(args.sha), args.lane);
    if (!row || row.host !== args.host || row.run_id !== args.run_id) return { finished: false, holder: row?.host ?? null };
    const now = Date.now();
    await ctx.db.patch(row._id, { status: "done", conclusion: args.conclusion, heartbeat_at: now, updated_at: now });
    return { finished: true, holder: row.host };
  },
});

/** The holder gives the sha back unrun (its host is shutting down): queued again for the next host. */
export const release = mutation({
  args: { ...auth, ...key, host: v.string(), run_id: v.string() },
  handler: async (ctx, args) => {
    const { team, repository } = await teamOf(ctx, args);
    const row = await leaseAt(ctx, team, repository, sha40(args.sha), args.lane);
    if (!row || row.status !== "running" || row.host !== args.host || row.run_id !== args.run_id) return { released: false };
    await ctx.db.patch(row._id, { status: "queued", host: undefined, run_id: undefined, heartbeat_at: undefined, updated_at: Date.now() });
    return { released: true };
  },
});

/** What waits for a host on a lane, oldest first: queued shas, and running ones whose holder stopped heartbeating. */
export const pending = query({
  args: { ...auth, repository: v.string(), lane, limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const { team, repository } = await teamOf(ctx, args);
    const now = Date.now();
    const limit = Math.min(args.limit ?? 50, 200);
    const mine = (r: Doc<"ci_leases">) => r.workspace === teamKey(team);
    const queued: Doc<"ci_leases">[] = await ctx.db.query("ci_leases").withIndex("by_repository_lane_status", (q: any) => q.eq("repository", repository).eq("lane", args.lane).eq("status", "queued")).take(limit * 2);
    const running: Doc<"ci_leases">[] = await ctx.db.query("ci_leases").withIndex("by_repository_lane_status", (q: any) => q.eq("repository", repository).eq("lane", args.lane).eq("status", "running")).take(200);
    const rows = [...queued.filter(mine), ...running.filter((r) => mine(r) && leaseExpired(r, now))].sort((a, b) => a.queued_at - b.queued_at).slice(0, limit);
    return { repository, lane: args.lane, leases: rows.map((r) => view(r, now)), running: running.filter((r) => mine(r) && !leaseExpired(r, now)).map((r) => view(r, now)) };
  },
});
