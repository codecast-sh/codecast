// Queued landing requests nobody needs any more end by themselves, unrun, where that becomes known: GitHub reports the
// landing's branch deleted, the flow run that asked for it ends, or the same run asks for a newer commit of it. On
// 2026-12-28 forty-five requests of this kind had piled up in one queue and were ended by hand.
//
// Only a queued row is ever ended: a running one goes on to its verdict. The row reads `superseded: <why>`, never a
// pass, and carries `closed_unrun`, so the next plain request or webhook queues it afresh (ciLeases.ts). Nothing goes by
// age, and nothing sweeps old rows.
//
// `askers` says who still wants a request. It is kept only while flow runs alone have asked for it and every one of
// them is known; once a person, a pull request or an older CLI asks too it is gone for good, and no run's end closes
// that row.
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { MARK_GRACE_MS } from "./ciMarkGrace";
import { landAgainRefusal } from "./landAgain";
import { resumableRun } from "./runHold";

type Lease = Doc<"ci_leases">;

/** More runs than this asking for one commit: who still wants it is no longer kept, so it stays. */
const MAX_ASKERS = 20;
/** One run's or one branch's queued requests read at once; more than these stay for a host to end. */
const READ = 200;

/**
 * Post the lease's state on its commit as the GitHub status `codecast/<pool name>` (ciStatus.ts): pending from the
 * moment it is queued, so a reader on GitHub knows the commit waits for a verdict. Scheduled, so the write that changed
 * the lease never waits on GitHub; marked due, so a post that is lost or late is made again (ciStatus.repostDue).
 */
export const postLeaseStatus = async (ctx: any, lease: Id<"ci_leases">): Promise<void> => {
  await ctx.db.patch(lease, { mark_due_at: Date.now() + MARK_GRACE_MS, mark_tries: undefined, mark_error: undefined });
  await ctx.scheduler.runAfter(0, internal.ciStatus.postLease, { lease_id: lease });
};

/** Who asks for a request, a flow run or (none) anybody else, and on which branch. */
export type Ask = { runId?: string; landing?: string };

/** The askers once this one asks too: undefined when not every one of them is a known run. */
function askersWith(row: Lease, runId: string | undefined): string[] | undefined {
  if (!row.askers || !runId) return undefined;
  const all = [...row.askers.filter((id) => id !== runId), runId];
  return all.length > MAX_ASKERS ? undefined : all;
}

/** A request still queued or running is asked for once more: whoever asks now wants it too, and it keeps its place. */
export async function askedAgain(ctx: any, row: Lease, ask: Ask, now: number): Promise<void> {
  if (row.status === "done" || row.event !== "pull_request") return;
  const other = ask.landing && ask.landing !== row.landing && !row.fork_pr ? ask.landing : null;
  // A queued one runs on the branch asked for last, and the ones before still hold it if that one goes. A running one
  // keeps its branch, and the new one holds it should its host give it back.
  const landing = other && row.status === "queued" ? other : row.landing;
  await ctx.db.patch(row._id, {
    askers: askersWith(row, ask.runId), asked_at: now,
    ...(ask.runId && ask.runId !== row.asked_run_id ? { asked_run_id: ask.runId, updated_at: now } : {}),
    ...(other ? { landing, other_landings: [...new Set([...(row.other_landings ?? []), ...(row.landing ? [row.landing] : []), other])].filter((l) => l !== landing).slice(-MAX_ASKERS) } : {}),
  });
}

/** Queue a finished request afresh. One closed unrun forgets the run it was closed for when somebody else asks. */
export async function queueAfresh(ctx: any, row: Lease, ask: Ask, now: number): Promise<void> {
  await ctx.db.patch(row._id, {
    status: "queued", attempts: 0, conclusion: undefined, host: undefined, run_id: undefined, heartbeat_at: undefined, taken_from: undefined,
    closed_unrun: undefined, other_landings: undefined, askers: askersWith(row, ask.runId), queued_at: now, asked_at: now, updated_at: now,
    ...(ask.landing ? { landing: ask.landing } : {}), ...(ask.runId || row.closed_unrun ? { asked_run_id: ask.runId } : {}),
  });
  await postLeaseStatus(ctx, row._id);
}

async function closeUnrun(ctx: any, row: Lease, why: string, now: number): Promise<void> {
  await ctx.db.patch(row._id, { status: "done", conclusion: `superseded: ${why}`, closed_unrun: true, updated_at: now });
  await postLeaseStatus(ctx, row._id);
}

