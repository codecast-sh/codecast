// Our own CI runner's verdict as a GitHub commit status (`codecast/<runner name>` for the main run, and
// `codecast/<runner name>-<kind>` for every other kind of run, statusContext), posted through codecast's GitHub
// App each time `cast ci record` stores a run, a main run or a landing candidate's, and through the run's lease before
// that (ciLeases.ts): pending the moment a commit is queued, again when a host claims it, and what a lease that ends
// without a verdict means (superseded, not triggered, abandoned). A workflow that must know the
// verdict (Union's deploy.yml) reads the commit's status with its own GITHUB_TOKEN, whoever dispatched it, and a
// branch ruleset can require the context. A lease's status that GitHub refused, that got no answer or whose
// job has not started is posted again every few minutes until GitHub took it (repostDue). What a commit's status is
// comes from one place, commitStatusFrom, read from what is stored right before every post and again after it. A commit
// without a lease has nothing that keeps its status due: a run started by hand on it (post) and a fork refused its
// lease (ciForkGate) post when it happens, and one GitHub refuses is not tried again. The status is a copy
// for GitHub's readers: codecast's own decisions read commit_ci (deployTargetsCi.ts deployCiRows).

import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { GITHUB, rest } from "./lib/githubRest";
import { siteUrl } from "./lib/siteUrl";
import { getSystemConfig, jobQueueChecksOn } from "./lib/systemConfigRead";
import { statusesRefusal } from "./changeApprovals";
import { teamKey } from "./deployTargetsCi";
import { installationRoutingRepoTo } from "./githubApp";
import { getInstallationToken } from "./lib/githubAppToken";

export type CommitStatus = { state: "pending" | "success" | "failure" | "error"; description: string; context: string };
/** How long a lease's change may wait for GitHub to take its status before the check posts it again. */
export const MARK_GRACE_MS = 2 * 60_000;
export type RunKind = NonNullable<Doc<"commit_ci">["run_kind"]>;

/**
 * The context a run's status posts under. The main run's verdict keeps `codecast/<name>`, the context GitHub's readers
 * (Union's deploy.sh, a branch ruleset) take as the commit's verdict; any other kind posts beside it as
 * `codecast/<name>-<kind>` (`codecast/union-ci-landing`). GitHub keeps one status per context, so a landing run on a
 * sha main already judged must not share the main run's context: its refusal or failure would replace the pass.
 */
export function statusContext(name: string, runKind: RunKind | undefined): string {
  return !runKind || runKind === "main" ? `codecast/${name}` : `codecast/${name}-${runKind}`;
}

/** The kind of run a lease asks for: a pull request head or Land's candidate is a landing run, a push the main run. */
export const leaseRunKind = (lease: Pick<Doc<"ci_leases">, "event">): RunKind => (lease.event === "pull_request" ? "landing" : "main");

/** How a status names its run: the runner alone for the main run, `<name> landing run` for any other. */
const runLabel = (name: string, runKind: RunKind | undefined) => (!runKind || runKind === "main" ? name : `${name} ${runKind} run`);

/** GitHub caps a status description at 140 characters. */
export const fit = (s: string) => (s.length <= 140 ? s : `${s.slice(0, 139)}…`);

/**
 * The status a runner row reads as: pending while it runs, success or failure once it judged the commit, and error
 * when the runner broke (infra), which is no verdict on the commit.
 */
export function commitStatusOf(row: Pick<Doc<"commit_ci">, "name" | "status" | "conclusion" | "host" | "jobs" | "run_kind">): CommitStatus {
  const context = statusContext(row.name, row.run_kind);
  const who = runLabel(row.name, row.run_kind);
  if (row.status !== "completed") return { state: "pending", description: fit(`${row.run_kind === "landing" ? who : `${row.name} run`} in progress${row.host ? ` on ${row.host}` : ""}`), context };
  if (row.conclusion === "success") return { state: "success", description: fit(`${who} passed`), context };
  if (row.conclusion === "infra") return { state: "error", description: fit(`${who} could not judge this commit: the runner broke`), context };
  const failed = (row.jobs ?? []).filter((j) => j.conclusion && j.conclusion !== "success" && j.conclusion !== "skipped").map((j) => j.name);
  return { state: "failure", description: fit(`${who} failed${failed.length ? `: ${failed.join(", ")}` : ""}`), context };
}

