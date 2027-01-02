// Codecast's CI pool (plan pl-1157): the Linux hosts in codecast's AWS account tagged codecast-role=ci-pool
// (scripts/ci/ci-pool-hosts.sh builds them). This cron wakes one when CI work waits and no awake host is free, and
// stops a host once it has done nothing for the idle window. Spot hosts are tried first; an on-demand host is the
// fallback when every spot host refuses to start (no capacity, or its spot request still settling after a stop).
//
// Settings (Convex env): CI_POOL_IDLE_MINUTES, the idle window (default 5: a stopped host is ready again ~21s after
// a start, and on main's push pattern each idle minute costs about $5 a month per host, while only 18% of pushes
// come within 5 minutes of the last); CI_POOL_ON_DEMAND_HOURS, the on-demand hours a calendar month may use (default
// 40, $142 at $3.55/h; a month in MONTH_ON_DEMAND_HOURS has its own). Every tick adds the on-demand hosts' awake
// time to ci_pool_usage; once the month's hours are spent no on-demand host starts and an idle one stops at once, so CI waits for spot instead. An on-demand host
// stops after ON_DEMAND_IDLE_MS whatever the window: at $3.55/h an idle minute costs more than a cold start.
//
// Demand: the queue is ci_leases (ciLeases.demand: rows queued by GitHub's push and pull_request webhooks, or held
// by a host whose heartbeat stopped), read for the pool's repository on the linux lane. Until that module is
// deployed, a sha with a commit_ci row of any kind in the last QUEUE_WINDOW_MS and no runner row stands in for the
// queue (Actions writes a row for every push). Either way a runner row in progress names its host (pool.json's host,
// the EC2 Name tag) and keeps it busy while it is refreshed, and every runner row's updated_at is its host's last
// activity, which is what idle is measured from.
//
// It acts only when CI_POOL_ENABLED is set, and touches only instances carrying the pool's tag: the backend's AWS
// user (CAST_MACHINES_AWS_*) may start and stop nothing else (IAM policy cast-machines, StartStopTaggedOnly).
//
// Each tick first looks at main itself (watchMain): a push whose webhook was lost or mishandled is queued here within
// a minute, asleep hosts or not. How each look went is kept on the pool (recordLook); none working for a while alerts
// (ciUnclaimed.ts checkLooks).
import { v } from "convex/values";
import { pushQueue } from "@codecast/shared/contracts/ciQueue";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { ActionCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { installationRoutingRepoTo } from "./githubApp";
import { ec2, Ec2Error } from "./lib/castMachineAws";
import { getInstallationToken } from "./lib/githubAppToken";
import { GITHUB } from "./lib/githubRest";

export const CI_POOL_TAG = { Key: "codecast-role", Value: "ci-pool" } as const;
export const CI_POOL_REPOSITORY = "codecast-sh/codecast";
/** A host with no work this long is stopped, unless CI_POOL_IDLE_MINUTES says otherwise. */
export const IDLE_MS = 5 * 60_000;
/** An on-demand host with no work this long is stopped. */
export const ON_DEMAND_IDLE_MS = 60_000;
/** On-demand hours a calendar month may use, unless CI_POOL_ON_DEMAND_HOURS says otherwise. */
export const ON_DEMAND_HOURS = 40;
/** Months with an allowance of their own. December 2026: spot capacity was short for weeks and the 40 hours were gone
 *  by the 18th, so 15 more, and 40 more for the last two days, about $195 in all (Ashot, 2026-12-29: "do what you need
 *  to do" so the release pipeline is never blocked). */
const MONTH_ON_DEMAND_HOURS: Record<string, number> = { "2026-12": 95 };
/** A tick counts at most this much awake time (a missed tick is not billed as the whole gap). */
const MAX_TICK_MS = 2 * 60_000;
/** An in-progress runner row untouched this long no longer keeps its host busy (a run that died with its host). */
export const BUSY_STALE_MS = 45 * 60_000;
/** A sha older than this with no runner row is no longer waited for. */
export const QUEUE_WINDOW_MS = 60 * 60_000;
/**
 * A machine type's generation (the 8 of c8id.16xlarge), 0 for none: of one size, the newest runs CI fastest. codecast's
 * full CI took 3.8 to 4.0 min on c8id.16xlarge and 4.9 to 5.4 on c6id.16xlarge (ct-112575); on 2027-01-01 it took about
 * 5.2 on a generation 6 host and 7.0 on m5d.16xlarge, which woke first by its name.
 */
export const generation = (type?: string): number => Number(/^[a-z]+(\d+)/.exec(type ?? "")?.[1] ?? 0);
/**
 * Hosts awake at once, whatever the queue: every host the pool has, with room for one more. It was 4 (sd-5197) until
 * six commits waited up to 12 minutes with stopped hosts to spare (2026-12-30; Ashot: "just autoscale up as needed").
 * A run costs the same on any host and an idle one stops, so more at once buys time, not hours; what bounds the bill
 * is the month's on-demand hours.
 */
export const MAX_AWAKE = 8;
/**
 * A host up this long and on no run, while a landing has waited this long for one, takes no jobs: a healthy one claims
 * within 30 seconds. Counted as free, codecast-ci-4 kept the pool from starting any other on 2027-01-01, and landings
 * waited out their 25 minutes.
 */
export const DEAF_MS = 3 * 60_000;

export type PoolHost = {
  id: string;
  name: string;
  market: "spot" | "on-demand";
  /** The EC2 instance type (c8id.16xlarge); absent in hand-built test hosts. */
  type?: string;
  state: string;
  /** EC2 resets LaunchTime on every start. */
  startedAt: number;
};

export type PoolDemand = {
  /** Shas waiting for a runner. */
  queued: number;
  /** Host names with a run in progress. */
  busy: string[];
  /** Host names that get no job now (ciLeases.benchedHosts). */
  benched?: string[];
  /** Host names benched at some time and with no run shown since: they start only after every other. */
  doubted?: string[];
  /** Since when a landing any free host may claim has waited. */
  landingSince?: number;
  /** Each host's last runner activity (ms). */
  lastActivity: Record<string, number>;
};

export type PoolSettings = {
  idleMs: number;
  /** Whether an on-demand host may run (the month's on-demand hours are not spent). */
  onDemand: boolean;
};

/** The pool's settings for `month` (usageMonth) out of the deployment's environment. Pure, for tests. */
export function poolSettings(env: Record<string, string | undefined>, onDemandSecondsThisMonth: number, month: string): PoolSettings & { onDemandHours: number } {
  const num = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  const onDemandHours = num(env.CI_POOL_ON_DEMAND_HOURS, MONTH_ON_DEMAND_HOURS[month] ?? ON_DEMAND_HOURS);
  return { idleMs: num(env.CI_POOL_IDLE_MINUTES, IDLE_MS / 60_000) * 60_000, onDemand: onDemandSecondsThisMonth < onDemandHours * 3600, onDemandHours };
}

const DEFAULTS: PoolSettings = { idleMs: IDLE_MS, onDemand: true };

export type PoolPlan = {
  /** Hosts to start, in order of preference; the caller starts `want` of them, moving on when one refuses. */
  candidates: string[];
  want: number;
  stop: string[];
  /** The candidates that are on-demand (the fallback), when there are any. */
  onDemand?: string[];
  /** Names of the hosts found deaf now (DEAF_MS): the caller benches them, so the next passes start others. */
  deaf?: string[];
  /** Hosts wanted when none may start: every one is up, stopping, or on-demand past the month's hours. */
  none?: number;
};

const awake = (h: PoolHost) => h.state === "pending" || h.state === "running";

/** What the pool should do now. Pure, for tests. */
export function planCiPool(hosts: PoolHost[], demand: PoolDemand, now: number, settings: PoolSettings = DEFAULTS): PoolPlan {
  const busy = new Set(demand.busy);
  const up = hosts.filter(awake);
  const free = up.filter((h) => !busy.has(h.name));
  const idleSince = (h: PoolHost) => Math.max(h.startedAt, demand.lastActivity[h.name] ?? 0);
  // An on-demand host over the month's hours stops as soon as it is free, whatever is queued: CI waits for spot.
  const spent = free.filter((h) => h.market === "on-demand" && !settings.onDemand && h.state === "running");
  const window = (h: PoolHost) => (h.market === "on-demand" ? Math.min(ON_DEMAND_IDLE_MS, settings.idleMs) : settings.idleMs);
  // A benched host takes no job, so it never stands for a free one: it stops, and a restart is its next chance.
  const waited = (since: number) => now - since >= DEAF_MS;
  const deaf = demand.landingSince === undefined || !waited(demand.landingSince) ? []
    : free.filter((h) => h.state === "running" && waited(idleSince(h)) && !demand.benched?.includes(h.name)).map((h) => h.name);
  const benched = (h: PoolHost) => !!demand.benched?.includes(h.name) || deaf.includes(h.name);
  const stuck = free.filter((h) => benched(h) && !spent.includes(h) && h.state === "running");
  const usable = free.filter((h) => !spent.includes(h) && !benched(h));
  const stop = [...[...spent, ...stuck].map((h) => h.id), ...(demand.queued > usable.length ? [] : usable
    // Keep as many free hosts as there is queued work; stop on-demand first, then the longest idle.
    .filter((h) => h.state === "running" && now - idleSince(h) >= window(h))
    .sort((a, b) => (a.market === "on-demand" ? 0 : 1) - (b.market === "on-demand" ? 0 : 1) || idleSince(a) - idleSince(b))
    .slice(0, usable.length - demand.queued)
    .map((h) => h.id))];
  const want = Math.max(0, Math.min(demand.queued - usable.length, MAX_AWAKE - up.length));
  // Spot before on-demand (cost); within each, the newest type first (generation), whatever the hosts are named.
  const rank = (h: PoolHost) => (h.market === "spot" ? 0 : 1);
  // A silent host was the first by name, so each landing that woke the pool lost DEAF_MS to it again once its bench ran out.
  const doubted = (h: PoolHost) => (demand.doubted?.includes(h.name) ? 1 : 0);
  const candidates = want === 0 ? [] : hosts
    .filter((h) => h.state === "stopped" && !benched(h) && (h.market === "spot" || settings.onDemand))
    .sort((a, b) => doubted(a) - doubted(b) || rank(a) - rank(b) || generation(b.type) - generation(a.type) || a.name.localeCompare(b.name))
    .map((h) => h.id);
  const onDemand = candidates.filter((id) => hosts.find((h) => h.id === id)?.market === "on-demand");
  return { candidates, want: Math.min(want, candidates.length), stop, ...(onDemand.length ? { onDemand } : {}), ...(deaf.length ? { deaf } : {}), ...(want && !candidates.length ? { none: want } : {}) };
}

/** The pool's hosts out of DescribeInstances XML: one chunk per <instanceId>, read for its own fields. */
export function parsePoolHosts(xml: string): PoolHost[] {
  // EC2 indents its XML; the patterns below read it with the whitespace between tags gone.
  const chunks = xml.replace(/>\s+</g, "><").split(/(?=<instanceId>i-)/).slice(1);
  const hosts: PoolHost[] = [];
  for (const c of chunks) {
    const id = /^<instanceId>(i-[0-9a-f]+)<\/instanceId>/.exec(c)?.[1];
    if (!id) continue;
    const tags = new Map([...c.matchAll(/<item><key>([^<]+)<\/key><value>([^<]*)<\/value><\/item>/g)].map((m) => [m[1]!, m[2]!]));
    if (tags.get(CI_POOL_TAG.Key) !== CI_POOL_TAG.Value) continue;
    const launch = Date.parse(/<launchTime>([^<]+)<\/launchTime>/.exec(c)?.[1] ?? "");
    hosts.push({
      id,
      name: tags.get("Name") ?? id,
      market: /<instanceLifecycle>spot<\/instanceLifecycle>/.test(c) ? "spot" : "on-demand",
      ...((/<instanceType>([^<]+)<\/instanceType>/.exec(c)?.[1]) ? { type: /<instanceType>([^<]+)<\/instanceType>/.exec(c)![1]! } : {}),
      state: /<instanceState>\s*<code>\d+<\/code>\s*<name>([a-z-]+)<\/name>/.exec(c)?.[1] ?? "pending",
      startedAt: Number.isFinite(launch) ? launch : 0,
    });
  }
  return hosts;
}

/** Demand out of commit_ci rows (any kind) updated within the queue window. Pure, for tests. */
export function demandFromRows(rows: Array<{ sha: string; kind: string; status: string; host?: string; updated_at: number }>, now: number): PoolDemand {
  const runnerShas = new Set(rows.filter((r) => r.kind === "runner").map((r) => r.sha));
  const queued = new Set(rows.filter((r) => r.kind !== "runner" && !runnerShas.has(r.sha) && now - r.updated_at < QUEUE_WINDOW_MS).map((r) => r.sha));
  const busy = new Set<string>();
  const lastActivity: Record<string, number> = {};
  for (const r of rows) {
    if (r.kind !== "runner" || !r.host) continue;
    lastActivity[r.host] = Math.max(lastActivity[r.host] ?? 0, r.updated_at);
    if (r.status === "in_progress" && now - r.updated_at < BUSY_STALE_MS) busy.add(r.host);
  }
  return { queued: queued.size, busy: [...busy], lastActivity };
}

export const demand = internalQuery({
  args: {},
  handler: async (ctx): Promise<PoolDemand> => {
    const now = Date.now();
    // Busy hosts reach back further than the queue: a long run refreshed within BUSY_STALE_MS still counts.
    const since = now - Math.max(QUEUE_WINDOW_MS, BUSY_STALE_MS);
    const rows = await ctx.db.query("commit_ci")
      .withIndex("by_repository_updated", (q) => q.eq("repository", CI_POOL_REPOSITORY).gte("updated_at", since))
      .take(2000);
    return demandFromRows(rows, now);
  },
});

/** The calendar month (UTC) usage is counted in. */
export const usageMonth = (now: number) => new Date(now).toISOString().slice(0, 7);

/** On-demand seconds the pool's repository has used this month. */
export const onDemandUsage = internalQuery({
  args: { month: v.string() },
  handler: async (ctx, { month }): Promise<number> => {
    const row = await ctx.db.query("ci_pool_usage").withIndex("by_repository_month", (q) => q.eq("repository", CI_POOL_REPOSITORY).eq("month", month)).first();
    return row?.on_demand_seconds ?? 0;
  },
});

/** Adds the time since the last tick (at most MAX_TICK_MS) for each on-demand host awake now. */
export const recordOnDemand = internalMutation({
  args: { month: v.string(), awake: v.number() },
  handler: async (ctx, { month, awake }) => {
    const now = Date.now();
    const row = await ctx.db.query("ci_pool_usage").withIndex("by_repository_month", (q) => q.eq("repository", CI_POOL_REPOSITORY).eq("month", month)).first();
    // The first awake tick after a quiet spell counts at most MAX_TICK_MS.
    const dt = Math.min(MAX_TICK_MS, row ? now - row.updated_at : 60_000);
    const add = Math.round((awake * dt) / 1000);
    if (row) await ctx.db.patch(row._id, { on_demand_seconds: row.on_demand_seconds + add, updated_at: now });
    else await ctx.db.insert("ci_pool_usage", { repository: CI_POOL_REPOSITORY, month, on_demand_seconds: add, updated_at: now });
  },
});

/** Keeps what a pass saw and did while work waited, or how it failed, for the alert on a landing no host picks up (ciUnclaimed.ts). */
export const recordPass = internalMutation({
  args: { saw: v.string() },
  handler: async (ctx, { saw }) => {
    const pools = await ctx.db.query("ci_pools").withIndex("by_repository", (q) => q.eq("repository", CI_POOL_REPOSITORY)).take(10);
    for (const p of pools) await ctx.db.patch(p._id, { last_pass: { saw: saw.slice(0, 1000), at: Date.now() } });
  },
});

/** Keeps how a look at main went (watchMain), for the alert when none works for a while (ciUnclaimed.ts checkLooks). */
export const recordLook = internalMutation({
  args: { error: v.optional(v.string()) },
  handler: async (ctx, { error }) => {
    const now = Date.now();
    const pools = await ctx.db.query("ci_pools").withIndex("by_repository", (q) => q.eq("repository", CI_POOL_REPOSITORY)).take(10);
    for (const p of pools) {
      const { error: _was, ...look } = p.look ?? { from: now };
      await ctx.db.patch(p._id, { look: { ...look, ...(error === undefined ? { ok_at: now } : { error: { text: error.replace(/\s+/g, " ").slice(0, 300), at: now } }) } });
    }
  },
});

/** A pass in words: what it did, then each host as the pass found it, by name. Pure, for tests. */
export function passText(lines: string[], hosts: PoolHost[], busy: string[]): string {
  const did = hosts.reduce((s, h) => s.replaceAll(h.id, h.name), lines.join("; "));
  const found = hosts.map((h) => `${h.name} (${h.market}) ${h.state}${awake(h) ? (busy.includes(h.name) ? ", on a run" : ", on no run") : ""}`).join("; ");
  return [did || "started nothing", `hosts it found: ${found || "none"}`].join(". ");
}

/** One pool lane's queue, as ciLeases.demand returns it. */
export type LeaseDemand = { repository: string; lane: string; waiting: number; running: number; busy_hosts: string[]; benched_hosts?: string[]; doubted_hosts?: string[]; landing_since?: number };

/** The lease queue replaces commit_ci's stand-in for the pool's linux lane; busy hosts from both count. Pure, for tests. */
export function withLeaseDemand(base: PoolDemand, lanes: LeaseDemand[] | null): PoolDemand {
  const lane = lanes?.find((l) => l.repository === CI_POOL_REPOSITORY && l.lane === "linux");
  if (!lane) return base;
  return { ...base, queued: lane.waiting, busy: [...new Set([...base.busy, ...lane.busy_hosts])], ...(lane.benched_hosts?.length ? { benched: lane.benched_hosts } : {}), ...(lane.doubted_hosts?.length ? { doubted: lane.doubted_hosts } : {}), ...(lane.landing_since !== undefined ? { landingSince: lane.landing_since } : {}) };
}

/**
 * A persistent spot host stopped a moment ago answers this until its request settles (about a minute): it will start
 * on a later tick, so this tick does not buy on-demand in its place.
 */
const SETTLING = /IncorrectSpotRequestState/;

/** Errors that mean "this host will not start now": try the next candidate. */
const REFUSED = /InsufficientInstanceCapacity|IncorrectSpotRequestState|IncorrectInstanceState|InsufficientCapacity|Unsupported|SpotMaxPriceTooLow|MaxSpotInstanceCountExceeded/;

export async function applyPlan(plan: PoolPlan, call: (params: Record<string, string>) => Promise<string>, log: (m: string) => void): Promise<{ started: string[]; stopped: string[] }> {
  const stopped: string[] = [];
  for (const id of plan.stop) {
    await call({ Action: "StopInstances", "InstanceId.1": id });
    stopped.push(id);
    log(`stopped ${id} (idle)`);
  }
  const started: string[] = [];
  let settling = false;
  for (const id of plan.candidates) {
    if (started.length >= plan.want) break;
    if (settling && plan.onDemand?.includes(id)) { log(`${id} (on-demand) not started: a spot host is settling and starts next tick`); continue; }
    try {
      await call({ Action: "StartInstances", "InstanceId.1": id });
      started.push(id);
      log(`started ${id}`);
    } catch (e) {
      if (e instanceof Ec2Error && REFUSED.test(e.code)) {
        if (SETTLING.test(e.code)) settling = true;
        log(`${id} refused to start (${e.code}); trying the next host`);
        continue;
      }
      throw e;
    }
  }
  if (started.length < plan.want) log(`wanted ${plan.want} more host(s), started ${started.length}: no stopped host would start`);
  return { started, stopped };
}

/** ciLeases ships separately (ct-103161): until it is deployed its functions are missing, and that is not an error. */
async function missingOk<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    if (/Could not find/i.test(String(e))) return null;
    throw e;
  }
}

