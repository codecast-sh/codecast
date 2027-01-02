// A landing whose CI no pool host picks up says so (ct-117789). On Dec 23 Amazon took the pool's host away and had no
// spot capacity for another, the month's on-demand hours were spent, and codecast's landings stopped for 40 minutes
// with the reason only in the pool's log. Every minute (metrics.pollDue, so a dead pool controller is noticed too) the
// oldest waiting landing is read: once it has waited UNCLAIMED_ALERT_MS and no host is working its lane, @infra and
// @release are told once, and told once more when a host claims again.
//
// "Working" is a run with a live heartbeat, or one that ended under HANDOFF_MS ago: a landing in line behind it is
// waiting its turn. Replayed over the 33 hours to that outage, waiting 5 minutes alone alerts about 19 times, and with
// this rule 7: each a pool with no host at work.
//
// A repository that lands through a queue of its own reports it (ciClog.reportQueue), and its runner leaves requests
// outside that queue unserved on purpose. While the report is fresh only requests made since its oldest waiting change
// was approved count, and none do when nothing waits. A runner gone silent is judged by every request again.
//
// The same roles hear, by the same once-and-once-more rule, when no look at main (ciPool.ts watchMain) has worked for
// LOOK_ALERT_MS (ct-119290): with GitHub's own CI off, that look is all that catches a push whose webhook was lost.
import { internalMutation } from "./functions";
import type { Doc } from "./_generated/dataModel";
import { leaseExpired, queuedLandings, WAITING_READ } from "./lib/ciWaiting";
import { REPORT_STALE_MS } from "./ciClog";
import { CI_POOL_REPOSITORY, poolSettings, usageMonth, WATCH_COMMITS } from "./ciPool";
import { liveRoleByHandle } from "./lib/orgAccess";
import { tellRole } from "./pendingMessages";

export const UNCLAIMED_ALERT_MS = 5 * 60_000;
/**
 * About five looks in a row. A look that works again queues what the failed ones missed, unless more than WATCH_COMMITS
 * landed (then the tip alone), so a blip costs nothing and tells nobody.
 */
export const LOOK_ALERT_MS = 5 * 60_000;
/** A host takes its next run within about 30 seconds of the last one's end. */
export const HANDOFF_MS = 60_000;
/** The controller passes every minute (crons.ts); nothing recorded this long, with work waiting, means it is not passing. */
const PASS_STALE_MS = 3 * 60_000;
/** The lane the pool controller starts hosts for (ciPool.ts withLeaseDemand). */
const LANE = "linux" as const;
const TOLD = ["infra", "release"] as const;

const minutes = (ms: number) => { const n = Math.max(1, Math.round(ms / 60_000)); return `${n} minute${n === 1 ? "" : "s"}`; };
const hours = (n: number) => Math.round(n * 100) / 100;

/** Since when a waiting landing has had no host: its queueing, or when its last host died or gave it back. */
const waitingSince = (r: Doc<"ci_leases">) => (r.status === "running" ? r.heartbeat_at ?? r.queued_at : r.attempts ? r.updated_at : r.queued_at);

/** A landing by its commit and, when it is a plain branch name, its branch: text a member wrote, read by an agent. */
const named = (r: Doc<"ci_leases">) => `${r.sha.slice(0, 10)}${r.landing && /^[\w./-]{1,120}$/.test(r.landing) ? ` (${r.landing})` : ""}`;

/** Tell both roles; how many were reached. */
async function tell(ctx: any, pool: Doc<"ci_pools">, content: string, id: string): Promise<number> {
  let reached = 0;
  for (const handle of TOLD) {
    const role = await liveRoleByHandle(ctx, { team_id: pool.team_id }, handle);
    if (role && (await tellRole(ctx, role._id, { content, client_id: `${id}:${handle}` }))) reached++;
  }
  return reached;
}