const runKindArg = v.optional(v.union(v.literal("main"), v.literal("landing")));

/** Whether a stored runner row is a run of `runKind` (a row from before run_kind was stored is a main run). */
export const isRunOfKind = (row: Pick<Doc<"commit_ci">, "run_kind">, runKind: RunKind | undefined) => (row.run_kind ?? "main") === (runKind ?? "main");

export const storedRunnerRow = internalQuery({
  args: { team_id: v.id("teams"), repository: v.string(), sha: v.string(), name: v.string(), run_kind: runKindArg },
  handler: async (ctx, args): Promise<Doc<"commit_ci"> | null> => {
    const rows: Doc<"commit_ci">[] = await ctx.db.query("commit_ci").withIndex("by_repository_sha", (q: any) => q.eq("repository", args.repository).eq("sha", args.sha)).take(50);
    return rows.find((r) => r.kind === "runner" && r.name === args.name && r.workspace === teamKey(args.team_id) && isRunOfKind(r, args.run_kind)) ?? null;
  },
});

/** The run id `cast ci` records for the run that holds a lease. */
const recordedRunId = (l: { run_id?: string }) => (l.run_id ? `castci-${l.run_id}` : null);

type RunRef = { team_id: Id<"teams">; repository: string; sha: string; name: string; run_kind?: RunKind };

/** The leases of the status a stored run posts under, whichever run it is; none when the pool was never asked for the commit. */
async function leasesOfRun(ctx: any, of: RunRef): Promise<Doc<"ci_leases">[]> {
  const workspace = teamKey(of.team_id);
  // Another name (a darwin lane's, a partial run's) posts under a context no lease writes.
  if ((await runnerName(ctx, workspace, of.repository)) !== of.name) return [];
  return await leasesOfStatus(ctx, { workspace, repository: of.repository, sha: of.sha, kind: of.run_kind ?? "main" });
}

/** One lease of a stored run's status, or null. */
export const leaseOfRun = internalQuery({
  args: { team_id: v.id("teams"), repository: v.string(), sha: v.string(), name: v.string(), run_kind: runKindArg },
  handler: async (ctx, args): Promise<Id<"ci_leases"> | null> => (await leasesOfRun(ctx, args))[0]?._id ?? null,
});

/** A stored run changed (ciVerdicts.record): its commit's status is due, so a post that is lost or refused is made again. */
export async function markRunDue(ctx: any, of: RunRef): Promise<void> {
  for (const l of await leasesOfRun(ctx, of)) await ctx.db.patch(l._id, { mark_due_at: Date.now() + MARK_GRACE_MS, mark_tries: undefined, mark_error: undefined });
}

const sameStatus = (a: Pick<CommitStatus, "state" | "description">, b: Pick<CommitStatus, "state" | "description">) => a.state === b.state && a.description === b.description;

/**
 * Post a stored run's status on its commit. On a commit with a lease that is the lease's status, from both
 * (commitStatusFrom). Without one it is the stored row's, read again after each answer or none, and posted again
 * while it changed meanwhile. A repository the App cannot write statuses on is skipped with the reason.
 */
export const post = internalAction({
  args: { team_id: v.id("teams"), user_id: v.id("users"), repository: v.string(), sha: v.string(), name: v.string(), run_kind: runKindArg },
  handler: async (ctx, args): Promise<Sent> => {
    const run = { team_id: args.team_id, repository: args.repository, sha: args.sha, name: args.name, run_kind: args.run_kind };
    let last: { status: CommitStatus; came: Sent | null; error: unknown } | null = null;
    for (let round = 0; ; round++) {
      const lease: Id<"ci_leases"> | null = await ctx.runQuery(internal.ciStatus.leaseOfRun, run);
      if (lease) return await postMark(ctx, lease);
      const row: Doc<"commit_ci"> | null = await ctx.runQuery(internal.ciStatus.storedRunnerRow, run);
      if (!row) return { posted: false, reason: "no runner row at that commit" };
      const status = commitStatusOf(row);
      if (last && (round > 4 || sameStatus(last.status, status))) {
        if (last.came) return last.came;
        throw last.error;
      }
      const installation: Doc<"github_app_installations"> | null = await ctx.runQuery(internal.githubApp.getInstallationForRepo, { repository: args.repository, user_id: args.user_id as Id<"users">, team_id: args.team_id });
      if (!installation) return { posted: false, reason: `codecast's GitHub App does not cover ${args.repository}` };
      try {
        last = { status, came: await sendStatus(ctx, installation.installation_id, args.repository, args.sha, status), error: null };
      } catch (error) {
        last = { status, came: null, error };
      }
    }
  },
});