/** The pool whose branch the tick watches: the head the last look left it at, and the App installation to look with. */
export const watched = internalQuery({
  args: {},
  handler: async (ctx): Promise<{ team_id: Id<"teams">; branch: string; head: string | null; installation_id: number } | null> => {
    const pools = await ctx.db.query("ci_pools").withIndex("by_repository", (q) => q.eq("repository", CI_POOL_REPOSITORY)).take(10);
    for (const p of pools) {
      const installation = p.team_id ? await installationRoutingRepoTo(ctx, CI_POOL_REPOSITORY, p.team_id) : null;
      if (installation) return { team_id: p.team_id!, branch: p.branch, head: p.seen_head ?? null, installation_id: installation.installation_id };
    }
    return null;
  },
});

/** Commits read back from main's tip: as many as a push queues at most (shared QUEUE_CAP). */
export const WATCH_COMMITS = 50;

/**
 * Queue what main moved to since the last look, for a push whose webhook never came or queued nothing. The rules are
 * the webhook's (shared pushQueue), and a commit it queued is left as it stands. A look may span several pushes, so a
 * tip that takes its landing run's pass leaves the commits below it queued (enqueueCommits `look`). A quiet minute costs one query and one
 * conditional request, which GitHub answers 304 and does not count against the rate limit; it writes only that the look worked (recordLook).
 */
