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
import { BATCH_FIRST_WAIT_MS, ELSEWHERE_WAIT_MS, MAX_WAKE_RETRIES, chainLive, newChainMark, pickupWait, wakeRetryDelay } from "./prWakeRetry";
import { holdsUnread, reasonsAfterTakeBack, takeBackDue, triggerBusy, unheardWake, unreadWake, wakeTaskId } from "./prWakeUnread";
import { isWatched, readWakeRow, shepherdRowsOf, type WakeRow, type WakeRowId } from "./shepherdRows";
import { stampWatchedListed } from "./watchedPrContext";

type PR = WakeRow;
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

export { triggerBusy, wakeTaskId };

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((r, i) => r === b[i]);

export async function wakeSession(
  ctx: Ctx,
  deps: WakeDeps,
  prId: WakeRowId,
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
    // Off because its session was killed: the reasons wait for the undo, which starts the chain again (prShepherd.handBack).
    const killed = pr.state === "open" && !!pr.shepherd_conversation_id && !!pr.shepherd_task_id && !!(await ctx.db.get(pr.shepherd_task_id))?.canceled_on_kill_at;
    if (pr.shepherd_pending_reasons?.length || pr.shepherd_wake_chain_until != null) {
      await ctx.db.patch(prId, { ...(killed ? {} : { shepherd_pending_reasons: [] }), shepherd_wake_chain_until: undefined });
    }
    return { woken: false, reason: !pr.shepherd_enabled || !pr.shepherd_conversation_id ? "disabled" : "terminal" };
  }
  if (QUIET_REASONS.has(reason) || TERMINAL_REASONS.has(reason)) return { woken: false, reason: "not_actionable" };
  if (attempt === 0 && isNoiseReason(reason) && pr.shepherd_wakes !== "everything") return { woken: false, reason: "not_actionable" };

  const taskId = await deps.ensureTask(ctx, pr);
  if (!taskId) {
    // Finished without the pull request hearing of it: stop showing it as watched.
    const spent = pr.shepherd_task_id ? await ctx.db.get(pr.shepherd_task_id) : null;
    if (spent && ["completed", "failed", "cancelled"].includes(spent.status)) {
      // A watched row is there only while it is shepherded: nobody reads it any more, so it goes.
      if (isWatched(pr as any)) {
        await ctx.db.delete(prId);
        if (pr.shepherd_conversation_id) await deps.refresh(ctx, pr.shepherd_conversation_id);
        return { woken: false, reason: "no_task" };
      }
      await ctx.db.patch(prId, { shepherd_enabled: false });
    }
    // A paused trigger ends this chain here: its mark must not pass for a live one after the resume.
    if (attempt > 0) await ctx.db.patch(prId, { shepherd_wake_chain_until: undefined });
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

// Reviews a reason can stand for: the ones that came after the pull request's last wake.
const REVIEW_REASONS = new Set(["review_submitted", "changes_requested", "approved"]);

/**
 * The session already heard every review this reason can stand for (codecast handed each to it directly): nothing is
 * left to say. A pull request whose last wake no session was given is judged against every review, because what that wake said
 * never reached anybody: R1 in the message nobody read, R2 handed over directly, must not leave R1 untold. The price is
 * a review the session did read being named a second time, which is cheaper than losing one.
 */
const heardDirectly = (reason: string, pr: PR, stamps: Array<{ submitted_at: number; delivered: boolean }>, untold: boolean): boolean => {
  if (!REVIEW_REASONS.has(reason)) return false;
  const newer = stamps.filter((r) => untold || r.submitted_at > (pr.shepherd_last_wake_at ?? 0));
  return newer.length > 0 && newer.every((r) => r.delivered);
};

/** The chain of `pr` fired: look at the whole session, then wait, hold or send. */
async function fire(ctx: Ctx, deps: WakeDeps, pr: PR, pending: string[], reason: string, detail: string | undefined, attempt: number, chain: number, now: number): Promise<Result> {
  const prs: PR[] = await shepherdRowsOf(ctx, pr.shepherd_conversation_id!);
  prs.sort((a, b) => a.number - b.number || String(a._id).localeCompare(String(b._id)));

  const reasons = new Map<string, string[]>();
  for (const p of prs) {
    if (p._id === pr._id) reasons.set(String(p._id), pending);
    else if (p.shepherd_enabled && p.state === "open") reasons.set(String(p._id), (p.shepherd_pending_reasons ?? []).filter((r) => isCurrentWakeReason(p, r)));
  }

  // Every trigger that holds or carries a message of the session: its own and the one that carried its last wake.
  const triggers = new Map<string, any>();
  const triggerOf = async (id: Id<"agent_tasks"> | undefined) => {
    if (!id) return null;
    if (!triggers.has(String(id))) triggers.set(String(id), await ctx.db.get(id));
    return triggers.get(String(id));
  };
  let busy = false;
  // Waiting on a run that is going is not waiting on a machine to pick a message up: the first has a limit, the second does not.
  let running = false;
  const runs = new Set<string>();
  // When the oldest of those messages was handed over: a chain waiting on a machine looks less often the longer it has waited.
  let unreadSince: number | undefined;
  // The messages nobody picked up, by the trigger that carries them: past the grace they are taken back below.
  const unread = new Map<string, PR[]>();
  // The pull requests whose last wake no session was given, taken back or not: what it listed counts as not listed.
  const untold = new Set<string>();
  for (const p of prs) {
    for (const id of new Set([p.shepherd_task_id, wakeTaskId(p)])) {
      const task = await triggerOf(id);
      if (triggerBusy(task, now)) busy = true;
      if (task?.status === "running") { running = true; runs.add(String(id)); }
    }
    const carrier = await triggerOf(wakeTaskId(p));
    if (holdsUnread(p, carrier)) untold.add(String(p._id));
    if (carrier && unreadWake(p, carrier)) unreadSince = Math.min(unreadSince ?? carrier.run_at, carrier.run_at);
    if (carrier && unreadWake(p, carrier) && takeBackDue(carrier, now)) unread.set(String(carrier._id), [...(unread.get(String(carrier._id)) ?? []), p]);
  }
  // A pull request whose message is taken back speaks for what it was woken for, still true or not, and what has come since.
  const takenBack = new Set<string>();
  if (!busy) {
    for (const members of unread.values()) {
      for (const p of members) {
        if (!p.shepherd_enabled || p.state !== "open") continue;
        takenBack.add(String(p._id));
        if (p._id === pr._id) continue;
        reasons.set(String(p._id), reasonsAfterTakeBack(p));
      }
    }
    // The firing pull request's list is the one this try built; its last wake joins it.
    if (takenBack.has(String(pr._id))) {
      reasons.set(String(pr._id), [...reasonsAfterTakeBack(pr).filter((r) => !pending.includes(r)), ...pending]);
    }
  }

  // A pull request whose trigger cannot run (paused by a person, spent) is not told in someone else's message either.
  const cut = new Map<string, { p: PR; reasons: string[] }>();
  const taskIds = new Map<string, Id<"agent_tasks"> | null>();
  for (const p of prs) {
    if (!reasons.get(String(p._id))?.length) continue;
    const id = await deps.ensureTask(ctx, p);
    taskIds.set(String(p._id), id);
    if (!id && p._id !== pr._id) {
      // It rode on a message that is rebuilt without it: what it was woken for waits for its trigger to run again.
      if (takenBack.delete(String(p._id))) cut.set(String(p._id), { p, reasons: reasons.get(String(p._id))! });
      reasons.delete(String(p._id));
    }
  }
  // What waits that no message says yet: a taken-back pull request with nothing new adds nothing to rebuild.
  const news = new Set(prs.filter((p) => p._id === pr._id || (p.shepherd_pending_reasons ?? []).some((r) => isCurrentWakeReason(p, r))).map((p) => String(p._id)));

  const stamps = liveNoiseStamps(prs.map((p) => p.shepherd_noise_wakes), now);
  const plan = planWake({
    candidates: prs.filter((p) => reasons.has(String(p._id))).map((p, order) => ({ id: String(p._id), reasons: reasons.get(String(p._id))!, order })),
    busy,
    stamps,
  });

  // The message already out says everything chosen, and nothing new waits for it: it stays, and this waits for a pickup.
  const standing = plan.kind === "send" && takenBack.size > 0 && plan.chosen.every((c) => takenBack.has(c.id) && !news.has(c.id));

  if (plan.kind === "busy" || standing) {
    // Past the run's own limit it is not coming back: let go of the reasons and the mark, so nothing passes for a chain
    // in flight. The next wake rebuilds from the rows. Only this chain's own retry gets here with its number.
    // A message waiting for a machine to pick it up has no limit: the chain looks again, ever less often (pickupWait), and once the grace is over the message is taken back.
    // A run of another pull request's trigger is not this one's to outlast: its comment waits for the machine, however long, and goes out when the run ends.
    const pickup = !running;
    // That is so for a message they shared as well, which rode on the other's trigger.
    const elsewhere = running && !runs.has(String(pr.shepherd_task_id));
    if (!pickup && !elsewhere && attempt >= MAX_WAKE_RETRIES) {
      await ctx.db.patch(pr._id, { shepherd_pending_reasons: [], shepherd_wake_chain_until: undefined });
      return { woken: false, reason: "still_running" };
    }
    const wait = pickup ? pickupWait(unreadSince == null ? 0 : now - unreadSince) : elsewhere && attempt >= MAX_WAKE_RETRIES ? ELSEWHERE_WAIT_MS : wakeRetryDelay(attempt);
    await ctx.scheduler?.runAfter(wait, internal.prShepherd.wake, { pr_id: pr._id, reason, detail, attempt: pickup || (elsewhere && attempt >= MAX_WAKE_RETRIES) ? attempt : attempt + 1, chain });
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
  const chosen = plan.chosen.map((c) => byId.get(c.id)!);
  const parts: Array<{ pr: PR; reasons: string[]; headline: string; input: any; context: Awaited<ReturnType<typeof gatherWakeContext>> }> = [];
  const heard: PR[] = [];
  let rows = 0;
  for (const p of chosen) {
    if (parts.length > 0 && rows >= BATCH_READ_BUDGET) break;
    // Re-read immediately before building: a prompt that describes a head commit the branch has moved past sends the shepherd after the wrong commit.
    const fresh = (await readWakeRow(ctx, p._id, ["merge", "checks"])) ?? p;
    // What a wake nobody read had listed counts as not listed: the last one, or one whose reasons were given back.
    const context = await gatherWakeContext(ctx, fresh, untold.has(String(p._id)) ? p.shepherd_last_wake_at : p.shepherd_unheard_at);
    rows += context.rows;
    // A review the session was handed directly has nothing left to say, even when its wake was already in the chain.
    const own = reasons.get(String(p._id))!.filter((r) => !heardDirectly(r, p, context.review_stamps, untold.has(String(p._id))));
    if (own.length === 0) { heard.push(p); continue; }
    const { headline, others } = pickWakeReason(own);
    // The detail belongs to the reason that was passed in. It only describes the headline when they are the same event.
    const input = { pr: fresh, ...context, reason: headline, detail: p._id === pr._id && headline === reason ? detail : undefined, other_reasons: others };
    parts.push({ pr: p, reasons: own, headline, input, context });
  }
  // The carriers of the messages taken back, the first one that can still be used first.
  const carriers: any[] = [];
  for (const id of unread.keys()) carriers.push(await triggerOf(id as Id<"agent_tasks">));
  const usable = carriers.find((t) => t?.status === "scheduled" && String(t.originating_conversation_id) === String(pr.shepherd_conversation_id));
  const dropRunAt = async (keep?: any) => {
    for (const t of carriers) if (t && t._id !== keep?._id && t.status === "scheduled" && t.run_at != null) await deps.patchTask(ctx, t, { run_at: undefined });
  };

  // The lead is the first that has a trigger to run on.
  let lead: (typeof parts)[number] | undefined;
  let leadTask: any = null;
  for (const x of parts) {
    const id = taskIds.get(String(x.pr._id));
    if (id) { lead = x; leadTask = await ctx.db.get(id); break; }
  }
  // Told directly, so no message goes out for it. One that was taken back had listed comments too, and those stay to be listed.
  const settleCut = async () => {
    for (const { p, reasons: own } of cut.values()) await ctx.db.patch(p._id, { shepherd_pending_reasons: own, ...unheardWake(p) });
  };
  const settleHeard = async () => {
    await settleCut();
    for (const p of heard) {
      await ctx.db.patch(p._id, {
        shepherd_pending_reasons: [],
        ...(p._id === pr._id ? { shepherd_wake_chain_until: undefined } : {}),
        ...(untold.has(String(p._id)) ? { shepherd_unheard_at: p.shepherd_last_wake_at } : {}),
      });
    }
  };
  if (!lead || !leadTask) {
    await settleHeard();
    if (parts.length === 0) {
      // Nothing left to say: a message taken back must not go out as it stands.
      await dropRunAt();
      return { woken: false, reason: "delivered_directly" };
    }
    return { woken: false, reason: "no_task" };
  }
  const ordered = [lead, ...parts.filter((x) => x !== lead)];
  // A message taken back goes on the trigger that carried it, whoever leads its text; the others it was on never go out.
  const target = usable ?? leadTask;
  await dropRunAt(target);

  await deps.patchTask(ctx, target, {
    prompt: ordered.length === 1 ? buildWakePrompt(ordered[0].input) : buildBatchPrompt(ordered.map((x) => x.input)),
    status: "scheduled",
    run_at: now,
  });

  // A message rebuilt is the one already counted: no second wake for its pull requests, no second stamp.
  const rebuilt = takenBack.size > 0;
  const noise = ordered.every((x) => !needsWork(x.reasons));
  for (const x of ordered) {
    // Stamp the page comments this message listed for the first time: only a word spoken after this moment can have answered them (lib/prOutstanding).
    const stamped = x.context.comments.slice(-MAX_COMMENTS).filter((c) => c.id && !c.file_path && !c.listed).map((c) => c.id!);
    // What an unread message listed and this one does not is not listed any more.
    const cleared = x.context.unlisted.map(String).filter((id) => !stamped.includes(id));
    if (isWatched(x.pr as any)) await stampWatchedListed(ctx, x.pr as any, stamped, cleared, now);
    else {
      for (const id of stamped) await ctx.db.patch(id as Id<"review_comments">, { shepherd_listed_at: now });
      for (const id of cleared) await ctx.db.patch(id as Id<"review_comments">, { shepherd_listed_at: undefined });
    }
    await ctx.db.patch(x.pr._id, {
      shepherd_last_wake_at: now,
      shepherd_last_wake_reason: x.headline,
      shepherd_last_wake_reasons: x.reasons,
      shepherd_wake_count: (x.pr.shepherd_wake_count ?? 0) + (takenBack.has(String(x.pr._id)) ? 0 : 1),
      shepherd_wake_task_id: target._id,
      shepherd_unheard_at: undefined,
      // Handed over, so the slate is clean for whatever arrives next, and any chain still retrying finds its mark gone and stops.
      shepherd_pending_reasons: [],
      shepherd_wake_chain_until: undefined,
      ...(noise && !rebuilt && x === lead ? { shepherd_noise_wakes: [...liveNoiseStamps([x.pr.shepherd_noise_wakes], now), now].slice(-NOISE_PER_HOUR) } : {}),
    });
  }
  await settleHeard();

  // A pull request of the taken-back message that did not fit keeps its reasons and gets a chain of its own. Its old
  // message is gone, so nothing else would wake it.
  const sent = new Set([...ordered.map((x) => x.pr), ...heard].map((p) => String(p._id)));
  for (const p of prs) {
    if (!takenBack.has(String(p._id)) || sent.has(String(p._id)) || p._id === pr._id) continue;
    const own = reasons.get(String(p._id))!;
    if (own.length === 0) {
      await ctx.db.patch(p._id, unheardWake(p));
      continue;
    }
    const mark = chainLive(p.shepherd_wake_chain_until, now) ? p.shepherd_wake_chain_until! : newChainMark(now);
    await ctx.db.patch(p._id, { shepherd_pending_reasons: own, shepherd_wake_chain_until: mark, ...unheardWake(p) });
    if (mark !== p.shepherd_wake_chain_until) await ctx.scheduler?.runAfter(BATCH_FIRST_WAIT_MS, internal.prShepherd.wake, { pr_id: p._id, reason: own[0], attempt: 1, chain: mark });
  }
  // This pull request's chain fired but it did not fit: it keeps its reasons, and its chain goes on.
  if (!sent.has(String(pr._id))) {
    if (takenBack.has(String(pr._id))) await ctx.db.patch(pr._id, { shepherd_pending_reasons: reasons.get(String(pr._id))!, ...unheardWake(pr) });
    await ctx.scheduler?.runAfter(wakeRetryDelay(attempt), internal.prShepherd.wake, { pr_id: pr._id, reason, detail, attempt: attempt + 1, chain });
  }

  await deps.refresh(ctx, pr.shepherd_conversation_id!);
  return { woken: true };
}