/** How long GitHub may take to answer a status post. */
const POST_LIMIT_MS = 15_000;

/** Mint the installation's token and post `status` on the commit, linking the commit's CI page. */
export async function sendStatus(ctx: any, installationId: number, repository: string, sha: string, status: CommitStatus): Promise<{ posted: boolean; reason?: string; state?: string }> {
  const minted: { token: string; permissions?: Record<string, string> } = await getInstallationToken(ctx, { installation_id: installationId });
  const refusal = statusesRefusal(minted.permissions);
  if (refusal) return { posted: false, reason: refusal };
  const target_url = `${siteUrl()}/ci/${repository}/${sha}`;
  const r = await rest(`${GITHUB}/repos/${repository}/statuses/${sha}`, minted.token, { method: "POST", body: { ...status, target_url }, timeout_ms: POST_LIMIT_MS });
  if (r.status >= 300) return { posted: false, reason: `GitHub answered ${r.status}: ${r.text ?? JSON.stringify(r.json ?? "").slice(0, 200)}` };
  return { posted: true, state: status.state };
}

/**
 * The status a lease reads as, under the pool's runner name and its run kind's context. Every state posts, so a lease always closes the pending it
 * opened under its own context: success and failure plainly (commitStatusFrom prefers the stored runner row's status,
 * which names the failed jobs),
 * superseded and abandoned leases as errors (no verdict, and none coming), and a not_triggered lease as a success
 * whose description begins "not triggered", as GitHub reads a required check that was skipped; a reader that wants
 * the parent commit's verdict reads that prefix. A refusal, and any conclusion codecast does not know, is an error:
 * readers act on the state alone, so nothing that judged no commit may read as a pass.
 */
export function leaseStatusOf(lease: Pick<Doc<"ci_leases">, "status" | "host" | "conclusion" | "event"> & Partial<Pick<Doc<"ci_leases">, "verdict_from">>, name: string): CommitStatus {
  const runKind = leaseRunKind(lease);
  const context = statusContext(name, runKind);
  const who = runLabel(name, runKind);
  const running = runKind === "main" ? `${name} run` : who;
  const say = (state: CommitStatus["state"], description: string): CommitStatus => ({ state, description: fit(description), context });
  if (lease.status === "queued") return say("pending", `${running} queued`);
  if (lease.status === "running") return say("pending", `${running} running${lease.host ? ` on ${lease.host}` : ""}`);
  const c = lease.conclusion ?? "";
  // A main lease that took its commit's passed landing run (ciLeases.ts adoptLanding) says where the pass came from.
  if (c === "success") return say("success", lease.verdict_from ? `${who} passed on its landing run` : `${who} passed`);
  if (c === "failure") return say("failure", `${who} failed`);
  if (c === "infra") return say("error", `${who} could not judge this commit: the runner broke`);
  if (c === "not_triggered") return say("success", "not triggered: no CI job runs for this change");
  if (c.startsWith("superseded")) return say("error", runKind === "main" ? c : `${who} ${c}`);
  // A host that refused to run the commit (a push off the pool's branch, a landing head from outside the repository that
  // would run with its secrets) judged nothing, and green would read as a pass: it stays an error, saying so.
  if (c === "refused") return say("error", `${who} refused to run this commit`);
  // Any other ending, or none, is an error too: GitHub and Land read only the state, so an ending codecast does not
  // know must never read as a pass.
  return say("error", `${who} ended ${c || "without a verdict"}`);
}