export async function watchMain(ctx: Pick<ActionCtx, "runQuery" | "runMutation">): Promise<{ queued: number }> {
  const at: { team_id: Id<"teams">; branch: string; head: string | null; installation_id: number } | null = await ctx.runQuery(internal.ciPool.watched, {});
  if (!at) throw new Error(`${CI_POOL_REPOSITORY} has no registered pool the GitHub App covers`);
  const { token } = await getInstallationToken(ctx, { installation_id: at.installation_id });
  const get = async (path: string, accept: string, etag?: string): Promise<Response | null> => {
    const r = await fetch(`${GITHUB}/repos/${CI_POOL_REPOSITORY}/commits${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28", ...(etag ? { "If-None-Match": `"${etag}"` } : {}) } });
    if (r.status === 304) return null;
    if (!r.ok) throw new Error(`GitHub answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r;
  };
  const tip = await get(`/${encodeURIComponent(at.branch)}`, "application/vnd.github.sha", at.head ?? undefined);
  const head = tip ? (await tip.text()).trim() : at.head;
  if (!head || head === at.head) return { queued: 0 };
  const listed = (await (await get(`?sha=${head}&per_page=${WATCH_COMMITS}`, "application/vnd.github+json"))!.json()) as Array<{ sha: string; parents: Array<{ sha: string }> }>;
  const parents = new Map(listed.map((c) => [c.sha, c.parents[0]?.sha ?? null]));
  // First parents from the tip down to the last head seen. Not meeting it means main was rewritten, or moved further
  // than a push queues: then the tip runs alone, with no base, as a forced push's does.
  const chain: string[] = [];
  let sha: string | null = head;
  while (sha && sha !== at.head && parents.has(sha)) {
    chain.unshift(sha);
    sha = parents.get(sha)!;
  }
  const commits = pushQueue({ before: at.head, after: head, chain, forced: sha !== at.head, parentOf: (s) => parents.get(s) ?? null });
  const { queued }: { queued: number } = await ctx.runMutation(internal.ciLeases.queueWatched, { team_id: at.team_id, repository: CI_POOL_REPOSITORY, commits });
  if (queued) console.log(`ci pool: queued ${queued} commit(s) of ${at.branch} at ${head.slice(0, 10)} that no push webhook had queued yet`);
  return { queued };
}

/** The longest a tick waits on GitHub before it goes on to wake and stop hosts. */
const WATCH_MS = 10_000;

export type TickResult = { skipped?: string; hosts?: number; queued?: number; busy?: string[]; started?: string[]; stopped?: string[]; on_demand_hours?: number };

export const tick = internalAction({
  args: {},
  handler: async (ctx): Promise<TickResult> => {
    if (!process.env.CI_POOL_ENABLED) return { skipped: "CI_POOL_ENABLED is not set" };
    // First, so what it queues wakes a host in this same pass. GitHub failing or hanging never keeps hosts from waking.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${WATCH_MS / 1000}s`)), WATCH_MS); });
    const error = await Promise.race([watchMain(ctx), late]).then(() => undefined, (e) => (e instanceof Error ? e.message : String(e))).finally(() => clearTimeout(timer));
    if (error !== undefined) console.warn(`ci pool: looking at main failed: ${error}`);
    // Nor does failing to record the look.
    await ctx.runMutation(internal.ciPool.recordLook, { error }).catch((e) => console.warn(`ci pool: recording the look at main failed: ${String(e)}`));
    // An AWS error ends the pass; what it had done and the error are kept before it goes on up.
    const failed = (saw: (error: string) => string) => async (e: unknown): Promise<never> => {
      await ctx.runMutation(internal.ciPool.recordPass, { saw: saw(`the pass failed: ${e instanceof Ec2Error ? e.code : String(e)}`) });
      throw e;
    };
    const xml = await ec2({
      Action: "DescribeInstances",
      "Filter.1.Name": `tag:${CI_POOL_TAG.Key}`, "Filter.1.Value.1": CI_POOL_TAG.Value,
      "Filter.2.Name": "instance-state-name", "Filter.2.Value.1": "pending", "Filter.2.Value.2": "running",
      "Filter.2.Value.3": "stopping", "Filter.2.Value.4": "stopped",
    }).catch(failed((error) => `it could not list its hosts, ${error}`));
    const hosts = parsePoolHosts(xml);
    // Webhooks queue only for a registered pool, and a host's own tick registers it only while awake: so the pool
    // registers itself, once an hour, even when it has slept since it was built.
    if (hosts.length && new Date().getUTCMinutes() === 0) {
      // A registration that fails (the repository lost its GitHub App routing, say) costs this hour's webhook queueing
      // only; waking and stopping hosts for work already queued goes on.
      try {
        await missingOk(() => ctx.runMutation((internal as any).ciLeases.registerPoolInternal, { repository: CI_POOL_REPOSITORY, lanes: ["linux"], host: hosts[0]!.name, branch: "main" }));
      } catch (e) {
        console.warn(`ci pool: registering ${CI_POOL_REPOSITORY} failed: ${String(e)}`);
      }
    }
    // A host that left the running state (a spot reclaim, a stop) runs nothing: its leases go to another host now.
    const gone = hosts.filter((h) => !awake(h)).map((h) => h.name);
    const lost = await missingOk(() => ctx.runMutation((internal as any).ciLeases.requeueHostLeases, { repository: CI_POOL_REPOSITORY, hosts: gone }));
    if (lost && (lost.requeued || lost.abandoned)) console.log(`ci pool: ${lost.requeued} run(s) of stopped hosts queued again, ${lost.abandoned} ended infra`);
    const rows: PoolDemand = await ctx.runQuery(internal.ciPool.demand, {});
    const lanes: LeaseDemand[] | null = await missingOk(() => ctx.runQuery((internal as any).ciLeases.demand, { repository: CI_POOL_REPOSITORY }));
    const want = withLeaseDemand(rows, lanes);
    const month = usageMonth(Date.now());
    // Written only while an on-demand host is awake; consecutive awake ticks count the time between them.
    const onDemandAwake = hosts.filter((h) => h.market === "on-demand" && awake(h)).length;
    if (onDemandAwake) await ctx.runMutation(internal.ciPool.recordOnDemand, { month, awake: onDemandAwake });
    const used = await ctx.runQuery(internal.ciPool.onDemandUsage, { month });
    const settings = poolSettings(process.env, used, month);
    let plan = planCiPool(hosts, want, Date.now(), settings);
    const on_demand_hours = Math.round(used / 36) / 100;
    const lines: string[] = [];
    // Every pass with work waiting is kept, one that wanted no host too: a host up and claiming nothing shows only here.
    const keep = async () => { if (want.queued) await ctx.runMutation(internal.ciPool.recordPass, { saw: passText(lines, hosts, want.busy) }); };
    if (!plan.stop.length && !plan.want && !plan.none) {
      await keep();
      return { hosts: hosts.length, queued: want.queued, busy: want.busy, on_demand_hours };
    }
    if (plan.deaf) {
      const benched: string[] = (await missingOk(() => ctx.runMutation((internal as any).ciLeases.benchDeaf, { repository: CI_POOL_REPOSITORY, hosts: plan.deaf }))) ?? [];
      // One that claimed since the demand was read is busy, with one waiting job fewer: plan again, so it is never stopped.
      const claimed = plan.deaf.filter((h) => !benched.includes(h));
      if (claimed.length) plan = planCiPool(hosts, { ...want, queued: Math.max(0, want.queued - claimed.length), busy: [...want.busy, ...claimed] }, Date.now(), settings);
      if (benched.length) lines.push(`${benched.join(", ")} up but claiming nothing: benched`);
    }
    const out = await applyPlan(plan, (p) => ec2(p), (m) => lines.push(m)).catch(failed((error) => passText([...lines, error], hosts, want.busy)));
    if (plan.none) lines.push(`wanted ${plan.none} more host(s): none is stopped and allowed to start`);
    if (!settings.onDemand) lines.push(`on-demand off for ${month}: ${on_demand_hours}h of ${settings.onDemandHours}h used`);
    console.log(`ci pool: queued ${want.queued}, busy [${want.busy.join(", ")}]; ${lines.join("; ")}`);
    await keep();
    return { hosts: hosts.length, queued: want.queued, busy: want.busy, ...out, on_demand_hours };
  },
});
