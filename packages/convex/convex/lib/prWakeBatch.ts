// A wake of a pull request's shepherd, from the event to the message.
//
// An event stores its reason and starts the pull request's chain with a short
// first wait (BATCH_FIRST_WAIT_MS), or joins the live one, so a review with six
// comments and a failed check is one message. When the chain fires, the whole
// session is looked at (lib/prWakePlan): a run of any pull request it shepherds
// means waiting on with the growing waits; otherwise every pull request of the
// session that waits goes out in one message, at most BATCH_MAX, the most urgent
// leading and its trigger running. See docs/architecture/pull-requests.md S2.

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { MAX_COMMENTS, QUIET_REASONS, TERMINAL_REASONS, buildBatchPrompt, buildWakePrompt, isCurrentWakeReason, isNoiseReason, pickWakeReason } from "./prWakePrompt";
import { gatherWakeContext } from "./prWakeContext";
import { liveNoiseStamps, needsWork, planWake, NOISE_PER_HOUR } from "./prWakePlan";
import { BATCH_FIRST_WAIT_MS, MAX_WAKE_RETRIES, PICKUP_GRACE_MS, chainLive, newChainMark, wakeRetryDelay } from "./prWakeRetry";
import { getPullRequest } from "./prParts";

type PR = Doc<"pull_requests">;
type Ctx = { db: any; scheduler?: any };
export type WakeDeps = {
  ensureTask: (ctx: Ctx, pr: PR) => Promise<Id<"agent_tasks"> | null>;
  patchTask: (ctx: Ctx, task: any, patch: Record<string, any>) => Promise<void>;
  refresh: (ctx: Ctx, conversationId: Id<"conversations">) => Promise<void>;
};
type Result = { woken: boolean; reason?: string };

// The rows one message may read for the comments and reviews of its pull requests. A mutation reads at most 16,000
// documents, and a pull request with a long thread is a few hundred: the lead always goes, the next ones only while
// this much is unspent, and the rest keep their reasons and their chain for the next message.
const BATCH_READ_BUDGET = 3000;

/** Is a run of this trigger going, or handed over a moment ago and not picked up yet? */
export const triggerBusy = (task: { status: string; run_at?: number } | null | undefined, now: number): boolean =>
  !!task && (task.status === "running" || (task.status === "scheduled" && task.run_at != null && now - task.run_at < PICKUP_GRACE_MS));

/** The trigger that carried this pull request's last wake: the lead's when one message covered several. */
export const wakeTaskId = (pr: Pick<PR, "shepherd_wake_task_id" | "shepherd_task_id">) => pr.shepherd_wake_task_id ?? pr.shepherd_task_id;

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((r, i) => r === b[i]);

