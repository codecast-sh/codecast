// Queued landing requests nobody needs any more end by themselves, unrun, where that becomes known: GitHub reports the
// landing's branch deleted, the flow run that asked for it ends, or the same run asks for a newer commit of it. On
// 2026-12-28 forty-five requests of this kind had piled up in one queue and were ended by hand.
//
// A running row goes on to its verdict, but for a red batch's split (ciLeases.ts endLeftProbe) and one whose every asker
// gave it up by name (giveUpRequest). A row ended here reads `superseded: <why>`, never a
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

/** Who asks for a request, a flow run or (none) anybody else, and on which head: a branch, or a cleared fork's pull request. */
export type Ask = { runId?: string; landing?: string; forkPr?: number };

/**
 * A head a commit was asked for on, and when last: a branch of the repository or, with `fork_pr`, that pull request's
 * head. A host checks the commit against exactly one of the two (cli ciRun/command.ts landingRefusal), so the name and
 * the number always move together.
 */
type Head = NonNullable<Lease["other_landings"]>[number];

const sameHead = (a: Pick<Lease, "landing" | "fork_pr">, b: Pick<Lease, "landing" | "fork_pr">): boolean => a.landing === b.landing && a.fork_pr === b.fork_pr;
const askedHead = (ask: Ask, now: number): Head | null => (ask.landing ? { landing: ask.landing, ...(ask.forkPr ? { fork_pr: ask.forkPr } : {}), asked_at: now } : null);
/** The head a host tests the request on. */
const headOf = (row: Lease): Head | null => (row.landing ? { landing: row.landing, ...(row.fork_pr ? { fork_pr: row.fork_pr } : {}), asked_at: row.asked_at ?? row.queued_at } : null);
/** The fields that put a request on `head`, with `others` still holding it. */
const onHead = (head: Head, others: Head[]) => ({ landing: head.landing, fork_pr: head.fork_pr, asked_at: head.asked_at, other_landings: others.length ? others : undefined });

/** The askers once this one asks too: undefined when not every one of them is a known run. */
function askersWith(row: Lease, runId: string | undefined): string[] | undefined {
  if (!row.askers || !runId) return undefined;
  const all = [...row.askers.filter((id) => id !== runId), runId];
  return all.length > MAX_ASKERS ? undefined : all;
}

/** A request still queued or running is asked for once more: whoever asks now wants it too, and it keeps its place. */
export async function askedAgain(ctx: any, row: Lease, ask: Ask, now: number): Promise<void> {
  if (row.status === "done" || row.event !== "pull_request") return;
  const asked = askedHead(ask, now), current = headOf(row);
  const others = (row.other_landings ?? []).filter((h) => !asked || !sameHead(h, asked));
  // A queued one runs on the head asked for last, and the ones before still hold it if that one goes. A running one
  // keeps its head, and the new one holds it should its host give it back.
  const heads = !asked ? {}
    : !current || sameHead(current, asked) ? onHead(asked, others)
    : row.status === "queued" ? onHead(asked, [...others, current])
    : onHead(current, [...others, asked]);
  await ctx.db.patch(row._id, { askers: askersWith(row, ask.runId), ...(ask.runId && ask.runId !== row.asked_run_id ? { asked_run_id: ask.runId, updated_at: now } : {}), ...heads });
}

/**
 * The host found the head it was to test the commit on gone, or without the commit: another head it was asked for on
 * takes over, and the request waits again. False when there is none, and the request ends. Each time drops one head.
 */
export async function onNextHead(ctx: any, row: Lease, now: number): Promise<boolean> {
  const next = row.other_landings?.at(-1);
  if (row.event !== "pull_request" || !next) return false;
  await ctx.db.patch(row._id, { status: "queued", attempts: 0, host: undefined, run_id: undefined, heartbeat_at: undefined, updated_at: now, ...onHead(next, row.other_landings!.slice(0, -1)) });
  await postLeaseStatus(ctx, row._id);
  return true;
}

