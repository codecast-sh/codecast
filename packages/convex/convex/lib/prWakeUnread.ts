// A message handed to a trigger that nobody has picked up yet.
//
// A wake sets the trigger's prompt and run_at; a machine that is asleep takes the
// run hours later. Until then the message is unread, and it is the only one a
// session may have: it is rebuilt whole, never overwritten by a message about
// one pull request, and never joined by a second trigger's message. This file
// says what unread means and gives the reasons back when the trigger carrying
// the message is stood down or moved before anyone read it.

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { isCurrentWakeReason } from "./prWakePrompt";
import { BATCH_FIRST_WAIT_MS, PICKUP_GRACE_MS, chainLive, newChainMark } from "./prWakeRetry";

type PR = Doc<"pull_requests">;
type Task = Pick<Doc<"agent_tasks">, "status" | "run_at" | "last_run_at" | "firing_claimed_at">;
type Ctx = { db: any; scheduler?: any };

/** The trigger that carried this pull request's last wake: the lead's when one message covered several. */
export const wakeTaskId = (pr: Pick<PR, "shepherd_wake_task_id" | "shepherd_task_id">) => pr.shepherd_wake_task_id ?? pr.shepherd_task_id;

/** Is a run of this trigger going, or handed over a moment ago and not picked up yet? */
export const triggerBusy = (task: { status: string; run_at?: number } | null | undefined, now: number): boolean =>
  !!task && (task.status === "running" || (task.status === "scheduled" && task.run_at != null && now - task.run_at < PICKUP_GRACE_MS));

/**
 * Has the message this pull request's last wake put on `task` not been read?
 *
 * The trigger is armed (scheduled, with a run_at) and no run has claimed it since the wake. A claim stamps
 * firing_claimed_at, and a finished run stamps last_run_at; a failed run's retry and a run parked at a usage limit
 * are scheduled with a run_at again but keep the claim's stamp, so they read as picked up: the run began, and its
 * session holds the message. An event trigger a run has finished has no run_at.
 */
export function unreadWake(pr: Pick<PR, "shepherd_last_wake_at">, task: Task | null | undefined): boolean {
  if (!task || task.status !== "scheduled" || task.run_at == null || pr.shepherd_last_wake_at == null) return false;
  return Math.max(task.last_run_at ?? 0, task.firing_claimed_at ?? 0) < pr.shepherd_last_wake_at;
}

/** Past its grace, an unread message is not a run to wait for any more: the next message takes it back. */
export const takeBackDue = (task: Task, now: number): boolean => now - task.run_at! >= PICKUP_GRACE_MS;

/** The reasons a pull request has again once its unread message is taken back: what it was woken for, if still true, then what waits. */
export function reasonsAfterTakeBack(pr: PR): string[] {
  const out: string[] = [];
  const last = pr.shepherd_last_wake_reason;
  if (last && isCurrentWakeReason(pr, last)) out.push(last);
  for (const r of pr.shepherd_pending_reasons ?? []) if (isCurrentWakeReason(pr, r) && !out.includes(r)) out.push(r);
  return out;
}

/**
 * `task` is about to be stood down or moved to another session. Every pull request of the session it serves, other
 * than `leaving`, whose wake sits unread on it gets its reason back and a chain in its own session, so its message is
 * built again and goes out on its own trigger. A run already going has read what it carries: nothing is returned.
 */
export async function returnUnreadWakes(ctx: Ctx, task: Doc<"agent_tasks">, leaving: Pick<PR, "_id">): Promise<number> {
  const home = task.originating_conversation_id;
  if (!home || task.status !== "scheduled" || task.run_at == null) return 0;
  const prs: PR[] = await ctx.db
    .query("pull_requests")
    .withIndex("by_shepherd_conversation", (q: any) => q.eq("shepherd_conversation_id", home))
    .collect();
  const now = Date.now();
  let given = 0;
  for (const p of prs) {
    if (p._id === leaving._id || wakeTaskId(p) !== task._id || !unreadWake(p, task)) continue;
    // The message that carried it is going away: the pull request no longer rides on this trigger.
    const reasons = p.shepherd_enabled && p.state === "open" ? reasonsAfterTakeBack(p) : [];
    const patch: Record<string, any> = { shepherd_wake_task_id: undefined };
    if (reasons.length === 0) {
      await ctx.db.patch(p._id, patch);
      continue;
    }
    patch.shepherd_pending_reasons = reasons;
    // A chain already live carries them; otherwise a new one starts, so the message is built again within the first wait.
    if (!chainLive(p.shepherd_wake_chain_until, now)) {
      const mark = newChainMark(now);
      patch.shepherd_wake_chain_until = mark;
      await ctx.scheduler?.runAfter(BATCH_FIRST_WAIT_MS, internal.prShepherd.wake, { pr_id: p._id, reason: reasons[0], attempt: 1, chain: mark });
    }
    await ctx.db.patch(p._id, patch);
    given++;
  }
  return given;
}

