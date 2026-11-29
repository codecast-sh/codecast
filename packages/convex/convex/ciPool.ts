// Codecast's CI pool (plan pl-1157): the Linux hosts in codecast's AWS account tagged codecast-role=ci-pool
// (scripts/ci/ci-pool-hosts.sh builds them). This cron wakes one when CI work waits and no awake host is free, and
// stops a host once it has done nothing for IDLE_MS. Spot hosts are tried first; an on-demand host is the fallback
// when every spot host refuses to start (no capacity, or its spot request still settling after a stop).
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
import { internalAction, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import { ec2, Ec2Error } from "./lib/castMachineAws";

export const CI_POOL_TAG = { Key: "codecast-role", Value: "ci-pool" } as const;
export const CI_POOL_REPOSITORY = "codecast-sh/codecast";
/** A host with no work this long is stopped. */
export const IDLE_MS = 15 * 60_000;
/** An in-progress runner row untouched this long no longer keeps its host busy (a run that died with its host). */
export const BUSY_STALE_MS = 45 * 60_000;
/** A sha older than this with no runner row is no longer waited for. */
export const QUEUE_WINDOW_MS = 60 * 60_000;
/** Hosts awake at once, whatever the queue: the budget's ceiling (sd-5197: 2 to 4 hosts). */
export const MAX_AWAKE = 4;

export type PoolHost = {
  id: string;
  name: string;
  market: "spot" | "on-demand";
  state: string;
  /** EC2 resets LaunchTime on every start. */
  startedAt: number;
};

export type PoolDemand = {
  /** Shas waiting for a runner. */
  queued: number;
  /** Host names with a run in progress. */
  busy: string[];
  /** Each host's last runner activity (ms). */
  lastActivity: Record<string, number>;
};

export type PoolPlan = {
  /** Hosts to start, in order of preference; the caller starts `want` of them, moving on when one refuses. */
  candidates: string[];
  want: number;
  stop: string[];
};

const awake = (h: PoolHost) => h.state === "pending" || h.state === "running";

/** What the pool should do now. Pure, for tests. */
export function planCiPool(hosts: PoolHost[], demand: PoolDemand, now: number): PoolPlan {
  const busy = new Set(demand.busy);
  const up = hosts.filter(awake);
  const free = up.filter((h) => !busy.has(h.name));
  const idleSince = (h: PoolHost) => Math.max(h.startedAt, demand.lastActivity[h.name] ?? 0);
  const stop = demand.queued > free.length ? [] : free
    // Keep as many free hosts as there is queued work; stop the longest idle first.
    .filter((h) => h.state === "running" && now - idleSince(h) >= IDLE_MS)
    .sort((a, b) => idleSince(a) - idleSince(b))
    .slice(0, free.length - demand.queued)
    .map((h) => h.id);
  const want = Math.max(0, Math.min(demand.queued - free.length, MAX_AWAKE - up.length));
  const rank = (h: PoolHost) => (h.market === "spot" ? 0 : 1);
  const candidates = want === 0 ? [] : hosts
    .filter((h) => h.state === "stopped")
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    .map((h) => h.id);
  return { candidates, want: Math.min(want, candidates.length), stop };
}

/** The pool's hosts out of DescribeInstances XML: one chunk per <instanceId>, read for its own fields. */
export function parsePoolHosts(xml: string): PoolHost[] {
  const chunks = xml.split(/(?=<instanceId>i-)/).slice(1);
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

/** One pool lane's queue, as ciLeases.demand returns it. */
export type LeaseDemand = { repository: string; lane: string; waiting: number; running: number; busy_hosts: string[] };

/** The lease queue replaces commit_ci's stand-in for the pool's linux lane; busy hosts from both count. Pure, for tests. */
export function withLeaseDemand(base: PoolDemand, lanes: LeaseDemand[] | null): PoolDemand {
  const lane = lanes?.find((l) => l.repository === CI_POOL_REPOSITORY && l.lane === "linux");
  if (!lane) return base;
  return { ...base, queued: lane.waiting, busy: [...new Set([...base.busy, ...lane.busy_hosts])] };
}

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
  for (const id of plan.candidates) {
    if (started.length >= plan.want) break;
    try {
      await call({ Action: "StartInstances", "InstanceId.1": id });
      started.push(id);
      log(`started ${id}`);
    } catch (e) {
      if (e instanceof Ec2Error && REFUSED.test(e.code)) { log(`${id} refused to start (${e.code}); trying the next host`); continue; }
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

export type TickResult = { skipped?: string; hosts?: number; queued?: number; busy?: string[]; started?: string[]; stopped?: string[] };

export const tick = internalAction({
  args: {},
  handler: async (ctx): Promise<TickResult> => {
    if (!process.env.CI_POOL_ENABLED) return { skipped: "CI_POOL_ENABLED is not set" };
    const xml = await ec2({
      Action: "DescribeInstances",
      "Filter.1.Name": `tag:${CI_POOL_TAG.Key}`, "Filter.1.Value.1": CI_POOL_TAG.Value,
      "Filter.2.Name": "instance-state-name", "Filter.2.Value.1": "pending", "Filter.2.Value.2": "running",
      "Filter.2.Value.3": "stopping", "Filter.2.Value.4": "stopped",
    });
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
    const rows: PoolDemand = await ctx.runQuery(internal.ciPool.demand, {});
    const lanes: LeaseDemand[] | null = await missingOk(() => ctx.runQuery((internal as any).ciLeases.demand, { repository: CI_POOL_REPOSITORY }));
    const want = withLeaseDemand(rows, lanes);
    const plan = planCiPool(hosts, want, Date.now());
    if (!plan.stop.length && !plan.want) return { hosts: hosts.length, queued: want.queued, busy: want.busy };
    const lines: string[] = [];
    const out = await applyPlan(plan, (p) => ec2(p), (m) => lines.push(m));
    console.log(`ci pool: queued ${want.queued}, busy [${want.busy.join(", ")}]; ${lines.join("; ")}`);
    return { hosts: hosts.length, queued: want.queued, busy: want.busy, ...out };
  },
});