/** Queue a finished request afresh. One closed unrun forgets the run it was closed for when somebody else asks. */
export async function queueAfresh(ctx: any, row: Lease, ask: Ask, now: number): Promise<void> {
  const asked = askedHead(ask, now);
  await ctx.db.patch(row._id, {
    status: "queued", attempts: 0, conclusion: undefined, host: undefined, run_id: undefined, heartbeat_at: undefined, taken_from: undefined,
    closed_unrun: undefined, other_landings: undefined, askers: askersWith(row, ask.runId), queued_at: now, asked_at: now, updated_at: now,
    ...(asked ? onHead(asked, []) : {}), ...(ask.runId || row.closed_unrun ? { asked_run_id: ask.runId } : {}),
  });
  await postLeaseStatus(ctx, row._id);
}

export async function closeUnrun(ctx: any, row: Lease, why: string, now: number): Promise<void> {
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

/**
 * `runId` says it no longer needs this commit tested, whose answer is already known. Ended, queued or running, once no
 * other run wants it: a deleted branch is not enough to stop a running one, since a landing whose turn comes takes its
 * branch away a moment before it asks for the same commit again. One that anybody but a flow run asked for stays.
 */
export async function giveUpRequest(ctx: any, row: Lease, runId: string, now: number): Promise<boolean> {
  if (row.event !== "pull_request" || row.status === "done" || !row.askers?.includes(runId)) return false;
  return await letGo(ctx, row, runId, "every run that asked for it gave it up", now);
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
    if (r._id === newer._id || r.workspace !== newer.workspace || r.repository !== newer.repository || r.lane !== newer.lane || !sameHead(r, newer) || r.other_landings?.length) continue;
    await letGo(ctx, r, runId, `the same run asked for ${newer.sha.slice(0, 10)} on ${newer.landing} since`, now);
  }
}

/**
 * GitHub reported a branch deleted: the requests queued for it end, as a host taking one would end it (cli
 * ciRun/command.ts landingRefusal). `pushedAt` is when, in seconds, by GitHub's clock (the push delivery's
 * repository.pushed_at). Only what was last asked for on it before it goes: a late or repeated delivery must not end a
 * request for a branch made again under the name. A commit asked for on other heads too stays for them, and whichever
 * of its heads the branch was no longer holds it, so it is never handed on to a deleted one. A running one goes on: if
 * its host finds the branch gone, finish puts it on another (onNextHead). A fork's head is on another repository's
 * branch.
 */
export async function closeDeletedLanding(ctx: any, o: { workspace: string; repository: string; branch: string; pushedAt: unknown }, now: number): Promise<number> {
  if (typeof o.pushedAt !== "number" || !Number.isFinite(o.pushedAt)) return 0;
  const deletedAt = o.pushedAt * 1000;
  const isGone = (h: Head) => h.landing === o.branch && !h.fork_pr && h.asked_at < deletedAt;
  const onIt: Lease[] = await ctx.db.query("ci_leases").withIndex("by_workspace_repository_landing_status", (q: any) => q.eq("workspace", o.workspace).eq("repository", o.repository).eq("landing", o.branch).eq("status", "queued")).take(READ);
  // Few commits are asked for on more than one head, and only those rows have the field.
  const shared = async (status: Lease["status"]): Promise<Lease[]> => await ctx.db.query("ci_leases").withIndex("by_workspace_repository_status_others", (q: any) => q.eq("workspace", o.workspace).eq("repository", o.repository).eq("status", status).gt("other_landings", undefined)).take(READ);
  const rows = new Map([...onIt, ...(await shared("queued")), ...(await shared("running"))].map((r) => [r._id, r]));
  let closed = 0;
  for (const r of rows.values()) {
    const current = headOf(r);
    if (r.event !== "pull_request" || !current) continue;
    const others = (r.other_landings ?? []).filter((h) => !isGone(h));
    if (r.status === "running" || !isGone(current)) {
      if (others.length !== (r.other_landings?.length ?? 0)) await ctx.db.patch(r._id, onHead(current, others));
    } else if (others.length) await ctx.db.patch(r._id, { ...onHead(others.at(-1)!, others.slice(0, -1)), updated_at: now });
    else {
      await closeUnrun(ctx, r, `its branch ${o.branch} was deleted`, now);
      closed++;
    }
  }
  return closed;
}
