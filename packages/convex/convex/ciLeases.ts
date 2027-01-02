// Who runs our own CI for a commit (ct-103161). Every host in a repository's CI pool runs the same daemon duty: it
// watches the repository's main, enqueues each new first-parent commit, and claims one at a time here. A claim is a
// single mutation, so two hosts asking for the same sha at once cannot both win: Convex runs mutations serializably.
// The holder's run heartbeats every 30 seconds; a lease whose heartbeat is older than LEASE_TTL_MS is dead (its host
// stopped, crashed or lost its network) and the next claim takes it over. A finished lease is never run again
// unless asked (`again`). Queued rows are the pool's demand: the pool controller wakes a host while any is waiting.
// As GitHub runs only a push's newest commit, a claimed main commit's run stands in for the queued main commits below
// it once that run gives a verdict (widenBelow, supersedeJudged), and hosts are offered only the newest of a queued
// chain (queueHeads).
//
// Webhooks and watchers queue commits, by one rule (shared/contracts/ciQueue.ts): GitHub's push and pull_request webhooks
// (enqueueFromWebhook, called as a delivery is stored), which work while every pool host is asleep, and a look at
// main itself, for a delivery that was lost or queued nothing: the hosts' own tick while one is awake, and for
// codecast's pool the controller's every minute (ciPool.ts watchMain, queueWatched). All go through enqueueCommits,
// which skips any sha already queued. The commit a push leaves main at runs no CI of its own when Land's landing run
// already passed it (adoptLanding).

import { personNameFor } from "./lib/personNaming";
import { v } from "convex/values";
import { internalMutation, internalQuery, mutation, query } from "./functions";
import { resolveTeamForRepository } from "./githubWebhooks";
import { normalizeRepository } from "./lib/gitRefs";
import { BENCH_MS, LEASE_TTL_MS, MAX_ATTEMPTS, NO_RUN_MS, POOL_RUNS_PER_HOST, pullRequestQueue, pushQueue, pushedBranch, requestStatus, type QueuedCommit } from "@codecast/shared/contracts/ciQueue";
import { askedAgain, closeDeletedLanding, closeOlderOfLanding, closeUnrun, giveUpRequest, onNextHead, postLeaseStatus, queueAfresh } from "./lib/ciClosing";
import { claimableSince, leaseExpired, oldest, shownOf, waitingOn, WAITING_READ } from "./lib/ciWaiting";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUserOrToken } from "./lib/auth";
import { kickAutoDeploy, teamKey } from "./deployTargetsCi";
import { routedTeamFor, runnerMainCiRun } from "./ciVerdicts";
import { recordCiRun } from "./ingest";
import { noteRunnerMainRun } from "./mainRedRunner";
import { internal } from "./_generated/api";
import { CI_POOL_REPOSITORY } from "./ciPool";
import { installationRoutingRepoTo } from "./githubApp";
import { isTeamAdmin } from "./privacy";
import { poolOf, requireRunner, type RunnerCaller } from "./lib/ciRunner";


export { LEASE_TTL_MS, MAX_ATTEMPTS };