const SEVERITY: Record<CommitStatus["state"], number> = { failure: 3, error: 2, pending: 1, success: 0 };

type LeaseWord = Parameters<typeof leaseStatusOf>[0] & Partial<Pick<Doc<"ci_leases">, "run_id" | "lane" | "claimed_at" | "queued_at" | "updated_at">>;
type RowWord = Parameters<typeof commitStatusOf>[0] & Partial<Pick<Doc<"commit_ci">, "run_id" | "started_at" | "updated_at">>;
const isVerdict = (conclusion: string | undefined) => conclusion === "success" || conclusion === "failure";

/**
 * One commit's status of one run kind from all of its leases (a pool with several lanes runs one per lane, under one context) and the
 * stored runner row: the worst lease decides, a failure over an error over pending over success, so a lane still
 * queued or passed never hides another lane's failure. A failure or a pass `cast ci record` already stored posts that
 * row's status, which names the failed jobs; a pass outranks "not triggered".
 *
 * The row stands in for a lease when it is the commit's newer word:
 * - the lease's own run's verdict, recorded before the run ends its lease, or after the lease was given up as infra;
 * - the verdict of a run no lease asked for (one started by hand). It outranks a lease that ended without one, whenever
 *   that was, and between two verdicts the run that started later decides, as recordCommitCi orders them. A commit
 *   queued again after it waits for the new run.
 * - such a run while it goes on, when it is newer than the lease's last change.
 * A run by hand counts for the linux lane, whose name it bears, as a part of its own when that lane has no lease, and not
 * while the pool is running the commit itself. A row that ended infra judged nothing and never stands in.
 */
export function commitStatusFrom(leases: LeaseWord[], row: RowWord | null, name: string): CommitStatus | null {
  if (!leases.length) return null;
  const judged = row?.status === "completed" && isVerdict(row.conclusion);
  const byHand = !!row?.run_id && !leases.some((l) => recordedRunId(l) === row.run_id) && (judged || row.status !== "completed");
  const standsIn = (l: LeaseWord): boolean => {
    if (!row?.run_id) return false;
    if (recordedRunId(l) === row.run_id) return judged;
    if (!byHand || l.lane === "darwin" || l.status === "running") return false;
    if (!judged) return (row.updated_at ?? 0) > (l.updated_at ?? 0);
    if (l.status === "queued") return (row.updated_at ?? 0) > (l.queued_at ?? 0);
    return !isVerdict(l.conclusion) || (row.started_at ?? 0) >= (l.claimed_at ?? l.queued_at ?? 0);
  };
  const all = leases.map((l) => (standsIn(l) ? commitStatusOf(row!) : leaseStatusOf(l, name)));
  if (byHand && leases.every((l) => l.lane === "darwin")) all.push(commitStatusOf(row!));
  const worst = all.reduce((a, b) => (SEVERITY[b.state] > SEVERITY[a.state] || (b.state === a.state && b.state === "success" && !b.description.startsWith("not triggered")) ? b : a));
  const recorded = row && row.status === "completed" ? commitStatusOf(row) : null;
  return recorded && recorded.state === worst.state && isVerdict(worst.state) ? recorded : worst;
}

/** Every lease whose verdict goes into one status: a commit's of one kind of run, one per lane. */
async function leasesOfStatus(ctx: any, of: { workspace: string; repository: string; sha: string; kind: RunKind }): Promise<Doc<"ci_leases">[]> {
  const rows: Doc<"ci_leases">[] = await ctx.db.query("ci_leases").withIndex("by_repository_sha_lane", (q: any) => q.eq("repository", of.repository).eq("sha", of.sha)).take(10);
  return rows.filter((l) => l.workspace === of.workspace && leaseRunKind(l) === of.kind);
}

const statusOf = (l: Doc<"ci_leases">) => ({ workspace: l.workspace, repository: l.repository, sha: l.sha, kind: leaseRunKind(l) });

/** The name a pool's runner records and posts under; null when it names none. */
async function runnerName(ctx: any, workspace: string, repository: string): Promise<string | null> {
  const pools: Doc<"ci_pools">[] = await ctx.db.query("ci_pools").withIndex("by_repository", (q: any) => q.eq("repository", repository)).take(10);
  return pools.find((p) => p.workspace === workspace)?.name ?? null;
}