async function alertText(ctx: any, pool: Doc<"ci_pools">, oldest: Doc<"ci_leases">, waiting: { count: number; more: boolean }, now: number): Promise<string> {
  const first = `No CI host has picked up a ${pool.repository} landing: ${named(oldest)}, asked for ${minutes(now - oldest.queued_at)} ago. ${waiting.more ? "At least " : ""}${waiting.count} landing${waiting.count === 1 ? "" : "s"} waiting, no run in progress, so nothing lands.`;
  const once = "This is said once; a note follows when a host claims again.";
  // Only codecast's own pool has a controller here that starts hosts, and hours to spend.
  if (pool.repository !== CI_POOL_REPOSITORY) return [first, `The last machine to register for it was ${pool.last_host}.`, once].join("\n");
  const month = usageMonth(now);
  const usage: Doc<"ci_pool_usage"> | null = await ctx.db.query("ci_pool_usage").withIndex("by_repository_month", (q: any) => q.eq("repository", pool.repository).eq("month", month)).first();
  const used = usage?.on_demand_seconds ?? 0;
  const last = pool.last_pass;
  const saw = last ? `${minutes(now - last.at)} ago: ${last.saw}` : null;
  const controller = last && now - last.at < PASS_STALE_MS
    ? `The pool controller's last pass, ${saw}`
    : `The pool controller passes every minute and records each pass while work waits, but has recorded none ${last ? `for ${minutes(now - last.at)}` : "yet"}: it is off, or stops before it can record${saw ? `. Its last, ${saw}` : ""}`;
  return [
    first,
    `${controller}.`,
    `On-demand hours in ${month}: ${hours(used / 3600)} used of ${poolSettings(process.env, used, month).onDemandHours} approved.`,
    once,
  ].join("\n");
}

/** Raise the pool's alert, clear it, or leave it as it stands. */
async function checkPool(ctx: any, pool: Doc<"ci_pools">, now: number): Promise<"raised" | "cleared" | null> {
  const mine = (r: Doc<"ci_leases">) => r.workspace === pool.workspace;
  const at = (status: "running" | "done", n: number): Promise<Doc<"ci_leases">[]> => ctx.db.query("ci_leases").withIndex("by_repository_lane_status", (q: any) => q.eq("repository", pool.repository).eq("lane", LANE).eq("status", status)).order("desc").take(n);
  const running = (await at("running", 200)).filter(mine);
  // A push that took its landing's verdict is born done with no claim: no host ran it.
  const ended = (await at("done", 50)).filter((r) => mine(r) && !!r.claimed_at);

  if (pool.unclaimed) {
    const { lease_id, told_at } = pool.unclaimed;
    const lease: Doc<"ci_leases"> | null = await ctx.db.get(lease_id);
    // The named request is read by itself too: claimed and given back, it is queued again.
    const claim = [...(lease ? [lease] : []), ...running, ...ended].filter((r) => (r.claimed_at ?? 0) > told_at).sort((a, b) => a.claimed_at! - b.claimed_at!)[0];
    if (!claim) return null;
    await ctx.db.patch(pool._id, { unclaimed: undefined });
    const host = claim.host ?? claim.taken_from?.host ?? "a host";
    await tell(ctx, pool, `CI hosts are claiming again for ${pool.repository}: ${host} took ${named(claim)}, ${minutes(claim.claimed_at! - told_at)} after the alert.`, `ci-claimed:${lease_id}:${told_at}`);
    return "cleared";
  }

  if (running.some((r) => !leaseExpired(r, now)) || ended.some((r) => now - r.updated_at < HANDOFF_MS)) return null;
  const queue = pool.queue && now - pool.queue.at < REPORT_STALE_MS ? pool.queue : null;
  if (queue && !queue.waiting) return null;
  const from = queue?.oldest_at;
  const queued = await queuedLandings(ctx, { workspace: pool.workspace, repository: pool.repository, lane: LANE }, WAITING_READ, from);
  const waiting = [...queued.rows, ...running].filter((r) => mine(r) && !!r.landing && waitingSince(r) >= (from ?? 0));
  const oldest = waiting.sort((a, b) => waitingSince(a) - waitingSince(b))[0];
  if (!oldest || now - waitingSince(oldest) < UNCLAIMED_ALERT_MS) return null;
  if (!(await tell(ctx, pool, await alertText(ctx, pool, oldest, { count: waiting.length, more: queued.more }, now), `ci-unclaimed:${oldest._id}:${now}`))) {
    // Not marked told, so the next minute tries again.
    console.error(`ci unclaimed: ${named(oldest)} has waited ${minutes(now - oldest.queued_at)} for a host, and neither @infra nor @release could be reached`);
    return null;
  }
  await ctx.db.patch(pool._id, { unclaimed: { lease_id: oldest._id, told_at: now } });
  return "raised";
}