export async function wakeSession(
  ctx: Ctx,
  deps: WakeDeps,
  prId: Id<"pull_requests">,
  reason: string,
  detail: string | undefined,
  attempt: number,
  chain: number | undefined,
): Promise<Result> {
  const pr = (await ctx.db.get(prId)) as PR | null;
  if (!pr) return { woken: false, reason: "no_pr" };
  const now = Date.now();
  if (attempt > 0 && chain == null) attempt = 0;
  if (attempt > 0 && chain !== pr.shepherd_wake_chain_until) return { woken: false, reason: "delivered" };
  // Nothing waits on a shepherd that is off or over: a reason left behind would
  // read as a chain in flight when the shepherd comes back.
  if (!pr.shepherd_enabled || !pr.shepherd_conversation_id || pr.state !== "open") {
    if (pr.shepherd_pending_reasons?.length || pr.shepherd_wake_chain_until != null) {
      await ctx.db.patch(prId, { shepherd_pending_reasons: [], shepherd_wake_chain_until: undefined });
    }
    return { woken: false, reason: !pr.shepherd_enabled || !pr.shepherd_conversation_id ? "disabled" : "terminal" };
  }
  if (QUIET_REASONS.has(reason) || TERMINAL_REASONS.has(reason)) return { woken: false, reason: "not_actionable" };
  if (attempt === 0 && isNoiseReason(reason) && pr.shepherd_wakes !== "everything") return { woken: false, reason: "not_actionable" };

  const taskId = await deps.ensureTask(ctx, pr);
  if (!taskId) {
    // Finished without the pull request hearing of it: stop showing it as watched.
    const spent = pr.shepherd_task_id ? await ctx.db.get(pr.shepherd_task_id) : null;
    if (spent && ["completed", "failed", "cancelled"].includes(spent.status)) await ctx.db.patch(prId, { shepherd_enabled: false });
    return { woken: false, reason: "no_task" };
  }

  // Remember this reason whether or not the wake goes out now: the message is
  // built from everything that waits, and the newest is rarely the most urgent.
  const stored = pr.shepherd_pending_reasons ?? [];
  const before = stored.filter((r) => isCurrentWakeReason(pr, r));
  const pending = [...before];
  if (!pending.includes(reason) && (attempt === 0 || isCurrentWakeReason(pr, reason))) pending.push(reason);
  if (pending.length === 0) {
    await ctx.db.patch(prId, { shepherd_pending_reasons: [], ...(attempt > 0 ? { shepherd_wake_chain_until: undefined } : {}) });
    return { woken: false, reason: "not_actionable" };
  }
  // A write only when the list changed, not on every try.
  const listChanged = !sameList(pending, stored);

  if (attempt === 0) {
    // An event joins the live chain, unless it needs work and the chain waits on news alone (held by the hourly limit,
    // or short of anything to do): that one starts its own.
    if (chainLive(pr.shepherd_wake_chain_until, now) && (isNoiseReason(reason) || needsWork(before))) {
      if (listChanged) await ctx.db.patch(prId, { shepherd_pending_reasons: pending });
      return { woken: false, reason: "joined" };
    }
    const mark = newChainMark(now);
    await ctx.db.patch(prId, { shepherd_pending_reasons: pending, shepherd_wake_chain_until: mark });
    await ctx.scheduler?.runAfter(BATCH_FIRST_WAIT_MS, internal.prShepherd.wake, { pr_id: prId, reason, detail, attempt: 1, chain: mark });
    return { woken: false, reason: "queued" };
  }

  if (listChanged) await ctx.db.patch(prId, { shepherd_pending_reasons: pending });
  return await fire(ctx, deps, pr, pending, reason, detail, attempt, chain!, now);
}

