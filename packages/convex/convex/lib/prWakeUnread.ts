// A message handed to a trigger that no session has been given yet.
//
// A wake sets the trigger's prompt and run_at; a machine that is asleep takes the
// run hours later. Until the session has it the message is unread, and it is the only one a
// session may have: it is rebuilt whole, never overwritten by a message about
// one pull request, and never joined by a second trigger's message. This file
// says what unread means, and gives the reasons back (giveBackWakes) when the
// trigger carrying the message stops being able to deliver it as it stands.

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { firingDriven } from "@codecast/shared/contracts/triggerAgent";
import { triggerSpent } from "./agentTaskRows";
import { isCurrentWakeReason } from "./prWakeReasons";
import { isWatched, shepherdRowsOf, type WakeRow, type WakeRowId } from "./shepherdRows";
import { BATCH_FIRST_WAIT_MS, PICKUP_GRACE_MS, chainLive, newChainMark } from "./prWakeRetry";

type PR = WakeRow;
type Task = Pick<Doc<"agent_tasks">, "status" | "run_at" | "last_run_at" | "lease_holder" | "lease_expires_at">;
/** What a give-back reads of the trigger: its row as it was before the write that ended or paused it. */
export type HeldTrigger = Pick<Doc<"agent_tasks">, "_id" | "originating_conversation_id" | "status" | "run_at" | "last_run_at" | "lease_holder" | "lease_expires_at">;
type Ctx = { db: any; scheduler?: any };

/** The trigger that carried this pull request's last wake: the lead's when one message covered several. */
export const wakeTaskId = (pr: Pick<PR, "shepherd_wake_task_id" | "shepherd_task_id">) => pr.shepherd_wake_task_id ?? pr.shepherd_task_id;

/** Is a run of this trigger going, or handed over a moment ago and not picked up yet? */
export const triggerBusy = (task: { status: string; run_at?: number } | null | undefined, now: number): boolean =>
  !!task && (task.status === "running" || (task.status === "scheduled" && task.run_at != null && now - task.run_at < PICKUP_GRACE_MS));

/**
 * Does `task` still hold the message this pull request's last wake put on it, with no run having read it?
 *
 * Only a finished run proves that the message was sent, and it alone writes last_run_at. A claim does not: the machine
 * claims first and sends after, so a send that failed or a machine that went offline leaves the claim's stamp on a
 * trigger whose session got nothing. A trigger made by turning the shepherd off and on has finished no run either. The
 * price is that a comment the session did read may be listed once more there, or after a run that failed late.
 */
export function holdsUnread(pr: Pick<PR, "shepherd_last_wake_at">, task: Omit<Task, "run_at"> | null | undefined): boolean {
  if (!task || firingDriven(task, Date.now()) || pr.shepherd_last_wake_at == null) return false;
  return (task.last_run_at ?? 0) < pr.shepherd_last_wake_at;
}

/**
 * The same, and the message is still due to go out (a run_at). Without one nothing will deliver it, so there is nothing to
 * take or give back, only its comments to list again. The status is not asked here: a paused trigger holds its message for
 * a person, and a killed or cancelled one keeps the run_at it had.
 */
export const carriesUnread = (pr: Pick<PR, "shepherd_last_wake_at">, task: Task | null | undefined): boolean =>
  !!task && task.run_at != null && holdsUnread(pr, task);

/** The same, for a chain deciding whether to take the message back: only an armed trigger is taken from. A paused one is a person's choice. */
export const unreadWake = (pr: Pick<PR, "shepherd_last_wake_at">, task: Task | null | undefined): boolean =>
  !!task && task.status === "scheduled" && carriesUnread(pr, task);

/** Past its grace, an unread message is not a run to wait for any more: the next message takes it back. */
export const takeBackDue = (task: Task, now: number): boolean => now - task.run_at! >= PICKUP_GRACE_MS;

/**
 * The reasons a pull request has again once its unread message is taken back: everything it was woken for, those still
 * true, then what waits now. A row written before the full list was kept has only the headline.
 */
export function reasonsAfterTakeBack(pr: PR): string[] {
  const out: string[] = [];
  const headline = pr.shepherd_last_wake_reason ? [pr.shepherd_last_wake_reason] : [];
  for (const r of [...headline, ...(pr.shepherd_last_wake_reasons ?? []), ...(pr.shepherd_pending_reasons ?? [])]) if (isCurrentWakeReason(pr, r) && !out.includes(r)) out.push(r);
  return out;
}

/** The row of a pull request whose last wake reached nobody: no wake at all, except that what it stamped as listed was not (lib/prWakeContext). */
export const unheardWake = (pr: Pick<PR, "shepherd_last_wake_at">) => ({
  shepherd_wake_task_id: undefined, shepherd_last_wake_at: undefined, shepherd_last_wake_reason: undefined, shepherd_last_wake_reasons: undefined, shepherd_unheard_at: pr.shepherd_last_wake_at,
});

/** Start a chain for `p` unless one is live: its message is built within the first wait. */
async function startChain(ctx: Ctx, p: Pick<PR, "_id" | "shepherd_wake_chain_until">, reason: string, now: number): Promise<number | undefined> {
  if (chainLive(p.shepherd_wake_chain_until, now)) return undefined;
  const mark = newChainMark(now);
  await ctx.scheduler?.runAfter(BATCH_FIRST_WAIT_MS, internal.prShepherd.wake, { pr_id: p._id, reason, attempt: 1, chain: mark });
  return mark;
}