const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * Raise, clear or leave the alert on the looks at main. It goes by the last look that worked, so looks that fail and
 * looks that never happen (the tick dead or switched off) both raise it.
 */
async function checkLook(ctx: any, pool: Doc<"ci_pools">, now: number): Promise<"raised" | "cleared" | null> {
  const look = pool.look;
  // Never recorded: count from here, so a tick that never records one still alerts.
  if (!look) {
    await ctx.db.patch(pool._id, { look: { from: now } });
    return null;
  }
  const { told, ...rest } = look;
  if (told) {
    if ((look.ok_at ?? 0) <= told.at) return null;
    const note = `The CI pool's look at ${pool.repository} ${pool.branch} works again, as of ${utc(look.ok_at!)}. None had worked since ${utc(told.since)}. If at most ${WATCH_COMMITS} commits landed in between, all of them are queued now. If more did, only the newest is, and an older one whose webhook was lost has no CI run: compare main's commits since then with the pool's runs.`;
    if (!(await tell(ctx, pool, note, `ci-look-ok:${pool._id}:${told.at}`))) {
      console.error(`ci look: ${pool.repository} is looked at again, and neither @infra nor @release could be reached`);
      return null;
    }
    await ctx.db.patch(pool._id, { look: rest });
    return "cleared";
  }

  const since = look.ok_at ?? look.from;
  if (now - since < LOOK_ALERT_MS) return null;
  const { error } = look;
  const why = error && now - error.at < PASS_STALE_MS
    ? `The last look, ${minutes(now - error.at)} ago, failed: ${error.text}`
    : `No look is being recorded at all, so the pool's every-minute tick (ciPool.ts) is off, or stops before it can record.${error ? ` The last one recorded, ${minutes(now - error.at)} ago, failed: ${error.text}` : ""}`;
  const text = [
    `The CI pool's once-a-minute look at ${pool.repository} ${pool.branch} has not worked for ${minutes(now - since)}, since ${utc(since)}.`,
    why,
    "Until it works, a push whose GitHub webhook is lost gets no CI run from the pool. Pushes whose webhook arrives are queued as usual.",
    "This is said once; a note follows when a look works again.",
  ].join("\n");
  if (!(await tell(ctx, pool, text, `ci-look:${pool._id}:${now}`))) {
    // Not marked told, so the next minute tries again.
    console.error(`ci look: no look at ${pool.repository} has worked since ${utc(since)}, and neither @infra nor @release could be reached`);
    return null;
  }
  await ctx.db.patch(pool._id, { look: { ...look, told: { at: now, since } } });
  return "raised";
}

/** Apart from `check`, so one alert failing never holds back the other. */
export const checkLooks = internalMutation({
  args: {},
  handler: async (ctx): Promise<Array<"raised" | "cleared" | null>> => {
    const now = Date.now();
    const pools = await ctx.db.query("ci_pools").withIndex("by_repository", (q) => q.eq("repository", CI_POOL_REPOSITORY)).take(10);
    const out: Array<"raised" | "cleared" | null> = [];
    for (const pool of pools) out.push(pool.team_id ? await checkLook(ctx, pool, now) : null);
    return out;
  },
});

export const check = internalMutation({
  args: {},
  handler: async (ctx): Promise<Array<"raised" | "cleared" | null>> => {
    const now = Date.now();
    const pools = await ctx.db.query("ci_pools").take(200);
    const out: Array<"raised" | "cleared" | null> = [];
    for (const pool of pools) out.push(pool.team_id ? await checkPool(ctx, pool, now) : null);
    return out;
  },
});