/**
 * Whether a run is over and nothing brings it back: completed with nothing left to resume, or cancelled by hand. Any
 * other failed run can be resumed, and one codecast cannot read may be alive.
 */
async function overForGood(ctx: any, runId: string): Promise<boolean> {
  const id = ctx.db.normalizeId("workflow_runs", runId);
  const run: Doc<"workflow_runs"> | null = id ? await ctx.db.get(id) : null;
  if (run?.status === "failed") return /^Cancelled by user\b/.test(run.fail_reason ?? "");
  return run?.status === "completed" && !resumableRun(run) && landAgainRefusal(run) !== null;
}

/** `runId` no longer needs the request: it is the last other run's that still may, or it ends. */
async function letGo(ctx: any, row: Lease, runId: string, why: string, now: number): Promise<boolean> {
  if (!row.askers) return false;
  const left: string[] = [];
  for (const id of row.askers) if (id !== runId && !(await overForGood(ctx, id))) left.push(id);
  if (left.length) await ctx.db.patch(row._id, { askers: left, asked_run_id: left.at(-1), updated_at: now });
  else await closeUnrun(ctx, row, why, now);
  return !left.length;
}

const queuedOfRun = async (ctx: any, runId: string): Promise<Lease[]> =>
  (await ctx.db.query("ci_leases").withIndex("by_asked_run_status", (q: any) => q.eq("asked_run_id", runId).eq("status", "queued")).take(READ)).filter((r: Lease) => r.event === "pull_request");

/** A run ended, as its row now says: what it still had queued ends with it, unless it can come back. How many ended. */
export async function closeRequestsOfEndedRun(ctx: any, runId: Id<"workflow_runs">, now: number): Promise<number> {
  const rows = await queuedOfRun(ctx, runId);
  if (!rows.length || !(await overForGood(ctx, runId))) return 0;
  const cancelled = (await ctx.db.get(runId))?.status === "failed";
  let closed = 0;
  for (const r of rows) if (await letGo(ctx, r, runId, `the run that asked for it ${cancelled ? "was cancelled" : "ended"}`, now)) closed++;
  return closed;
}

/**
 * A run asked for a commit of a landing nobody had asked for before: the older commits of the same landing it still had
 * queued are not what it lands any more.
 */
export async function closeOlderOfLanding(ctx: any, newer: Lease, runId: string, now: number): Promise<void> {
  for (const r of await queuedOfRun(ctx, runId)) {
    if (r._id === newer._id || r.workspace !== newer.workspace || r.repository !== newer.repository || r.lane !== newer.lane || r.landing !== newer.landing || r.other_landings?.length) continue;
    await letGo(ctx, r, runId, `the same run asked for ${newer.sha.slice(0, 10)} on ${newer.landing} since`, now);
  }
}

/**
 * GitHub reported a branch deleted: the requests queued for it end, as a host taking one would end it (cli
 * ciRun/command.ts landingRefusal). `pushedAt` is when, in seconds, by GitHub's clock (the push delivery's
 * repository.pushed_at). Only what was last asked for before it goes: a late or repeated delivery must not end a
 * request for a branch made again under the name. A fork's head is on another repository's branch.
 */
export async function closeDeletedLanding(ctx: any, o: { workspace: string; repository: string; branch: string; pushedAt: unknown }, now: number): Promise<number> {
  if (typeof o.pushedAt !== "number" || !Number.isFinite(o.pushedAt)) return 0;
  const deletedAt = o.pushedAt * 1000;
  const rows: Lease[] = await ctx.db.query("ci_leases").withIndex("by_workspace_repository_landing_status", (q: any) => q.eq("workspace", o.workspace).eq("repository", o.repository).eq("landing", o.branch).eq("status", "queued")).take(READ);
  let closed = 0;
  for (const r of rows) {
    if (r.event !== "pull_request" || r.fork_pr || (r.asked_at ?? r.queued_at) >= deletedAt) continue;
    const other = r.other_landings?.at(-1);
    if (other) {
      await ctx.db.patch(r._id, { landing: other, other_landings: r.other_landings!.slice(0, -1), updated_at: now });
      continue;
    }
    await closeUnrun(ctx, r, `its branch ${o.branch} was deleted`, now);
    closed++;
  }
  return closed;
}