/**
 * `task` can no longer deliver the message it holds: it is stood down or moved, paused by a person, or was killed and
 * brought back. Every pull request of the session whose wake sits unread on it, except `except`, gets its reason back
 * and a chain, to ride on its own trigger, and its stamps of that wake are cleared: the wake reached nobody, so
 * nothing may read it as a wake that did (the next try judges its reviews against every review, so one the session
 * never heard is not dropped; a review it did read may be named a second time, which is the cheaper mistake).
 * A pull request that is turned off gets nothing: when this runs after an undo, every trigger the undo re-armed has
 * turned its pull request on again already (the give-back runs after that write commits). One that is off only because
 * its session is killed keeps its stamps, so the undo can still tell what it was not told. Returns how many.
 */
export async function giveBackWakes(ctx: Ctx, task: HeldTrigger, opts: { except?: WakeRowId } = {}): Promise<number> {
  const home = task.originating_conversation_id;
  if (!home) return 0;
  const prs: PR[] = await shepherdRowsOf(ctx, home);
  const now = Date.now();
  let given = 0;
  for (const p of prs) {
    if (p._id === opts.except || wakeTaskId(p) !== task._id || !carriesUnread(p, task)) continue;
    if (p.state === "open" && !p.shepherd_enabled && p.shepherd_task_id && (await ctx.db.get(p.shepherd_task_id))?.canceled_on_kill_at) continue;
    const reasons = p.state === "open" && p.shepherd_enabled ? reasonsAfterTakeBack(p) : [];
    const patch: Record<string, any> = { ...unheardWake(p) };
    if (reasons.length > 0) {
      patch.shepherd_pending_reasons = reasons;
      const mark = await startChain(ctx, p, reasons[0], now);
      if (mark !== undefined) patch.shepherd_wake_chain_until = mark;
      given++;
    }
    await ctx.db.patch(p._id, patch);
  }
  return given;
}

/** A leaving follower, or one that ended: the message it rode on is built again without it. The trigger may be the lead's or any other. */
export async function releaseFollower(ctx: Ctx, pr: PR): Promise<void> {
  const id = pr.shepherd_wake_task_id;
  if (!id || id === pr.shepherd_task_id) return;
  const carrier = await ctx.db.get(id);
  // A spent carrier delivers nothing. The others had their reasons back when it ended, or are killed with it and read this row at the undo.
  if (!carrier || triggerSpent(carrier.status) || !carriesUnread(pr, carrier)) return;
  await giveBackWakes(ctx, carrier, { except: pr._id });
  // Nothing of the old message goes out: the ones it covered ride on their own message now.
  await ctx.db.patch(carrier._id, { run_at: undefined });
}

/** The pull request whose own trigger this is. */
export async function ownerOf(ctx: Ctx, task: Pick<HeldTrigger, "_id" | "originating_conversation_id">): Promise<PR | undefined> {
  const home = task.originating_conversation_id;
  if (!home) return undefined;
  const prs: PR[] = await shepherdRowsOf(ctx, home);
  return prs.find((p) => p.shepherd_task_id === task._id);
}

/**
 * Re-armed after a kill: its pull request may have ridden on a trigger that does not come back, because the lead merged,
 * closed, moved or was turned off while the session was killed. That trigger still holds the message, so its reasons are given back from there.
 */
export async function giveBackFromSpentCarrier(ctx: Ctx, task: HeldTrigger): Promise<void> {
  const id = (await ownerOf(ctx, task))?.shepherd_wake_task_id;
  const carrier = id && id !== task._id ? await ctx.db.get(id) : null;
  if (carrier && triggerSpent(carrier.status)) await giveBackWakes(ctx, carrier);
}

/** Resumed after a pause: the owner's reasons, given back at the pause, start their chain again. */
export async function wakeOwnerAgain(ctx: Ctx, task: HeldTrigger): Promise<void> {
  const owner = await ownerOf(ctx, task);
  if (!owner?.shepherd_enabled || owner.state !== "open") return;
  const reasons = (owner.shepherd_pending_reasons ?? []).filter((r) => isCurrentWakeReason(owner, r));
  if (reasons.length === 0) return;
  // Its first chain fired while the trigger was paused and found nothing to run on: the mark only looks live, so a new one starts.
  const mark = newChainMark(Date.now());
  await ctx.scheduler?.runAfter(BATCH_FIRST_WAIT_MS, internal.prShepherd.wake, { pr_id: owner._id, reason: reasons[0], attempt: 1, chain: mark });
  await ctx.db.patch(owner._id, { shepherd_wake_chain_until: mark });
}

/**
 * A trigger ended and it was not a kill: a pull request the person's machine watches is read only while it is shepherded,
 * so its row goes, and the card it sat on is read again (`refresh`). Run after the write that ended the trigger, when
 * whatever else that write did is over: a row that was bound again meanwhile has a live trigger of its own, and one
 * that endWatch or `watch off` already deleted is not there. A kill never gets here (agentTaskRows followShepherdTrigger
 * hands back nothing for one): its row stays, disabled, for the undo.
 */
export async function dropSpentWatch(ctx: Ctx, id: WakeRowId, refresh: (ctx: any, conversationId: Id<"conversations">) => Promise<unknown>): Promise<void> {
  const row = await ctx.db.get(id);
  if (!row || !isWatched(row)) return;
  const task = row.shepherd_task_id ? await ctx.db.get(row.shepherd_task_id) : null;
  if (task && !triggerSpent(task.status)) return;
  await ctx.db.delete(id);
  if (row.shepherd_conversation_id) await refresh(ctx, row.shepherd_conversation_id);
}