const lane = v.union(v.literal("linux"), v.literal("darwin"));
const event = v.union(v.literal("push"), v.literal("pull_request"));
const auth = { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")) };
// A lease is one (repository, sha, lane, event): a main push and a pull request head are separate runs.
const key = { repository: v.string(), sha: v.string(), lane, event: v.optional(event) };
type Lane = "linux" | "darwin";
type Event = "push" | "pull_request";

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

/** teamOf, for a machine that runs the repository's CI (lib/ciRunner.ts): what it says decides deploys and landings. */
export async function runnerOf(ctx: any, args: { api_token?: string; team_id?: Id<"teams">; repository: string }): Promise<{ team: Id<"teams">; repository: string; runner: RunnerCaller }> {
  const found = await teamOf(ctx, args);
  return { ...found, runner: await requireRunner(ctx, await requireUserOrToken(ctx, args.api_token), args.api_token, found.team, found.repository) };
}

async function leaseAt(ctx: any, team: Id<"teams">, repository: string, sha: string, l: Lane, ev: Event = "push"): Promise<Doc<"ci_leases"> | null> {
  const rows: Doc<"ci_leases">[] = await ctx.db.query("ci_leases").withIndex("by_repository_sha_lane", (q: any) => q.eq("repository", repository).eq("sha", sha).eq("lane", l)).take(10);
  return rows.find((r) => r.workspace === teamKey(team) && r.event === ev) ?? null;
}

/**
 * A main commit's run stands in for the queued main commits below it, as GitHub's run of a push's head does. At its
 * claim the run's `before` moves down past every queued push lease below it, so its path-gated jobs see their changes
 * too, and the commit's own parent is kept in `parent`. Nothing below is touched yet: the queue is not trusted (a
 * webhook or a look may name a commit main has since dropped, and the host refuses a head that is not on main only after claiming it).
 */
async function widenBelow(ctx: any, team: Id<"teams">, repository: string, l: Lane, claimed: Doc<"ci_leases">): Promise<void> {
  if (claimed.event !== "push" || claimed.landing || !claimed.before) return;
  let base: string | undefined = claimed.before;
  let walked = 0;
  for (let i = 0; base && i < 100; i++) {
    const below = await leaseAt(ctx, team, repository, base, l, "push");
    if (!below || below.status !== "queued") break;
    base = below.before;
    walked++;
  }
  if (walked) await ctx.db.patch(claimed._id, { parent: claimed.parent ?? claimed.before, before: base });
}

/**
 * Once a widened run ends with a verdict (success or failure), the queued main commits it judged, from its commit's
 * parent down to the `before` it ran from, are finished as superseded by it. A run that ended refused, infra or
 * not_triggered judged nothing, so they stay queued for their own runs.
 */
async function supersedeJudged(ctx: any, team: Id<"teams">, repository: string, l: Lane, row: Doc<"ci_leases">, conclusion: string): Promise<void> {
  if (!row.parent || (conclusion !== "success" && conclusion !== "failure")) return;
  await supersedeBelow(ctx, team, repository, l, row.sha, row.parent, row.before);
}

/** Finish the queued main commits from `from` down to (not including) `stop` as superseded by `by`'s verdict. */
async function supersedeBelow(ctx: any, team: Id<"teams">, repository: string, l: Lane, by: string, from: string, stop: string | undefined): Promise<void> {
  const now = Date.now();
  let sha: string | undefined = from;
  for (let i = 0; sha && sha !== stop && i < 100; i++) {
    const below = await leaseAt(ctx, team, repository, sha, l, "push");
    if (!below) break;
    if (below.status === "queued") {
      await ctx.db.patch(below._id, { status: "done", conclusion: `superseded by ${by.slice(0, 10)}`, updated_at: now });
      await postLeaseStatus(ctx, below._id);
    }
    sha = below.before;
  }
}

/**
 * Queue commits for a lane unless already known, in any status but closed unrun (lib/ciClosing.ts), which queues again.
 * Returns how many were queued. `tip` is the commit a push
 * left main at: when it carries its `before` (main fast-forwarded to it: a forced push, or a head a watcher sees first,
 * comes without one), its main run takes its passed landing run's verdict (adoptLanding) rather than queueing.
 * `look` says the commits were read off main and may span several pushes, so that verdict is the tip's alone.
 */
async function enqueueCommits(ctx: any, team: Id<"teams">, repository: string, l: Lane, ev: Event, commits: QueuedCommit[], opts: { landing?: string; tip?: string; askedRunId?: string; look?: boolean; forkPr?: number } = {}): Promise<number> {
  const { landing, askedRunId } = opts;
  const ask = { runId: askedRunId, landing, forkPr: opts.forkPr };
  const now = Date.now();
  let added = 0;
  for (const c of commits) {
    const sha = sha40(c.sha);
    const known = await leaseAt(ctx, team, repository, sha, l, ev);
    if (known) {
      if (known.closed_unrun) {
        await queueAfresh(ctx, known, ask, now);
        added++;
      } else await askedAgain(ctx, known, ask, now);
      continue;
    }
    if (ev === "push" && c.before && opts.tip && sha === sha40(opts.tip) && (await adoptLanding(ctx, team, repository, sha, l))) {
      // The commits this push brought under the tip are judged with it, as a widened run's are (supersedeJudged): the
      // landing run's base sat at or below the push's `before`, and the pool runs only main's tips. An earlier push's
      // commit is not: the landing run may have compared only what came after it, so after a look they stay queued.
      const stop = commits[0]?.before;
      if (!opts.look) await supersedeBelow(ctx, team, repository, l, sha, sha40(c.before), stop ? sha40(stop) : undefined);
      continue;
    }
    const id = await ctx.db.insert("ci_leases", {
      workspace: teamKey(team), team_id: team, repository, sha, lane: l, event: ev,
      ...(landing ? { landing } : {}), ...(opts.forkPr ? { fork_pr: opts.forkPr } : {}), ...(askedRunId ? { asked_run_id: askedRunId, askers: [askedRunId] } : {}), ...(c.before ? { before: sha40(c.before) } : {}),
      status: "queued", attempts: 0, queued_at: now, updated_at: now,
    });
    await postLeaseStatus(ctx, id);
    added++;
  }
  // Codecast's own pool wakes a host now rather than on its next minute tick: a cold run waited 37-40s for the tick
  // before StartInstances, which put main's verdict past 5 minutes (ct-112575). Extra ticks are safe: the plan is
  // the same for the same EC2 state, and on-demand usage counts time since the last record.
  if (added && repository === CI_POOL_REPOSITORY) await ctx.scheduler.runAfter(0, internal.ciPool.tick, {});
  return added;
}

/**
 * Main's run on the commit a push left main at, taken from that commit's landing run when it passed, so the pool never
 * runs CI on a landed sha twice (ct-112402). Main only fast-forwards, and a landing run merges its commit onto main's
 * tip as it stood when the run began (cli ciRun/run.ts checkout): a tip main later moved to holds that base, so the
 * merge's tree is the tip's own, and a tip already on the base is refused ("nothing to land", an infra verdict). Only a
 * tip carries that proof: a commit a push brought under its head (a merged branch's) may have been tested onto a main
 * it never sat on. The tree is half of what made the verdict; the runner config is the other, and a landing run reads
 * ci.toml from its base, so its verdict is main's only when the run recorded that its base's ci.toml is the tip's own
 * (`same_config`): a tip that changes ci.toml runs main's CI under its new config. So the tip's push lease is born done
 * and passed, naming the landing lease, and the landing row is marked as main's verdict (`main_verdict_at`), which both
 * deploy gates read as a main run (shared runnerRowOnMain). Only a pass is taken, and only with the recorded row the
 * gates will read: anything else (red, infra, another config, a lease without its row, a pool that names no runner to
 * find the row by) leaves main to run its own CI.
 */
async function adoptLanding(ctx: any, team: Id<"teams">, repository: string, sha: string, l: Lane): Promise<boolean> {
  const landing = await leaseAt(ctx, team, repository, sha, l, "pull_request");
  if (landing?.status !== "done" || landing.conclusion !== "success") return false;
  const pool = await poolOf(ctx, team, repository);
  if (!pool?.name) return false;
  // The verdict's name on this lane, as a run names it (cli ciRun/run.ts runCommit).
  const name = l === "linux" ? pool.name : `${pool.name}-${l}`;
  const rows: Doc<"commit_ci">[] = await ctx.db.query("commit_ci").withIndex("by_repository_sha", (q: any) => q.eq("repository", repository).eq("sha", sha)).take(50);
  const row = rows.find((r) => r.workspace === teamKey(team) && r.kind === "runner" && r.name === name && r.run_kind === "landing" && r.same_config === true && r.status === "completed" && r.conclusion === "success");
  if (!row) return false;
  const now = Date.now();
  const adopted = { ...row, main_verdict_at: row.main_verdict_at ?? now };
  if (row.main_verdict_at == null) await ctx.db.patch(row._id, { main_verdict_at: now });
  const id = await ctx.db.insert("ci_leases", {
    workspace: teamKey(team), team_id: team, repository, sha, lane: l, event: "push", status: "done", conclusion: "success", verdict_from: landing._id,
    ...(landing.host ? { host: landing.host } : {}), ...(landing.run_id ? { run_id: landing.run_id } : {}), attempts: 0, queued_at: now, updated_at: now,
  });
  await postLeaseStatus(ctx, id);
  // Main is watched as if the pool had run it: the red-main alert hears the pass (ciVerdicts.record does this for a main run).
  const mainRun = runnerMainCiRun({ ...row, run_kind: "main", run_id: row.run_id ?? landing.run_id ?? String(landing._id) }, repository, pool.branch, now);
  if (mainRun) {
    await recordCiRun(ctx, { ...mainRun, team_id: team });
    await noteRunnerMainRun(ctx, mainRun, row.jobs ?? [], team);
  }
  await kickAutoDeploy(ctx, repository, adopted);
  return true;
}

/**
 * Queue what a GitHub push or pull_request delivery brings for a repository with a CI pool, on each of its lanes.
 * Called inside storeWebhookEvent, so a delivery and its queue land together; anything else costs one index read.
 */
export async function enqueueFromWebhook(ctx: any, eventType: string, action: string | undefined, payload: any, team: Id<"teams"> | null): Promise<{ queued: number; why?: string }> {
  const repository = normalizeRepository(payload?.repository?.full_name);
  if (!repository || !team || (eventType !== "push" && eventType !== "pull_request")) return { queued: 0 };
  const pool = await poolOf(ctx, team, repository);
  if (!pool) return { queued: 0, why: "no CI pool" };
  let queued = 0;
  if (eventType === "push") {
    const branch = pushedBranch(String(payload.ref ?? ""));
    if (branch && branch !== pool.branch && payload.deleted) await closeDeletedLanding(ctx, { workspace: pool.workspace, repository, branch, pushedAt: payload.repository?.pushed_at }, Date.now());
    if (branch !== pool.branch || payload.deleted) return { queued: 0, why: "not the pool's branch" };
    const commits = pushQueue({ before: payload.before ?? null, after: String(payload.after ?? ""), forced: !!payload.forced, chain: (payload.commits ?? []).map((c: any) => String(c.id ?? "")) });
    // A forced push's head comes without its `before` (pushQueue), so it runs: it breaks the line of tips a landing
    // verdict's proof stands on (adoptLanding).
    for (const l of pool.lanes) queued += await enqueueCommits(ctx, team, repository, l, "push", commits, { tip: String(payload.after ?? "") });
    return { queued };
  }
  const pr = payload.pull_request ?? {};
  const q = pullRequestQueue({ action: action ?? "", repository, headRepository: normalizeRepository(pr.head?.repo?.full_name) ?? null, baseRef: String(pr.base?.ref ?? ""), headSha: String(pr.head?.sha ?? ""), headRef: String(pr.head?.ref ?? ""), branch: pool.branch });
  if ("skip" in q) return { queued: 0, why: q.skip };
  if (q.fork) {
    // Whether its people may run code here is GitHub's to say, which a mutation cannot ask: ciForkGate queues or refuses it.
    const installation = await installationRoutingRepoTo(ctx, repository, team);
    if (!installation) return { queued: 0, why: "from a fork, and no App installation to ask about its people" };
    await ctx.scheduler.runAfter(0, internal.ciForkGate.decide, {
      team_id: team, repository, installation_id: installation.installation_id, ...(pool.name ? { name: pool.name } : {}),
      action: action ?? "", pr: Number(pr.number), sha: q.commit.sha, landing: q.landing,
      head_owner: pr.head?.repo?.owner?.login ?? null, author: pr.user?.login ?? null, sender: payload.sender?.login ?? null,
    });
    return { queued: 0, why: "from a fork: asking GitHub whether its people have write access" };
  }
  for (const l of pool.lanes) queued += await enqueueCommits(ctx, team, repository, l, "pull_request", [q.commit], { landing: q.landing });
  return { queued };
}

/** Queue a fork's head that ciForkGate cleared, at exactly the sha the delivery named. Internal: no member's key reaches it. */
export const enqueueFork = internalMutation({
  args: { team_id: v.id("teams"), repository: v.string(), sha: v.string(), landing: v.string(), pr: v.number() },
  handler: async (ctx, args): Promise<number> => {
    const pool = await poolOf(ctx, args.team_id, args.repository);
    let queued = 0;
    for (const l of pool?.lanes ?? []) queued += await enqueueCommits(ctx, args.team_id, args.repository, l, "pull_request", [{ sha: args.sha }], { landing: args.landing, forkPr: args.pr });
    return queued;
  },
});

/** Whether the pool was ever asked to run this sha as a landing run. */
export const hasLandingLease = internalQuery({
  args: { team_id: v.id("teams"), repository: v.string(), sha: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const pool = await poolOf(ctx, args.team_id, args.repository);
    for (const l of pool?.lanes ?? []) if (await leaseAt(ctx, args.team_id, args.repository, args.sha, l, "pull_request")) return true;
    return false;
  },
});

const view = (r: Doc<"ci_leases">, now: number) => ({
  id: r._id, repository: r.repository, sha: r.sha, lane: r.lane, event: r.event, landing: r.landing ?? null, fork_pr: r.fork_pr ?? null, asked_run_id: r.asked_run_id ?? null, before: r.before ?? null,
  status: r.status, host: r.host ?? null, run_id: r.run_id ?? null, attempts: r.attempts, heartbeat_at: r.heartbeat_at ?? null,
  expired: leaseExpired(r, now), conclusion: r.conclusion ?? null, queued_at: r.queued_at, taken_from: r.taken_from ?? null,
});

/**
 * Commits a watcher saw land on main (the hosts' tick), oldest first, the last one main's tip (shared pushQueue), queued
 * for the pool unless already known; the tip takes its passed landing run's verdict (adoptLanding). Pushes only: a pull
 * request head is queued by GitHub's webhook alone (enqueueFromWebhook), which takes a fork's only from people with
 * write access, because a pool host runs what it claims with the repository's secrets.
 */
export const enqueue = mutation({
  args: { ...auth, repository: v.string(), lane, commits: v.array(v.object({ sha: v.string(), before: v.optional(v.string()) })), event: v.optional(event) },
  handler: async (ctx, args) => {
    const { team, repository } = await runnerOf(ctx, args);
    if ((args.event ?? "push") !== "push") throw new Error("Only GitHub's webhook queues a pull request head.");
    if (args.commits.length > 100) throw new Error("Enqueue at most 100 commits at once.");
    return { added: await enqueueCommits(ctx, team, repository, args.lane, "push", args.commits, { tip: args.commits.at(-1)?.sha, look: true }) };
  },
});

/**
 * Ask the pool to run a commit's CI (`cast ci request`): Land asking for a landing candidate (`landing`, its branch,
 * tested merged onto the pool's branch), or a main commit asked for by hand. Only a member of the team GitHub routes
 * the repository to may ask, unlike a pull request's head, which only GitHub's webhook queues because a fork's author
 * can open one. Idempotent: a sha already queued, running or finished stands as it is, unless `again` queues a
 * finished one afresh; a running one stays with its holder either way. One closed unrun (lib/ciClosing.ts) is queued
 * again by any request, or its asker would wait for a run that never comes. `run_id` is the flow run asking: a landing run
 * is that run's (the last to ask, when another run's queued row is asked for again), so the repository lease holder's
 * runs are served first (pending). A queued row takes the branch it was last asked for under too: a batch built again
 * has the same commit on a new branch, and a host refuses a run whose branch is gone.
 */
export const request = mutation({
  args: { ...auth, repository: v.string(), sha: v.string(), lane: v.optional(lane), landing: v.optional(v.string()), again: v.optional(v.boolean()), run_id: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const { team, repository } = await teamOf(ctx, args);
    const sha = sha40(args.sha);
    const l = args.lane ?? "linux";
    if (args.landing !== undefined && !/^[\w./-]+$/.test(args.landing)) throw new Error(`"${args.landing}" is not a branch name.`);
    const ev: Event = args.landing ? "pull_request" : "push";
    const now = Date.now();
    const row = await leaseAt(ctx, team, repository, sha, l, ev);
    let requested = false;
    const runId = ev === "pull_request" ? args.run_id : undefined;
    if (row && args.again && requestStatus(row, now).status === "completed") {
      await queueAfresh(ctx, row, { runId, landing: args.landing }, now);
      requested = true;
    } else requested = (await enqueueCommits(ctx, team, repository, l, ev, [{ sha }], { landing: args.landing, askedRunId: runId })) > 0;
    const lease = (await leaseAt(ctx, team, repository, sha, l, ev))!;
    if (!row && runId) await closeOlderOfLanding(ctx, lease, runId, now);
    return { requested, ...requestStatus(lease, now), lease: view(lease, now) };
  },
});

/** A flow run gives up a landing request of its own (cli trainCi.ts): with no other run asking, it ends, and a host running it stops at its next heartbeat and takes the next job. */
export const giveUp = mutation({
  args: { ...auth, repository: v.string(), sha: v.string(), lane: v.optional(lane), run_id: v.string() },
  handler: async (ctx, args) => {
    const { team, repository } = await teamOf(ctx, args);
    const row = await leaseAt(ctx, team, repository, sha40(args.sha), args.lane ?? "linux", "pull_request");
    const now = Date.now();
    if (!row || !(await giveUpRequest(ctx, row, args.run_id, now))) return { ended: false };
    if (row.status === "running") await closeRunnerRows(ctx, repository, row.sha, (r) => r.host === row.host && r.run_id === `castci-${row.run_id}`, now);
    return { ended: true };
  },
});

/**
 * Whether Land may push onto the pool's branch only a commit the pool passed as a landing run (landingCi.ts), and
 * with `on`, switch it (`cast ci gate on|off`). A switch, not a commit, so a dead pool never blocks the change that
 * would turn it off; an admin's to make. Every landing asks, in every repository: one with no pool, no team or no access to it reads off.
 */
export const gate = mutation({
  args: { ...auth, repository: v.string(), on: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    let found: { team: Id<"teams">; repository: string };
    try { found = await teamOf(ctx, args); } catch (err) {
      if (args.on !== undefined) throw err;
      return { repository: args.repository, on: false, name: null, at: null, by: null };
    }
    const pool = await poolOf(ctx, found.team, found.repository);
    if (args.on !== undefined) {
      if (!pool) throw new Error(`${found.repository} has no CI pool, so no landing can wait on one.`);
      const userId = await requireUserOrToken(ctx, args.api_token);
      if (!(await isTeamAdmin(ctx, userId, found.team))) throw new Error(`Only an admin of ${found.repository}'s team switches its landing gate.`);
      const user = await ctx.db.get(userId);
      await ctx.db.patch(pool._id, { landing_gate: { on: args.on, at: Date.now(), by: String(user ? personNameFor(user, null) : userId) }, updated_at: Date.now() });
    }
    const row = pool ? await ctx.db.get(pool._id) : null;
    const g = row?.landing_gate;
    return { repository: found.repository, on: g?.on === true, name: row?.name ?? null, at: g?.at ?? null, by: g?.by ?? null };
  },
});

/** A pool host says the repository has a CI pool (its branch and lanes), so GitHub's webhooks queue for it. */
export const registerPool = mutation({
  args: { ...auth, repository: v.string(), branch: v.string(), lanes: v.array(lane), host: v.string(), name: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const { team, repository } = await runnerOf(ctx, args);
    return upsertPool(ctx, team, repository, args);
  },
});

/** A pool's row: its branch and host, and the union of every lane registered for it. */
async function upsertPool(ctx: any, team: Id<"teams">, repository: string, args: { branch: string; lanes: Lane[]; host: string; name?: string }) {
  const now = Date.now();
  const row = await poolOf(ctx, team, repository);
  const lanes = [...new Set([...(row?.lanes ?? []), ...args.lanes])].sort() as Lane[];
  // Any name ci.toml takes (a non-empty string; `cast ci record` posts under it too), short enough for GitHub's
  // status context (`codecast/<name>`, at most 255 characters).
  if (args.name !== undefined && (!args.name.trim() || args.name.length > 200)) throw new Error(`"${args.name.slice(0, 60)}" is not a runner name: it must be a non-empty string of at most 200 characters.`);
  const name = args.name ? { name: args.name } : {};
  if (row) await ctx.db.patch(row._id, { branch: args.branch, lanes, last_host: args.host, updated_at: now, ...name });
  else await ctx.db.insert("ci_pools", { workspace: teamKey(team), team_id: team, repository, branch: args.branch, lanes, last_host: args.host, registered_at: now, updated_at: now, ...name });
  return { registered: true, lanes };
}

/**
 * The pool's registration from its provisioning (the pool controller, a Convex cron, ct-103162), so a pool that is
 * asleep from birth still gets webhook queueing. The team is the one GitHub routes the repository to, as for every
 * other lease row; a `team_id` that is not that team is refused.
 */
export const registerPoolInternal = internalMutation({
  args: { repository: v.string(), branch: v.optional(v.string()), lanes: v.array(lane), host: v.string(), team_id: v.optional(v.id("teams")), name: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const repository = normalizeRepository(args.repository);
    if (!repository) throw new Error(`"${args.repository}" is not owner/name.`);
    const team = await resolveTeamForRepository(ctx, repository);
    if (!team) throw new Error(`No codecast team has the GitHub App on ${repository}, so it can have no CI pool.`);
    if (args.team_id && args.team_id !== team) throw new Error(`${repository} is routed to another team than ${args.team_id}.`);
    return upsertPool(ctx, team, repository, { branch: args.branch ?? "main", lanes: args.lanes, host: args.host, name: args.name });
  },
});

/**
 * Claim a sha for this host's run: a sha nobody holds (no row, or queued) is taken; a running lease whose heartbeat
 * is older than LEASE_TTL_MS is taken over; a live lease or a finished one is refused, with who holds it. A host that
 * already holds as many runs as its pool allows one host, or that is benched, gets none.
 */
export const claim = mutation({
  args: { ...auth, ...key, host: v.string(), run_id: v.string(), event: v.optional(event), before: v.optional(v.string()), landing: v.optional(v.string()), again: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const { team, repository, runner } = await runnerOf(ctx, args);
    const sha = sha40(args.sha);
    const now = Date.now();
    const row = await leaseAt(ctx, team, repository, sha, args.lane, args.event ?? "push");
    const own = !!row && row.status === "running" && row.host === args.host && row.run_id === args.run_id;
    const limit = POOL_RUNS_PER_HOST[repository];
    if (limit !== undefined && !own) {
      const running: Doc<"ci_leases">[] = await ctx.db.query("ci_leases").withIndex("by_repository_lane_status", (q: any) => q.eq("repository", repository).eq("lane", args.lane).eq("status", "running")).take(200);
      const mine = running.filter((r) => r.workspace === teamKey(team) && r.host === args.host);
      // A host whose run died before it could beat even once is as stuck as one that beats without a run.
      if (await anyStuck(ctx, mine, now)) await benchHost(ctx, await poolOf(ctx, team, repository), args.host, now);
      if (mine.filter((r) => r._id !== row?._id && !leaseExpired(r, now)).length >= limit) return { claimed: false as const, reason: "host_full" as const, lease: row ? view(row, now) : null };
      if (benchedHosts(await poolOf(ctx, team, repository), now).includes(args.host)) return { claimed: false as const, reason: "host_benched" as const, lease: row ? view(row, now) : null };
      // Taking a job over ends the only trace that its last host never started it, so that host is benched here.
      if (row?.host && row.host !== args.host && (await anyStuck(ctx, [row], now))) await benchHost(ctx, await poolOf(ctx, team, repository), row.host, now);
    }
    const holder = { status: "running" as const, claimed_by: runner, host: args.host, run_id: args.run_id, claimed_at: now, started_at: undefined, heartbeat_at: now, updated_at: now };
    if (!row) {
      // A pull request lease exists only once the webhook queued it (it takes a fork's only once cleared); a claim never makes one.
      if ((args.event ?? "push") !== "push") return { claimed: false as const, reason: "not_queued" as const, lease: null };
      const id = await ctx.db.insert("ci_leases", {
        workspace: teamKey(team), team_id: team, repository, sha, lane: args.lane, event: args.event ?? "push",
        ...(args.landing ? { landing: args.landing } : {}), ...(args.before ? { before: sha40(args.before) } : {}),
        ...holder, attempts: 1, queued_at: now,
      });
      await widenBelow(ctx, team, repository, args.lane, (await ctx.db.get(id))!);
      await postLeaseStatus(ctx, id);
      return { claimed: true as const, lease: view((await ctx.db.get(id))!, now) };
    }
    if (row.status === "running" && !leaseExpired(row, now)) {
      if (row.host === args.host && row.run_id === args.run_id) return { claimed: true as const, lease: view(row, now) };
      return { claimed: false as const, reason: "held" as const, lease: view(row, now) };
    }
    if (row.status === "queued" && (await endLeftProbe(ctx, row, now))) return { claimed: false as const, reason: "done" as const, lease: view((await ctx.db.get(row._id))!, now) };
    if (row.status === "done" && !args.again) return { claimed: false as const, reason: "done" as const, lease: view(row, now) };
    if (row.status === "running" && row.attempts >= MAX_ATTEMPTS && !args.again) {
      await takeBack(ctx, row, now);
      return { claimed: false as const, reason: "abandoned" as const, lease: view((await ctx.db.get(row._id))!, now) };
    }
    const takeover = row.status === "running" ? { ...displaced(row), taken_from: { host: row.host ?? "?", ...(row.run_id ? { run_id: row.run_id } : {}), heartbeat_at: row.heartbeat_at ?? 0 } } : {};
    await ctx.db.patch(row._id, { ...holder, ...takeover, attempts: row.attempts + 1, conclusion: undefined, closed_unrun: undefined, ...(args.before && !row.before ? { before: sha40(args.before) } : {}) });
    await widenBelow(ctx, team, repository, args.lane, (await ctx.db.get(row._id))!);
    await postLeaseStatus(ctx, row._id);
    return { claimed: true as const, lease: view((await ctx.db.get(row._id))!, now), ...(row.status === "running" ? { took_over: row.host ?? "?" } : {}) };
  },
});

/** The pool's hosts that get no job now: each lost one it showed no run for, and has shown none since. */
export const benchedHosts = (pool: Pick<Doc<"ci_pools">, "benched"> | null, now: number): string[] => (pool?.benched ?? []).filter((b) => b.at > now - BENCH_MS).map((b) => b.host);

/** Bench a host, or with no `at` let it have jobs again (a run of it showed, ciVerdicts.record). */
export async function benchHost(ctx: any, pool: Doc<"ci_pools"> | null, host: string, at?: number): Promise<void> {
  if (!pool || (at === undefined && !pool.benched?.some((b) => b.host === host))) return;
  const others = (pool.benched ?? []).filter((b) => b.host !== host);
  await ctx.db.patch(pool._id, { benched: at === undefined ? others : [...others, { host, at }] });
}

/**
 * Hosts the pool found up and claiming nothing (ciPool.ts DEAF_MS) get no job until a restart had its chance. One that
 * claimed since the pool looked works after all and is left alone. Returns the hosts benched: only those may be stopped.
 */
export const benchDeaf = internalMutation({
  args: { repository: v.string(), hosts: v.array(v.string()) },
  handler: async (ctx, args): Promise<string[]> => {
    const now = Date.now();
    const pools = await ctx.db.query("ci_pools").withIndex("by_repository", (q) => q.eq("repository", args.repository)).take(20);
    const working = new Set<string | undefined>();
    for (const lane of new Set(pools.flatMap((p) => p.lanes))) {
      const running = await ctx.db.query("ci_leases").withIndex("by_repository_lane_status", (q) => q.eq("repository", args.repository).eq("lane", lane).eq("status", "running")).take(200);
      for (const r of running) if (!leaseExpired(r, now)) working.add(r.host);
    }
    const deaf = args.hosts.filter((h) => !working.has(h));
    for (const { _id } of pools) for (const host of deaf) await benchHost(ctx, await ctx.db.get(_id), host, now);
    return deaf;
  },
});

/** A lease's displaced runs once its present one is among them. */
const displaced = (r: Doc<"ci_leases">) => (r.run_id ? { displaced: [...(r.displaced ?? []), r.run_id].slice(-20) } : {});

/**
 * A running lease leaves its host: queued again for another, or done as infra after MAX_ATTEMPTS claims. The run it had
 * no longer speaks for it either way (runRecorded, finish), and a host that never got it started is benched, whichever
 * way the job leaves: `unstarted` says so for one that just told us.
 */
async function takeBack(ctx: any, r: Doc<"ci_leases">, now: number, unstarted = false): Promise<"requeued" | "abandoned"> {
  const abandoned = r.attempts >= MAX_ATTEMPTS;
  if (POOL_RUNS_PER_HOST[r.repository] !== undefined && r.team_id && r.host && (unstarted || (await anyStuck(ctx, [r], now)))) await benchHost(ctx, await poolOf(ctx, r.team_id, r.repository), r.host, now);
  await ctx.db.patch(r._id, {
    ...(abandoned ? { status: "done", conclusion: "infra" } : { status: "queued", heartbeat_at: undefined }),
    ...displaced(r), host: undefined, run_id: undefined, taken_from: { host: r.host ?? "?", ...(r.run_id ? { run_id: r.run_id } : {}), heartbeat_at: r.heartbeat_at ?? 0 }, updated_at: now,
  });
  await postLeaseStatus(ctx, r._id);
  return abandoned ? "abandoned" : "requeued";
}

/** Whether a lease's run has recorded itself, which it does once it starts (cast ci run's first beat). The commit's row
 *  answers only for a lease claimed before `started_at` was kept: a later run of the same commit replaces that row. */
async function runShown(ctx: any, r: Doc<"ci_leases">): Promise<boolean> {
  if (r.started_at !== undefined) return true;
  const rows: Doc<"commit_ci">[] = await ctx.db.query("commit_ci").withIndex("by_repository_sha", (q: any) => q.eq("repository", r.repository).eq("sha", r.sha)).take(50);
  return rows.some((c) => c.workspace === r.workspace && c.kind === "runner" && (c.run_kind ?? "main") === (r.event === "push" ? "main" : "landing") && c.host === r.host && c.run_id === `castci-${r.run_id}`);
}

/** Whether one of these running leases has been held for NO_RUN_MS, its host alive or not, without its run starting. */
async function anyStuck(ctx: any, rows: Doc<"ci_leases">[], now: number): Promise<boolean> {
  for (const r of rows) if (r.status === "running" && r.claimed_at !== undefined && r.claimed_at < now - NO_RUN_MS && !(await runShown(ctx, r))) return true;
  return false;
}

/**
 * A run records itself (ciVerdicts.record): its lease is started and its host has jobs again. False when the job has
 * gone to another run, whose row this late one must not replace.
 */
export async function runRecorded(ctx: any, team: Id<"teams">, a: { repository: string; sha: string; run_kind: "main" | "landing"; host: string; run_id: string }): Promise<boolean> {
  if (POOL_RUNS_PER_HOST[a.repository] === undefined) return true;
  const now = Date.now();
  const of = (id: string | undefined) => id !== undefined && a.run_id === `castci-${id}`;
  const leases = ((await ctx.db.query("ci_leases").withIndex("by_repository_sha_lane", (q: any) => q.eq("repository", a.repository).eq("sha", a.sha.toLowerCase())).take(20)) as Doc<"ci_leases">[])
    .filter((l) => l.workspace === teamKey(team) && l.event === (a.run_kind === "main" ? "push" : "pull_request"));
  const own = leases.find((l) => of(l.run_id) && l.host === a.host);
  if (own) {
    if (own.started_at === undefined) await ctx.db.patch(own._id, { started_at: now });
    // Only a run going now shows that its host works: a finished one's report can come again after the host got stuck.
    if (own.status === "running") await benchHost(ctx, await poolOf(ctx, team, a.repository), a.host);
    return true;
  }
  return !leases.some((l) => of(l.taken_from?.run_id) || l.displaced?.some(of));
}

/**
 * End a red batch's split run (cli landingCi.ts, land-probe/<run>/<n>) whose landing no longer has the repository's
 * turn: another run holds it, so nobody reads the answer. The landing takes its own away as it ends, but one that was
 * killed cannot: on 2026-12-30 five were left, and the next landing waited for a machine behind them.
 */
async function endLeftProbe(ctx: any, row: Doc<"ci_leases">, now: number): Promise<boolean> {
  if (!row.landing?.startsWith("land-probe/") || !row.asked_run_id || row.askers?.length !== 1) return false;
  const holder = await leaseHolderRun(ctx, row.repository, now);
  if (!holder || holder === row.asked_run_id) return false;
  await closeUnrun(ctx, row, "its landing lost the repository's turn", now);
  if (row.run_id) await closeRunnerRows(ctx, row.repository, row.sha, (r) => r.host === row.host && r.run_id === `castci-${row.run_id}`, now);
  return true;
}

/**
 * The holder's run is alive. `held: false` means the sha is no longer its: the run should stop. Being alive holds a job
 * only for NO_RUN_MS: past that, with no run to show, the job goes back to the queue and the host is benched.
 */
export const heartbeat = mutation({
  args: { ...auth, ...key, host: v.string(), run_id: v.string() },
  handler: async (ctx, args) => {
    const { team, repository } = await runnerOf(ctx, args);
    const row = await leaseAt(ctx, team, repository, sha40(args.sha), args.lane, args.event ?? "push");
    if (!row || row.status !== "running" || row.host !== args.host || row.run_id !== args.run_id) return { held: false, holder: row?.host ?? null };
    const now = Date.now();
    if (POOL_RUNS_PER_HOST[repository] !== undefined && (await anyStuck(ctx, [row], now))) {
      await takeBack(ctx, row, now);
      console.warn(`ci pool: ${args.host} held ${row.sha.slice(0, 10)} (${row.lane}) for ${Math.round((now - row.claimed_at!) / 1000)}s with no run to show; taken back`);
      return { held: false, holder: null };
    }
    if (await endLeftProbe(ctx, row, now)) return { held: false, holder: null };
    await ctx.db.patch(row._id, { heartbeat_at: now, updated_at: now });
    return { held: true, holder: row.host };
  },
});

/**
 * The holder's run ended: the lease is done with its conclusion (success, failure, infra, or not_triggered). One not run
 * because its branch is gone or does not hold the commit waits again when it was asked for on another (lib/ciClosing.ts).
 * `unstarted` as on a release.
 */
export const finish = mutation({
  args: { ...auth, ...key, host: v.string(), run_id: v.string(), conclusion: v.string(), unstarted: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const { team, repository } = await runnerOf(ctx, args);
    const row = await leaseAt(ctx, team, repository, sha40(args.sha), args.lane, args.event ?? "push");
    if (!row || row.host !== args.host || row.run_id !== args.run_id) return { finished: false, holder: row?.host ?? null };
    const now = Date.now();
    if (args.unstarted && POOL_RUNS_PER_HOST[repository] !== undefined) await benchHost(ctx, await poolOf(ctx, team, repository), args.host, now);
    const unrun = args.conclusion === "refused" || args.conclusion.startsWith("superseded");
    if (!(unrun && row.status === "running" && (await onNextHead(ctx, row, now)))) {
      await ctx.db.patch(row._id, { status: "done", conclusion: args.conclusion, heartbeat_at: now, updated_at: now });
      await postLeaseStatus(ctx, row._id);
    }
    await supersedeJudged(ctx, team, repository, args.lane, row, args.conclusion);
    // A run that ended without judging the commit records no verdict of its own: its row, if it got as far as one,
    // ends infra rather than reading as running forever.
    if (args.conclusion === "infra" || unrun) await closeRunnerRows(ctx, repository, row.sha, (r) => r.host === row.host && r.run_id === `castci-${row.run_id}`, now);
    return { finished: true, holder: row.host };
  },
});

/** A commit's runner rows still in progress that `which` names end infra: their run is gone without a verdict. */
async function closeRunnerRows(ctx: any, repository: string, sha: string, which: (r: Doc<"commit_ci">) => boolean, now: number): Promise<number> {
  const ci: Doc<"commit_ci">[] = await ctx.db.query("commit_ci").withIndex("by_repository_sha", (q: any) => q.eq("repository", repository).eq("sha", sha)).take(50);
  let closed = 0;
  for (const r of ci) {
    if (r.kind !== "runner" || r.status === "completed" || !which(r)) continue;
    await ctx.db.patch(r._id, { status: "completed", conclusion: "infra", updated_at: now });
    closed++;
  }
  return closed;
}

/** The holder gives the sha back unrun: queued again for the next host. `unstarted` says that it could not start the run
 *  (ciPoolHost.ts, ciRun/command.ts), which benches it; without, it had a reason that is not its own fault (it is shutting down). */
export const release = mutation({
  args: { ...auth, ...key, host: v.string(), run_id: v.string(), unstarted: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const { team, repository } = await runnerOf(ctx, args);
    const row = await leaseAt(ctx, team, repository, sha40(args.sha), args.lane, args.event ?? "push");
    if (!row || row.status !== "running" || row.host !== args.host || row.run_id !== args.run_id) return { released: false };
    // Only where that benches the host: elsewhere the same host would take the job again until its attempts ran out.
    if (args.unstarted && POOL_RUNS_PER_HOST[repository] !== undefined) {
      await takeBack(ctx, row, Date.now(), true);
      return { released: true };
    }
    await ctx.db.patch(row._id, { status: "queued", host: undefined, run_id: undefined, heartbeat_at: undefined, updated_at: Date.now() });
    await postLeaseStatus(ctx, row._id);
    return { released: true };
  },
});

/**
 * The pool controller saw these hosts leave the running state (a spot reclaim, a stop): each lease one of them holds is
 * queued again at once for another host, rather than after its heartbeat ages past LEASE_TTL_MS, or ends infra once it
 * has died MAX_ATTEMPTS times. Their runner rows still in progress end infra, so the commit reads as unjudged rather
 * than running forever, until the next host's verdict replaces them.
 */
export const requeueHostLeases = internalMutation({
  args: { repository: v.string(), hosts: v.array(v.string()) },
  handler: async (ctx, args) => {
    if (!args.hosts.length) return { requeued: 0, abandoned: 0, rows: 0 };
    const now = Date.now();
    const gone = new Set(args.hosts);
    let requeued = 0;
    let abandoned = 0;
    const shas = new Set<string>();
    for (const l of ["linux", "darwin"] as const) {
      const running: Doc<"ci_leases">[] = await ctx.db.query("ci_leases").withIndex("by_repository_lane_status", (q: any) => q.eq("repository", args.repository).eq("lane", l).eq("status", "running")).take(200);
      for (const r of running) {
        if (!r.host || !gone.has(r.host)) continue;
        if ((await takeBack(ctx, r, now)) === "abandoned") abandoned++;
        else requeued++;
        shas.add(r.sha);
      }
    }
    let rows = 0;
    for (const sha of shas) rows += await closeRunnerRows(ctx, args.repository, sha, (r) => !!r.host && gone.has(r.host), now);
    return { requeued, abandoned, rows };
  },
});

/** The most requests one answer of `pending` holds, whatever limit is asked for. */
const PENDING_MAX = 1000;

/**
 * What waits for a host on a lane: queued shas, and running ones whose holder stopped heartbeating. First the landing
 * runs the repository lease holder's flow run asked for (its landing commit, a batch's probes), then main runs, then
 * every other landing, each oldest first, cut at the limit. The holder's CI is what every run in the lease line waits
 * on, while a waiter's pre-lease CI waits on nothing yet: served oldest first among landings, waiters' requests took the
 * hosts and Union's holder waited 16 min for one on 2026-12-20, with five runs behind it. Main's come next because they
 * are few (queueHeads) and the other landings are not: listed last, main's newest commit was cut off behind 200 waiting
 * landings and its mark came 10 min late on 2026-12-29. Main's newest always has a place (shownOf). `waiting` counts
 * each kind, shown or not (`at_least`: more than one read takes), main's as the runs it needs rather than its commits;
 * `more` says something waits that is not shown: a host that does not see a landing never starts it.
 */
export const pending = query({
  args: { ...auth, repository: v.string(), lane, limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const { team, repository } = await teamOf(ctx, args);
    const now = Date.now();
    const limit = Math.min(args.limit ?? 50, PENDING_MAX);
    const line = { workspace: teamKey(team), repository, lane: args.lane };
    const waiting = await waitingOn(ctx, line, now, Math.max(limit, WAITING_READ));
    // The holder's own requests are read from their own index too, so a long line of older landings cannot hide them.
    const holderRun = await leaseHolderRun(ctx, repository, now);
    const asked: Doc<"ci_leases">[] = holderRun ? await ctx.db.query("ci_leases").withIndex("by_asked_run_status", (q: any) => q.eq("asked_run_id", holderRun).eq("status", "queued")).take(50) : [];
    const landings = new Map(waiting.landings.map((r) => [r._id, r]));
    for (const r of asked) if (r.workspace === line.workspace && r.repository === repository && r.lane === args.lane && r.event === "pull_request") landings.set(r._id, r);
    const all = oldest([...landings.values()]);
    const isHeld = (r: Doc<"ci_leases">) => !!holderRun && r.asked_run_id === holderRun;
    const rows = shownOf(all.filter(isHeld), waiting.pushes, all.filter((r) => !isHeld(r)), limit);
    const more = waiting.more.landing || waiting.more.main || rows.length < all.length + waiting.pushes.length;
    return {
      repository, lane: args.lane, more, leases: rows.map((r) => view(r, now)), running: waiting.live.map((r) => view(r, now)),
      waiting: {
        landing: { count: all.length, at_least: waiting.more.landing },
        main: { count: waiting.pushes.length, at_least: waiting.more.main },
        more,
      },
    };
  },
});

/** The flow run holding the repository's lease now (repoLeases.ts), if a run holds it. */
async function leaseHolderRun(ctx: any, repository: string, now: number): Promise<string | null> {
  const row = await ctx.db.query("repo_leases").withIndex("by_repository", (q: any) => q.eq("repository", repository)).first();
  return row?.token && row.expires_at > now && row.holder_run_id ? row.holder_run_id : null;
}

/**
 * The CI pools' demand, for the pool controller (a Convex cron, ct-103162): per pool and lane, how many shas wait for a
 * host (queued, or running with a dead holder) and since when. A host should be awake while `waiting` is above 0.
 */
export const demand = internalQuery({
  args: { repository: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const pools: Doc<"ci_pools">[] = args.repository
      ? await ctx.db.query("ci_pools").withIndex("by_repository", (q: any) => q.eq("repository", args.repository)).take(20)
      : await ctx.db.query("ci_pools").take(200);
    const out = [];
    for (const pool of pools) {
      for (const l of pool.lanes) {
        const { landings, pushes, live } = await waitingOn(ctx, { workspace: pool.workspace, repository: pool.repository, lane: l }, now);
        const waiting = [...landings, ...pushes];
        const benched = new Set(benchedHosts(pool, now));
        if (POOL_RUNS_PER_HOST[pool.repository] !== undefined) for (const r of [...live, ...waiting.filter((w) => w.status === "running")]) if (r.host && (await anyStuck(ctx, [r], now))) benched.add(r.host);
        out.push({
          repository: pool.repository, team_id: pool.team_id ?? null, lane: l, waiting: waiting.length, running: live.length,
          oldest_queued_at: waiting.length ? Math.min(...waiting.map((r) => r.queued_at)) : null,
          ...(benched.size ? { benched_hosts: [...benched] } : {}),
          ...(pool.benched?.length ? { doubted_hosts: pool.benched.map((b) => b.host) } : {}),
          ...(landings.length ? { landing_since: Math.min(...landings.map(claimableSince)) } : {}),
          busy_hosts: [...new Set(live.map((r) => r.host).filter(Boolean))],
        });
      }
    }
    return out;
  },
});

/** Queue what the pool controller saw land on the branch (ciPool.ts watchMain), oldest first, and keep its tip as the head seen. */
export const queueWatched = internalMutation({
  args: { team_id: v.id("teams"), repository: v.string(), commits: v.array(v.object({ sha: v.string(), before: v.optional(v.string()) })) },
  handler: async (ctx, args): Promise<{ queued: number }> => {
    const pool = await poolOf(ctx, args.team_id, args.repository);
    const tip = args.commits.at(-1)?.sha;
    if (!pool || !tip) return { queued: 0 };
    let queued = 0;
    for (const l of pool.lanes) queued += await enqueueCommits(ctx, args.team_id, args.repository, l, "push", args.commits, { tip, look: true });
    await ctx.db.patch(pool._id, { seen_head: tip });
    return { queued };
  },
});