/** What a lease's status is made from (commitStatusFrom): every lease of it, the runner row stored for it, and the runner's name. */
async function statusParts(ctx: any, lease: Doc<"ci_leases">): Promise<{ leases: Doc<"ci_leases">[]; row: Doc<"commit_ci"> | null; name: string | null }> {
  const name = await runnerName(ctx, lease.workspace, lease.repository);
  const leases = await leasesOfStatus(ctx, statusOf(lease));
  const rows: Doc<"commit_ci">[] = name ? await ctx.db.query("commit_ci").withIndex("by_repository_sha", (q: any) => q.eq("repository", lease.repository).eq("sha", lease.sha)).take(50) : [];
  const row = rows.find((r) => r.kind === "runner" && r.name === name && r.workspace === lease.workspace && isRunOfKind(r, leaseRunKind(lease))) ?? null;
  return { leases, row, name };
}

/**
 * A lease with what posting its commit's status needs: every lease of the same commit and kind in its team (one per
 * lane), the runner row `cast ci record` stored for it, the pool's runner name, and the App installation for the team.
 */
export const leaseForPost = internalQuery({
  args: { lease_id: v.id("ci_leases") },
  handler: async (ctx, args): Promise<{ lease: Doc<"ci_leases">; leases: Doc<"ci_leases">[]; row: Doc<"commit_ci"> | null; name: string | null; installation_id: number | null } | null> => {
    const lease = await ctx.db.get(args.lease_id);
    if (!lease || !lease.team_id) return null;
    const parts = await statusParts(ctx, lease);
    const installation = await installationRoutingRepoTo(ctx as any, lease.repository, lease.team_id);
    return { lease, ...parts, installation_id: installation?.installation_id ?? null };
  },
});

/** The newest change across a commit's leases and its runner row: a post that saw an older one posts again. */
const stamp = (r: { leases: Doc<"ci_leases">[]; row: Doc<"commit_ci"> | null }) => Math.max(0, r.row?.updated_at ?? 0, ...r.leases.map((l) => l.updated_at));

type LeaseRead = { lease: Doc<"ci_leases">; leases: Doc<"ci_leases">[]; row: Doc<"commit_ci"> | null; name: string | null; installation_id: number | null };
type Sent = { posted: boolean; reason?: string; state?: string };