/** The chain of `pr` fired: look at the whole session, then wait, hold or send. */
async function fire(ctx: Ctx, deps: WakeDeps, pr: PR, pending: string[], reason: string, detail: string | undefined, attempt: number, chain: number, now: number): Promise<Result> {
  const prs: PR[] = await ctx.db
    .query("pull_requests")
    .withIndex("by_shepherd_conversation", (q: any) => q.eq("shepherd_conversation_id", pr.shepherd_conversation_id))
    .collect();
  prs.sort((a, b) => a.number - b.number || String(a._id).localeCompare(String(b._id)));

  const reasons = new Map<string, string[]>();
  for (const p of prs) {
    if (p._id === pr._id) reasons.set(String(p._id), pending);
    else if (p.shepherd_enabled && p.state === "open") reasons.set(String(p._id), (p.shepherd_pending_reasons ?? []).filter((r) => isCurrentWakeReason(p, r)));
  }
  let busy = false;
  for (const p of prs) {
    if (!p.shepherd_task_id || busy) continue;
    busy = triggerBusy(await ctx.db.get(p.shepherd_task_id), now);
  }
  const stamps = liveNoiseStamps(prs.map((p) => p.shepherd_noise_wakes), now);
  const plan = planWake({
    candidates: prs.filter((p) => reasons.has(String(p._id))).map((p, order) => ({ id: String(p._id), reasons: reasons.get(String(p._id))!, order })),
    busy,
    stamps,
  });

  if (plan.kind === "busy") {
    // Past the run's own limit it is not coming back: let go of the reasons and the mark, so nothing passes for a chain
    // in flight. The next wake rebuilds from the rows. Only this chain's own retry gets here with its number.
    if (attempt >= MAX_WAKE_RETRIES) {
      await ctx.db.patch(pr._id, { shepherd_pending_reasons: [], shepherd_wake_chain_until: undefined });
      return { woken: false, reason: "still_running" };
    }
    await ctx.scheduler?.runAfter(wakeRetryDelay(attempt), internal.prShepherd.wake, { pr_id: pr._id, reason, detail, attempt: attempt + 1, chain });
    return { woken: false, reason: "retry_scheduled" };
  }

  if (plan.kind === "hold") {
    // Only news waits and the hour is spent: one call when it allows another, not a poll. A new need for work starts a
    // chain of its own (the mark below stops this call).
    const mark = plan.at + 1000 + Math.random();
    await ctx.db.patch(pr._id, { shepherd_wake_chain_until: mark });
    await ctx.scheduler?.runAfter(plan.at - now + 1000, internal.prShepherd.wake, { pr_id: pr._id, reason, detail, attempt: 1, chain: mark });
    return { woken: false, reason: "limited" };
  }

  const byId = new Map(prs.map((p) => [String(p._id), p]));
  // The lead is the first that has a trigger to run on.
  const chosen = plan.chosen.map((c) => byId.get(c.id)!);
  let lead: PR | undefined;
  let leadTask: any = null;
  for (const p of chosen) {
    const id = await deps.ensureTask(ctx, p);
    if (id) { lead = p; leadTask = await ctx.db.get(id); break; }
  }
  if (!lead || !leadTask) return { woken: false, reason: "no_task" };
  const ordered = [lead, ...chosen.filter((p) => p !== lead)];

  const parts: Array<{ pr: PR; reasons: string[]; headline: string; input: any; context: Awaited<ReturnType<typeof gatherWakeContext>> }> = [];
  let rows = 0;
  for (const p of ordered) {
    if (parts.length > 0 && rows >= BATCH_READ_BUDGET) break;
    // Re-read immediately before building: a prompt that describes a head commit the branch has moved past sends the shepherd after the wrong commit.
    const fresh = ((await getPullRequest(ctx, p._id, ["merge", "checks"])) as PR | null) ?? p;
    const context = await gatherWakeContext(ctx, fresh);
    rows += context.rows;
    const own = reasons.get(String(p._id))!;
    const { headline, others } = pickWakeReason(own);
    // The detail belongs to the reason that was passed in. It only describes the headline when they are the same event.
    const input = { pr: fresh, ...context, reason: headline, detail: p._id === pr._id && headline === reason ? detail : undefined, other_reasons: others };
    parts.push({ pr: p, reasons: own, headline, input, context });
  }

  await deps.patchTask(ctx, leadTask, {
    prompt: parts.length === 1 ? buildWakePrompt(parts[0].input) : buildBatchPrompt(parts.map((x) => x.input)),
    status: "scheduled",
    run_at: now,
  });

  const noise = parts.every((x) => !needsWork(x.reasons));
  for (const x of parts) {
    // Stamp the page comments this message listed for the first time: only a word spoken after this moment can have answered them (lib/prOutstanding).
    for (const c of x.context.comments.slice(-MAX_COMMENTS)) {
      if (c.id && !c.file_path && !c.listed) await ctx.db.patch(c.id as Id<"review_comments">, { shepherd_listed_at: now });
    }
    await ctx.db.patch(x.pr._id, {
      shepherd_last_wake_at: now,
      shepherd_last_wake_reason: x.headline,
      shepherd_wake_count: (x.pr.shepherd_wake_count ?? 0) + 1,
      shepherd_wake_task_id: leadTask._id,
      // Handed over, so the slate is clean for whatever arrives next, and any chain still retrying finds its mark gone and stops.
      shepherd_pending_reasons: [],
      shepherd_wake_chain_until: undefined,
      ...(noise && x.pr === lead ? { shepherd_noise_wakes: [...liveNoiseStamps([x.pr.shepherd_noise_wakes], now), now].slice(-NOISE_PER_HOUR) } : {}),
    });
  }
  // This pull request's chain fired but it did not fit: it keeps its reasons, and its chain goes on.
  if (!parts.some((x) => x.pr._id === pr._id)) {
    await ctx.scheduler?.runAfter(wakeRetryDelay(attempt), internal.prShepherd.wake, { pr_id: pr._id, reason, detail, attempt: attempt + 1, chain });
  }

  await deps.refresh(ctx, pr.shepherd_conversation_id!);
  return { woken: true };
}