/** Post a lease's commit status as its leases and verdict stand when this runs; a pool that names no runner posts nothing. */
async function postMark(ctx: any, leaseId: Id<"ci_leases">): Promise<Sent> {
  const readLease = (): Promise<LeaseRead | null> => ctx.runQuery(internal.ciStatus.leaseForPost, { lease_id: leaseId });
  let read = await readLease();
  if (!read) return { posted: false, reason: "no such lease" };
  // Leaves on the leases what came of it: GitHub's mark, or why it has none.
  const settle = (r: LeaseRead, came: { sent?: CommitStatus; taken?: boolean; error?: string; never?: boolean }) => ctx.runMutation(internal.ciStatus.settleMark, {
    leases: r.leases.map((l) => ({ id: l._id, due: l.mark_due_at })),
    ...(came.sent ? { sent: { state: came.sent.state, description: came.sent.description } } : {}),
    ...(came.taken ? { taken: true } : {}),
    ...(came.error ? { error: came.error.slice(0, 300) } : {}),
    ...(came.never ? { never: true } : {}),
  });
  const refuse = async (r: LeaseRead, reason: string, came: { sent?: CommitStatus; never?: boolean } = {}): Promise<Sent> => {
    await settle(r, { ...came, error: reason });
    return { posted: false, reason };
  };
  if (!read.name) return await refuse(read, "the pool names no runner (registerPool name)", { never: true });
  if (read.installation_id === null) return await refuse(read, `codecast's GitHub App does not route ${read.lease.repository} to this team`);
  // Each change of a lease schedules its own post, and they run side by side: a claim's "running" can reach GitHub
  // after the finish that followed it seconds later. So a post reads the commit's leases again once GitHub answered,
  // and posts again while any moved on meanwhile: the last status GitHub holds is the commit's state as it stands.
  for (let round = 0; ; round++) {
    const status = commitStatusFrom(read.leases, read.row, read.name!);
    if (!status) return { posted: false, reason: "no lease at that commit" };
    let sent: Sent;
    try {
      sent = await sendStatus(ctx, read.installation_id!, read.lease.repository, read.lease.sha, status);
    } catch (err) {
      await settle(read, { sent: status, error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    if (!sent.posted) return await refuse(read, sent.reason ?? "GitHub did not take it", { sent: status });
    await settle(read, { sent: status, taken: true });
    const now = await readLease();
    if (!now || stamp(now) === stamp(read) || round >= 4) return sent;
    read = now;
  }
}

export const postLease = internalAction({
  args: { lease_id: v.id("ci_leases") },
  handler: async (ctx, args): Promise<Sent> => await postMark(ctx, args.lease_id),
});

/**
 * Record what came of a post on the leases it was made from: `sent` is the status it carried, `taken` whether GitHub
 * answered that it has it, `never` a pool whose leases post nothing at all.
 *
 * GitHub has what it should once it took the status the commit has now, and the leases are no longer due. A refusal
 * keeps them due. A post that carried anything else is outdated, and may have reached GitHub last whatever came of it,
 * also when nothing answered: the leases are made due anew. Anew, not left as they were, because a newer post still on
 * its way settles only the due time it read, so it cannot take back what this one found.
 */
export const settleMark = internalMutation({
  args: {
    leases: v.array(v.object({ id: v.id("ci_leases"), due: v.optional(v.number()) })),
    sent: v.optional(v.object({ state: v.string(), description: v.string() })),
    taken: v.optional(v.boolean()),
    error: v.optional(v.string()),
    never: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<null> => {
    let first: Doc<"ci_leases"> | null = null;
    for (const l of args.leases) first ??= await ctx.db.get(l.id);
    if (!first) return null;
    const { leases, row, name } = await statusParts(ctx, first);
    const now = name ? commitStatusFrom(leases, row, name) : null;
    const outdated = !!args.sent && !!now && !sameStatus(now, args.sent);
    const read = new Map(args.leases.map((l) => [l.id, l.due]));
    for (const l of leases) {
      const settled = (args.taken || args.never) && !outdated && read.has(l._id) && read.get(l._id) === l.mark_due_at;
      await ctx.db.patch(l._id, {
        ...(read.has(l._id) ? { mark_error: args.error, ...(args.taken && args.sent ? { posted: { ...args.sent, at: Date.now() } } : {}) } : {}),
        ...(settled ? { mark_due_at: undefined, mark_tries: undefined } : {}),
        ...(outdated ? (l.mark_due_at === undefined ? { mark_due_at: Date.now() + MARK_GRACE_MS, mark_tries: undefined } : { mark_due_at: l.mark_due_at + 1 }) : {}),
      });
    }
    return null;
  },
});

/** The wait before a status is posted again, doubling with each try up to an hour. */
const againIn = (tries: number) => Math.min(MARK_GRACE_MS * 2 ** tries, 60 * 60_000);
/** Tries before a status is given up, about four hours in: a commit GitHub does not have, an App that lost its access. */
export const MARK_TRIES_MAX = 8;
/** Commits one pass posts, one request each. */
const REPOST_MAX = 10;

// Leases that changed before mark_due_at existed never became due, so a status already late when this shipped would stay
// lost. The first passes after the deploy make them due, once, in whatever room the due ones leave. To delete, with its
// system_config row, once that row reads "done".
/** system_config key: the time the catch-up reaches back to while it runs, "done" after. */
export const CATCH_UP_KEY = "ci_marks_catch_up";
const CATCH_UP_MS = 4 * 60 * 60_000;
/** How long before that a lease may have been queued and still be found. */
const CATCH_UP_QUEUED_MS = 24 * 60 * 60_000;

/** Up to `room` more leases to post, one per status: main's and the landings a flow asked for, then other pull requests, the newest change first. */
async function catchUp(ctx: any, room: number, taken: Set<string>): Promise<Doc<"ci_leases">[]> {
  const at = await getSystemConfig(ctx, CATCH_UP_KEY);
  if (at === "done" || room <= 0) return [];
  const now = Date.now();
  const since = at === null ? now - CATCH_UP_MS : Number(at);
  if (at === null) await ctx.db.insert("system_config", { key: CATCH_UP_KEY, value: String(since), updated_at: now });
  const recent: Doc<"ci_leases">[] = await ctx.db.query("ci_leases").withIndex("by_creation_time", (q: any) => q.gte("_creationTime", since - CATCH_UP_QUEUED_MS)).order("desc").take(500);
  // Any post since the deploy leaves its word on the lease, so none is caught up twice.
  const silent = recent.filter((l) => l.team_id && l.updated_at >= since && l.mark_due_at === undefined && l.posted === undefined && l.mark_error === undefined);
  if (!silent.length) {
    const row = await ctx.db.query("system_config").withIndex("by_key", (q: any) => q.eq("key", CATCH_UP_KEY)).unique();
    await ctx.db.patch(row._id, { value: "done", updated_at: now });
    return [];
  }
  const rank = (l: Doc<"ci_leases">) => (l.event === "push" || l.asked_run_id ? 0 : 1);
  const picked: Doc<"ci_leases">[] = [];
  for (const l of silent.sort((a, b) => rank(a) - rank(b) || b.updated_at - a.updated_at)) {
    if (picked.length >= room) break;
    if (taken.has(statusKey(l))) continue;
    taken.add(statusKey(l));
    picked.push(l);
  }
  return picked;
}

/** One status on GitHub: a commit's of one kind of run. */
const statusKey = (l: Doc<"ci_leases">) => `${l.workspace} ${l.repository} ${l.sha} ${leaseRunKind(l)}`;

/** The leases whose status is due again, one per commit and kind of run, each put off to its next try before it is made. */
export const takeDueMarks = internalMutation({
  args: {},
  handler: async (ctx): Promise<Id<"ci_leases">[]> => {
    if (!(await jobQueueChecksOn(ctx))) return [];
    const now = Date.now();
    const due: Doc<"ci_leases">[] = await ctx.db.query("ci_leases").withIndex("by_mark_due", (q: any) => q.gt("mark_due_at", 0).lte("mark_due_at", now)).take(REPOST_MAX);
    const picked = new Map<string, Id<"ci_leases">>();
    for (const l of due) {
      const tries = (l.mark_tries ?? 0) + 1;
      if (tries > MARK_TRIES_MAX) {
        console.error(`ci status: ${l.repository} ${l.sha.slice(0, 10)} never got its status after ${MARK_TRIES_MAX} tries: ${l.mark_error ?? "no answer recorded"}`);
        await ctx.db.patch(l._id, { mark_due_at: undefined });
        continue;
      }
      await ctx.db.patch(l._id, { mark_due_at: now + againIn(tries), mark_tries: tries });
      picked.set(statusKey(l), l._id);
    }
    for (const l of await catchUp(ctx, REPOST_MAX - due.length, new Set(picked.keys()))) {
      await ctx.db.patch(l._id, { mark_due_at: now + againIn(1), mark_tries: 1 });
      picked.set(statusKey(l), l._id);
    }
    return [...picked.values()];
  },
});

/**
 * The check behind every post (crons.ts): a lease whose latest change GitHub has not taken MARK_GRACE_MS on is posted
 * again. It posts from the cron's own run rather than scheduling a job per post, so it also catches a post still
 * waiting in the queue of scheduled jobs. Posting twice is harmless: GitHub reads the newest status of a context.
 */
export const repostDue = internalAction({
  args: {},
  handler: async (ctx): Promise<{ due: number; posted: number }> => {
    const ids: Id<"ci_leases">[] = await ctx.runMutation(internal.ciStatus.takeDueMarks, {});
    let posted = 0;
    for (const id of ids) {
      try {
        if ((await postMark(ctx, id)).posted) posted++;
      } catch (err) {
        console.error(`ci status: a post made again failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    return { due: ids.length, posted };
  },
});
