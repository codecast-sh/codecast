// conversations.parked_wake_kind: the wake a parked session has that the
// server can see, so the inbox classifier counts it as verified with no read
// (shared/contracts/inboxProjection.ts). "blocker": its active task is held by
// an open task in its blocked_by, exact because every task write recomputes
// it. "run": a live routine run the session spawned, on whatever machine.
// "worker": a `cast spawn --subagent` worker it launched still holds its fleet
// slot (subagent_slot queued or running, subagentFleet.ts): the slot frees
// when the worker ends (done, blocked, killed, or settled at rest), and that
// end is what wakes the session, so a worker still waiting for a machine
// counts as much as one at work. So does a worker that gave its slot up to
// sleep, pinned dormant on a wake of its own (workerParksLead): that wake
// runs it again, and its report reaches the session.
// "worker_rest": only such sleepers stand, one of them behind an armed trigger.
// Every write to that trigger restamps the worker and so the session, which
// makes it exact where a held slot is not.
// "priority": a priority's own session whose priority the person put to sleep:
// set aside (a restore wakes it) or snoozed (wakeFromSnooze wakes it when the
// snooze ends). "priority_rest": one whose priority the pass found quiet, or
// that is evaluating with its next check ahead (wakeForCheck).
// Exact: every write to the priority's status, snooze, check or session
// recomputes it, and both scheduled wakes restamp it as time passes them.
// "spawn": an armed `cast trigger add --spawn` trigger it created
// (created_by_conversation_id, no originating_conversation_id). Each run is
// its worker and reports to it, failures included. Exact: every write to the
// trigger's status or links recomputes it.
// "wait": only waits stand, a waiting wait on its active task (a failed wait
// never clears, so it wakes nothing) or a wait it set on another task
// (parked_on_task_ids) that still owes it a wake, or a dormant pin's wait on
// an open task, a live session or a person's open card (waiting_on), or an
// open blocking card the session itself asked, whoever answers it; a wait
// rests on a webhook or a job that can be lost, so the classifier trusts it for 72h.
// Priority beats blocker beats run beats worker beats spawn beats wait. The
// priority comes first because placement treats it as the person's snooze
// (inboxPlacement prioritySleep), so it must see it whatever else would wake
// the session.
// Kept true by makeParkedWakeDb, which every wrapped mutation's db passes
// through (functions.ts): a write to a run, to a task's blockers, waits or
// closure, to a session's binding, to a worker's slot, or to a priority's
// sleep recomputes the sessions it can change.

import type { Doc, Id } from "../_generated/dataModel";
import { blockersHoldingBack, isTerminalTaskStatus, type TaskWait } from "@codecast/shared/tasks";
import { taskByRef, taskLookups } from "./taskGraph";
import { holdsTask } from "./taskHolder";
import { sessionSettledWhy } from "./sessionSettle";
import { priorityOfOwnSession } from "./prioritySessionRow";
import { rowPinStale } from "@codecast/shared/contracts/inboxPlacement";
import { ARMED_TRIGGER_STATUSES } from "@codecast/shared/contracts/armedTrigger";

export type ParkedWakeKind = "none" | "run" | "blocker" | "worker" | "worker_rest" | "priority" | "priority_rest" | "spawn" | "wait";

// LE1.4: a run that has not ended. Defined here, a leaf functions.ts can
// import, and re-exported by workflow_runs.ts for its callers.
export const LIVE_RUN_STATUSES = ["pending", "running", "paused"] as const;
const RUNS_PER_STATUS = 50;

/** The run whose session is `sessionId`, while it goes on; null when there is none or it has ended. */
export async function liveRunOfSession(ctx: { db: any }, sessionId: Id<"conversations"> | undefined): Promise<Doc<"workflow_runs"> | null> {
  const session = sessionId ? await ctx.db.get(sessionId) : null;
  const run = session?.workflow_run_id ? await ctx.db.get(session.workflow_run_id) : null;
  return run && (LIVE_RUN_STATUSES as readonly string[]).includes(run.status) ? run : null;
}

type Conv = Pick<Doc<"conversations">, "_id" | "active_task_id" | "review_of_task_id" | "parked_on_task_ids" | "waiting_on"> & { parked_wake_kind?: ParkedWakeKind; persistent?: boolean; priority_id?: Id<"priorities"> };

/** How many tasks a session's waits elsewhere are remembered on, newest last. */
export const PARKED_ON_CAP = 10;

/** A live run parks its spawner when it is any routine run the spawner started,
 *  whatever task it ships (a lead shipping a builder's task holds none, or
 *  another), and not waiting on the spawner. That is safe because the run's end
 *  is itself the wake: a status change restamps its spawner (runChanged below),
 *  so the session comes back whether or not the end message reached it. A
 *  paused run waits at a gate on a person, so it parks only while that gate's
 *  card is out (gate_decision_id): with none, nobody sees it. Which machine
 *  the run is on changes nothing: a run that stops or fails tells its spawner
 *  from the server (runStopTell.ts), and one left live on a machine that is
 *  off parks it for PARKED_WAKE_TTL_MS of quiet at most. */
export function runParksSpawner(run: Doc<"workflow_runs">, conv: Conv): boolean {
  if (run.run_kind === "workflow") return false;
  if (run.status === "paused" && !run.gate_decision_id) return false;
  return run.waiting_on_session?.conversation_id !== String(conv._id);
}

/** A blocker task whose `blocks` mirror lacks the dependent, and the mirror it should have. */
type MirrorRepair = { id: Id<"tasks">; blocks: string[] };

/** A wait `conv` set will still wake it (taskWaits.setterOwed): waiting, or
 *  met while the task is still blocked and its setter not yet told. */
export const waitOwesSetter = (w: TaskWait, convId: string): boolean =>
  w.created_in === convId && (w.state === "waiting" || (w.state === "met" && !w.setter_told_at));

/**
 * What should wake `conv` now, read from its runs, its active task, and the
 * tasks it set waits on (parked_on_task_ids). `parkedOn` is that list kept to
 * the tasks whose waits still owe this session a wake. A task blocker that parks it is
 * returned in `repairs` when its `blocks` mirror lacks the held task (an edge
 * named before the blocker existed gets none, taskEdges.patchDepMirror), because
 * the blocker closing finds the sessions to recompute through that mirror. A
 * session reviewing the task it holds gets no blocker from it: owner wakes
 * pass reviewers over (lib/taskOwner.boundSessionsOf), so nothing would come.
 */
export async function parkedWakeOf(ctx: { db: any }, conv: Conv): Promise<{ kind: ParkedWakeKind; repairs: MirrorRepair[]; parkedOn: Id<"tasks">[] }> {
  const parkedOn: Id<"tasks">[] = [];
  for (const id of conv.parked_on_task_ids ?? []) {
    const task: Doc<"tasks"> | null = await ctx.db.get(id);
    if (task && !isTerminalTaskStatus(task.status) && task.waits?.some((w) => waitOwesSetter(w, String(conv._id)))) parkedOn.push(id);
  }
  const reviewing = !!conv.active_task_id && String(conv.review_of_task_id ?? "") === String(conv.active_task_id);
  const held = conv.active_task_id && !reviewing ? await heldTaskBlocker(ctx, conv.active_task_id) : null;
  const asleep = conv.persistent ? priorityHoldsAsleep(await priorityOfOwnSession(ctx, conv), Date.now()) : null;
  if (asleep) return { kind: asleep, repairs: held?.repairs ?? [], parkedOn };
  if (held?.kind === "blocker") return { kind: "blocker", repairs: held.repairs, parkedOn };
  for (const status of LIVE_RUN_STATUSES) {
    const runs: Doc<"workflow_runs">[] = await ctx.db
      .query("workflow_runs")
      .withIndex("by_spawner_status", (q: any) => q.eq("spawner_conversation_id", conv._id).eq("status", status))
      .take(RUNS_PER_STATUS);
    if (runs.some((r) => runParksSpawner(r, conv))) return { kind: "run", repairs: held?.repairs ?? [], parkedOn };
  }
  const worker = (await hasHeldWorker(ctx, conv._id)) ? "worker" : await sleepingWorkerWake(ctx, conv._id);
  if (worker) return { kind: worker, repairs: held?.repairs ?? [], parkedOn };
  if (await hasArmedSpawnTrigger(ctx, conv._id)) return { kind: "spawn", repairs: held?.repairs ?? [], parkedOn };
  return { kind: held || parkedOn.length || (await waitingOnOpen(ctx, conv)) || (await hasOpenCard(ctx, conv._id)) ? "wait" : "none", repairs: held?.repairs ?? [], parkedOn };
}

/** How a priority holds its own session asleep, with a wake coming that no row
 *  field shows. "priority" is the person's own act: set aside (a restore), or
 *  snoozed (wakeFromSnooze at snoozed_until). "priority_rest" is not: the pass
 *  found it quiet, or it is evaluating with its next check ahead (wakeForCheck),
 *  so what the session asks of the person still reaches them (jx7975r's pick of
 *  a first change sat asleep under a priority the pass had marked quiet). Only
 *  a persistent session is read for it, so an ordinary one costs no priority read. */
export function priorityHoldsAsleep(p: Pick<Doc<"priorities">, "status" | "snoozed_until" | "check_at"> | null, now: number): "priority" | "priority_rest" | null {
  if (!p) return null;
  if (p.status === "set_aside" || (p.status === "active" && (p.snoozed_until ?? 0) > now)) return "priority";
  if (p.status === "quiet" || (p.status === "evaluating" && (p.check_at ?? 0) > now)) return "priority_rest";
  return null;
}

/** Recompute one session's stamp by id, for what no wrapped write sees: time
 *  passing a priority's snooze end or check (wakeFromSnooze, wakeForCheck),
 *  or a worker's own stamp moving (stampParkedWake). */
export async function restampParkedWake(ctx: { db: any }, convId: Id<"conversations"> | undefined, writeDb: any = ctx.db): Promise<void> {
  const conv = convId ? await ctx.db.get(convId) : null;
  if (conv) await stampParkedWake(ctx, writeDb, conv);
}

/** A worker this session launched still holds a fleet slot, queued or running
 *  (subagentFleet.ts). A running slot is a subagent_slots row; "running" on a
 *  conversation is only on workers that took theirs before that table. */
async function hasHeldWorker(ctx: { db: any }, convId: Id<"conversations">): Promise<boolean> {
  if (await ctx.db.query("subagent_slots").withIndex("by_parent", (q: any) => q.eq("parent_conversation_id", convId)).first()) return true;
  for (const slot of ["running", "queued"] as const) {
    const worker = await ctx.db
      .query("conversations")
      .withIndex("by_parent_subagent_slot", (q: any) => q.eq("parent_conversation_id", convId).eq("subagent_slot", slot))
      .first();
    if (worker) return true;
  }
  return false;
}

/** How many of a session's slotless children the "worker" stamp reads, newest
 *  first. Agent-tool children are slotless too, so the read is bounded. A
 *  running worker reads slotless as well (its slot is a subagent_slots row),
 *  but the scan only runs when the session has none: hasHeldWorker stamps
 *  "worker" first. */
const SLEEPING_WORKER_SCAN = 50;

/** The wake of a worker under this session that gave its fleet slot up to sleep,
 *  pinned dormant on a wake of its own (workerParksLead); null with none. */
async function sleepingWorkerWake(ctx: { db: any }, convId: Id<"conversations">): Promise<"worker" | "worker_rest" | null> {
  const slotless: Doc<"conversations">[] = await ctx.db
    .query("conversations")
    .withIndex("by_parent_subagent_slot", (q: any) => q.eq("parent_conversation_id", convId).eq("subagent_slot", undefined))
    .order("desc")
    .take(SLEEPING_WORKER_SCAN);
  const wakes = slotless.map(sleeperWake);
  return wakes.includes("worker_rest") ? "worker_rest" : wakes.includes("worker") ? "worker" : null;
}

/** A child session that keeps its lead parked: pinned dormant, the pin still
 *  its word on its latest turn, behind a wake the server sees on its own row
 *  (an armed trigger into it, or a park stamp of its own). Its lead is
 *  restamped whenever this flips (makeParkedWakeDb, stampParkedWake). */
export const workerParksLead = (c: any): boolean => sleeperWake(c) !== null;

/** What such a child's sleep is to its lead: "worker_rest" behind an armed trigger into it, "worker" behind a stamp alone. */
function sleeperWake(c: any): "worker" | "worker_rest" | null {
  if (!c?.parent_conversation_id || c.inbox_killed_at || c.inbox_dismissed_at) return null;
  if (c.thread_state_status !== "dormant" || rowPinStale(c)) return null;
  if ((c.armed_trigger_kind ?? "none") !== "none") return "worker_rest";
  return (c.parked_wake_kind ?? "none") !== "none" ? "worker" : null;
}

/** An armed `--spawn` trigger this session created: it names the session only
 *  as its creator (no originating_conversation_id, which would make it inject
 *  instead), and is scheduled or running. A failed or flagged run does not
 *  disarm it: that run's report already woke the session. */
async function hasArmedSpawnTrigger(ctx: { db: any }, convId: Id<"conversations">): Promise<boolean> {
  for (const status of ARMED_TRIGGER_STATUSES) {
    const trigger = await ctx.db.query("agent_tasks")
      .withIndex("by_creator_status_origin", (q: any) => q.eq("created_by_conversation_id", convId).eq("status", status).eq("originating_conversation_id", undefined))
      .first();
    if (trigger) return true;
  }
  return false;
}
const isArmedSpawnTrigger = (t: any): boolean =>
  !!t?.created_by_conversation_id && !t.originating_conversation_id && (ARMED_TRIGGER_STATUSES as readonly string[]).includes(t.status);

/** A card that holds up the session that asked it: its answer is delivered
 *  there, so it wakes it. One its readers are still checking counts too. A
 *  silent card delivers nothing, so it wakes nothing. */
const CARD_OPEN_STATUSES = ["pending", "checking"] as const;
const OPEN_CARD_SCAN = 20;
const isOpenCard = (d: any): boolean => !!d?.blocking && !d.silent && (CARD_OPEN_STATUSES as readonly string[]).includes(d.status);
async function hasOpenCard(ctx: { db: any }, convId: Id<"conversations">): Promise<boolean> {
  for (const status of CARD_OPEN_STATUSES) {
    const cards: Doc<"session_decisions">[] = await ctx.db.query("session_decisions")
      .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", convId).eq("status", status)).take(OPEN_CARD_SCAN);
    if (cards.some(isOpenCard)) return true;
  }
  return false;
}

/** A dormant pin's wait on a task still open or a session not yet settled
 *  (conversations.waiting_on, lib/waitingOn.ts): the task closing or the
 *  session settling wakes it and clears the wait, and a target that settled
 *  without telling holds nothing. A PR wait parks through its armed triggers
 *  instead; a person's through its open card. */
async function waitingOnOpen(ctx: { db: any }, conv: Conv): Promise<boolean> {
  const w = conv.waiting_on;
  if (w?.kind === "task") {
    const task: Doc<"tasks"> | null = await taskByRef(ctx, w.ref);
    return !!task && !isTerminalTaskStatus(task.status);
  }
  if (w?.kind === "session") {
    const id = ctx.db.normalizeId("conversations", w.ref);
    const target: Doc<"conversations"> | null = id ? await ctx.db.get(id) : null;
    return !!target && !(await sessionSettledWhy(ctx, target, Date.now()));
  }
  // A person's wait holds while the card asked of them is open: its answer
  // wakes the session (lib/personWait.ts).
  if (w?.kind === "person" && w.decision_id) {
    const card: Doc<"session_decisions"> | null = await ctx.db.get(w.decision_id);
    return card?.status === "pending";
  }
  return false;
}

/** What parks the held task's session: "blocker" (an open task in its
 *  blocked_by that a session holds, with the mirror repairs it rests on) or
 *  "wait" (only waiting waits, or open task blockers nobody holds), else null.
 *  A blocker task nobody holds is closed by nothing but a person or a webhook
 *  that can be lost (jx7cn1s's ct-99107), so it gets the wait's lifetime
 *  rather than the exact stamp. A later binding of it does not restamp the
 *  dependents, so the stamp can lag there; that errs toward surfacing. */
async function heldTaskBlocker(ctx: { db: any }, taskId: Id<"tasks">): Promise<{ kind: "blocker" | "wait"; repairs: MirrorRepair[] } | null> {
  const task: Doc<"tasks"> | null = await ctx.db.get(taskId);
  if (!task || isTerminalTaskStatus(task.status)) return null;
  const waiting = !!task.waits?.some((w) => w.state === "waiting");
  if (!task.blocked_by?.length) return waiting ? { kind: "wait", repairs: [] } : null;
  const { statusOf } = await taskLookups(ctx, task);
  const open = blockersHoldingBack(task, statusOf).filter((b) => b.kind === "task");
  if (!open.length) return waiting ? { kind: "wait", repairs: [] } : null;
  const repairs: MirrorRepair[] = [];
  for (const b of open) {
    const row = statusOf(b.ref) as Doc<"tasks"> | null | undefined;
    if (!row?._id || repairs.some((r) => r.id === row._id)) continue;
    const blocks = row.blocks ?? [];
    if (!blocks.some((r) => r === task.short_id || r === String(task._id))) repairs.push({ id: row._id, blocks: [...blocks, task.short_id] });
  }
  for (const b of open) {
    const row = statusOf(b.ref) as Doc<"tasks"> | null | undefined;
    if (row?._id && (await isTaskHeld(ctx, row._id))) return { kind: "blocker", repairs };
  }
  return { kind: "wait", repairs };
}

/** A session holds the task, by the one rule the owner wake uses too
 *  (lib/taskHolder.holdsTask: bound, not killed, not only reviewing; a
 *  completed session counts, since a wake resumes it), read over the
 *  by_active_task index. The wrapper restamps the dependents when a holder is
 *  killed, moves off the task or turns to review it (holderLeft). */
async function isTaskHeld(ctx: { db: any }, taskId: Id<"tasks">): Promise<boolean> {
  const bound: Doc<"conversations">[] = await ctx.db
    .query("conversations")
    .withIndex("by_active_task", (q: any) => q.eq("active_task_id", taskId))
    .take(BOUND_CAP);
  return bound.some((c) => holdsTask(c, taskId));
}

/**
 * Recompute `conv`'s stamp, prune parked_on_task_ids to the tasks that still
 * owe it a wake, and repair the mirrors it rests on, writing through `writeDb`
 * (nothing when `dry`) and only what changed. Returns the new kind when it
 * changed.
 */
export async function stampParkedWake(ctx: { db: any }, writeDb: any, conv: Conv, dry = false): Promise<{ changed: ParkedWakeKind | null; repaired: number }> {
  const { kind, repairs, parkedOn } = await parkedWakeOf(ctx, conv);
  const changed = (conv.parked_wake_kind ?? "none") === kind ? null : kind;
  const pruned = parkedOn.length !== (conv.parked_on_task_ids ?? []).length;
  if (!dry) {
    for (const r of repairs) await writeDb.patch(r.id, { blocks: r.blocks });
    if (changed || pruned) {
      await writeDb.patch(conv._id, {
        ...(changed ? { parked_wake_kind: kind } : {}),
        ...(pruned ? { parked_on_task_ids: parkedOn.length ? parkedOn : undefined } : {}),
      });
    }
    // This stamp is part of the wake a sleeping worker gives its lead.
    if (changed && workerParksLead(conv) !== workerParksLead({ ...conv, parked_wake_kind: kind })) await restampParkedWake(ctx, (conv as any).parent_conversation_id, writeDb);
  }
  return { changed, repaired: repairs.length };
}

// Bound on the sessions holding one task (one, normally) that a write recomputes.
const BOUND_CAP = 20;

const RUN_FIELDS = ["status", "spawner_conversation_id", "waiting_on_session", "run_kind", "gate_decision_id"] as const;
const TASK_FIELDS = ["status", "blocked_by", "waits"] as const;
const CONV_FIELDS = ["active_task_id", "review_of_task_id", "parked_on_task_ids", "waiting_on"] as const;
// What makes a session stop holding its task (holdsTask): leaving it, being
// killed, or turning to review it. Completing does not: a wake resumes it.
const HOLDER_FIELDS = ["active_task_id", "inbox_killed_at", "review_of_task_id"] as const;
// A worker's fleet slot, which its parent's "worker" stamp reads: a queued
// (or legacy running) one on its row; a running one is a subagent_slots row,
// followed on its insert and delete.
const SLOT_FIELDS = ["subagent_slot", "parent_conversation_id"] as const;
// A priority's sleep, which its own session's "priority" and "priority_rest" stamps read (priorityHoldsAsleep).
const PRIORITY_FIELDS = ["status", "snoozed_until", "check_at", "session_id"] as const;
// A worker's pin and own wake, which its lead's "worker" stamp reads
// (workerParksLead). Its own parked_wake_kind is followed by stampParkedWake.
const WORKER_PIN_FIELDS = ["thread_state_status", "thread_state_at", "last_turn_at", "last_turn_origin", "settle_verdict", "settle_verdict_at", "armed_trigger_kind", "inbox_killed_at", "inbox_dismissed_at"] as const;
// A trigger's arming and links, which its creator's "spawn" stamp reads (isArmedSpawnTrigger).
const TRIGGER_FIELDS = ["status", "created_by_conversation_id", "originating_conversation_id"] as const;
// A card's state, which its asker's "wait" stamp reads (isOpenCard).
const CARD_FIELDS = ["status", "blocking", "conversation_id"] as const;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const runMoved = (a: any, b: any) => RUN_FIELDS.some((f) => !same(a?.[f], b?.[f]));
const closedFlipped = (a: any, b: any) => isTerminalTaskStatus(a?.status) !== isTerminalTaskStatus(b?.status);
const blockersMoved = (a: any, b: any) => !same(a?.blocked_by, b?.blocked_by) || !same(a?.waits, b?.waits);

const triggerWakeBatch = Symbol("triggerWakeBatch");

// A bulk trigger move is atomic. Refresh each creator from the final rows,
// rather than rereading its remaining triggers after every individual move.
export async function withTriggerWakeBatch(db: any, write: () => Promise<void>): Promise<void> {
  if (db[triggerWakeBatch]) await db[triggerWakeBatch](write);
  else await write();
}

/**
 * The db a mutation sees, with parked_wake_kind following the writes it
 * derives from. Reads go through the raw db; the stamp is written through
 * `db`, the layer beneath, so it rides the sync log and never re-enters here.
 * Runs are patched constantly (node_statuses, activity): only a patch naming
 * a field the fact reads costs a read, and only a real change recomputes.
 */
export function makeParkedWakeDb(db: any, rawDb: any): any {
  if (typeof rawDb?.normalizeId !== "function") return db;
  const is = (table: string, id: any) => !!rawDb.normalizeId(table, String(id));

  async function restamp(convs: Iterable<any>) {
    const seen = new Set<string>();
    for (const conv of convs) {
      if (!conv || seen.has(String(conv._id))) continue;
      seen.add(String(conv._id));
      await stampParkedWake({ db: rawDb }, db, conv);
    }
  }
  const restampIds = async (ids: (Id<"conversations"> | undefined)[]) =>
    restamp(await Promise.all(ids.filter(Boolean).map((id) => rawDb.get(id))));

  let triggerBatchDepth = 0;
  const triggerCreators = new Set<Id<"conversations">>();
  async function triggerChanged(ids: (Id<"conversations"> | undefined)[]) {
    if (triggerBatchDepth) {
      for (const id of ids) if (id) triggerCreators.add(id);
    } else await restampIds(ids);
  }

  // Sessions whose active task is `taskId`. Review sessions included: the
  // fact is about any session's active task.
  const boundTo = (taskId: Id<"tasks">): Promise<any[]> =>
    rawDb.query("conversations").withIndex("by_active_task", (q: any) => q.eq("active_task_id", taskId)).order("desc").take(BOUND_CAP);

  async function runChanged(before: any, after: any) {
    if (!runMoved(before, after)) return;
    await restampIds([before?.spawner_conversation_id, after?.spawner_conversation_id]);
  }

  // A task's own sessions follow its blockers and its closing; the sessions
  // of the tasks it blocks follow its closing (ct-99107 done clears ct-99108's).
  // Dependents come from the `blocks` mirror alone: a stamp that rests on a
  // task blocker repairs that mirror (stampParkedWake), so no plan scan. The
  // sessions that set its waits (`created_in`, old and new) follow too, since
  // a session parked on a wait elsewhere rests on it (parked_on_task_ids).
  async function taskChanged(before: any, after: any) {
    const task = after ?? before;
    const closed = closedFlipped(before, after) || !after;
    if (!closed && !blockersMoved(before, after)) return;
    const convs = await boundTo(task._id);
    const setters = new Set([...(before?.waits ?? []), ...(after?.waits ?? [])].map((w: TaskWait) => w.created_in).filter(Boolean));
    for (const s of setters) {
      const id = rawDb.normalizeId("conversations", s);
      if (id) convs.push(await rawDb.get(id));
    }
    // Every dependent in `blocks`, uncapped, so none is left stamped. A close
    // can only take a "blocker" or "wait" stamp away (an unheld blocker task
    // stamps "wait"), so it recomputes only those (two index reads per
    // dependent otherwise); a reopen can add one anywhere.
    if (closed) {
      const reopened = !!after && !isTerminalTaskStatus(after.status);
      for (const ref of task.blocks ?? []) {
        const dependent = await taskByRef({ db: rawDb }, ref);
        if (!dependent) continue;
        for (const c of await boundTo(dependent._id)) if (reopened || c.parked_wake_kind === "blocker" || c.parked_wake_kind === "wait") convs.push(c);
      }
    }
    await restamp(convs);
  }

  // A session stopped holding a task (killed, moved off it, or reviewing
  // it): the tasks that task blocks may have lost their only live
  // holder's exactness, so their holders stamped "blocker" recompute (an
  // unheld blocker stamps "wait"). The same reach a close uses: the `blocks`
  // mirror, uncapped.
  async function holderLeft(taskId: Id<"tasks"> | undefined) {
    const task = taskId ? await rawDb.get(taskId) : null;
    if (!task?.blocks?.length) return;
    const convs: any[] = [];
    for (const ref of task.blocks) {
      const dependent = await taskByRef({ db: rawDb }, ref);
      if (dependent) for (const c of await boundTo(dependent._id)) if (c.parked_wake_kind === "blocker") convs.push(c);
    }
    await restamp(convs);
  }

  return {
    ...db,
    async [triggerWakeBatch](write: () => Promise<void>) {
      triggerBatchDepth++;
      try {
        await write();
      } finally {
        if (--triggerBatchDepth === 0) {
          const ids = [...triggerCreators];
          triggerCreators.clear();
          await restampIds(ids);
        }
      }
    },
    get: (...args: any[]) => db.get(...args),
    query: (...args: any[]) => db.query(...args),
    normalizeId: (...args: any[]) => db.normalizeId(...args),
    system: db.system,
    async insert(table: string, doc: any) {
      const id = await db.insert(table, doc);
      if (table === "workflow_runs") await runChanged(null, doc);
      else if (table === "conversations") {
        if (doc?.active_task_id || doc?.parked_on_task_ids?.length) await restampIds([id]);
        if ((doc?.subagent_slot || workerParksLead(doc)) && doc?.parent_conversation_id) await restampIds([doc.parent_conversation_id]);
      } else if (table === "agent_tasks" && isArmedSpawnTrigger(doc)) await restampIds([doc.created_by_conversation_id]);
      else if (table === "subagent_slots") await restampIds([doc?.parent_conversation_id]);
      else if (table === "session_decisions" && isOpenCard(doc)) await restampIds([doc.conversation_id]);
      // A new task has no bound session yet. A dependent already naming its
      // short id is not found here (no index holds blocked_by refs).
      return id;
    },
    async patch(id: any, fields: any) {
      const runField = fields && RUN_FIELDS.some((f) => f in fields) && is("workflow_runs", id);
      const taskField = !runField && fields && TASK_FIELDS.some((f) => f in fields) && is("tasks", id);
      const convField = fields && (CONV_FIELDS.some((f) => f in fields) || HOLDER_FIELDS.some((f) => f in fields) || SLOT_FIELDS.some((f) => f in fields) || WORKER_PIN_FIELDS.some((f) => f in fields)) && is("conversations", id);
      const priorityField = !runField && !taskField && !convField && fields && PRIORITY_FIELDS.some((f) => f in fields) && is("priorities", id);
      const triggerField = !runField && !taskField && !convField && !priorityField && fields && TRIGGER_FIELDS.some((f) => f in fields) && is("agent_tasks", id);
      const cardField = !runField && !taskField && !convField && !priorityField && !triggerField && fields && CARD_FIELDS.some((f) => f in fields) && is("session_decisions", id);
      const before = runField || taskField || convField || priorityField || triggerField || cardField ? await rawDb.get(id) : null;
      const res = await db.patch(id, fields);
      if (!before) return res;
      const after = { ...before, ...fields };
      if (runField) await runChanged(before, after);
      else if (taskField) await taskChanged(before, after);
      else if (priorityField) {
        if (PRIORITY_FIELDS.some((f) => !same(before[f], after[f]))) await restampIds([before.session_id, after.session_id]);
      } else if (cardField) {
        if (isOpenCard(before) !== isOpenCard(after) || !same(before.conversation_id, after.conversation_id)) await restampIds([before.conversation_id, after.conversation_id]);
      } else if (triggerField) {
        if (isArmedSpawnTrigger(before) !== isArmedSpawnTrigger(after) || !same(before.created_by_conversation_id, after.created_by_conversation_id)) await triggerChanged([before.created_by_conversation_id, after.created_by_conversation_id]);
      } else {
        if (sleeperWake(before) !== sleeperWake(after)) await restampIds([after.parent_conversation_id]);
        if (CONV_FIELDS.some((f) => !same(before[f], after[f]))) await restampIds([id]);
        if (!same(before.active_task_id, after.active_task_id)) await holderLeft(before.active_task_id);
        else if (HOLDER_FIELDS.some((f) => !same(before[f], after[f]))) await holderLeft(after.active_task_id);
        if (SLOT_FIELDS.some((f) => !same(before[f], after[f]))) await restampIds([before.parent_conversation_id, after.parent_conversation_id]);
      }
      return res;
    },
    async replace(id: any, doc: any) {
      const watched = is("workflow_runs", id) ? "run" : is("tasks", id) ? "task" : is("conversations", id) ? "conv" : is("priorities", id) ? "priority" : is("agent_tasks", id) ? "trigger" : is("session_decisions", id) ? "card" : null;
      const before = watched ? await rawDb.get(id) : null;
      const res = await db.replace(id, doc);
      if (watched === "run") await runChanged(before, doc);
      else if (watched === "priority") await restampIds([before?.session_id, doc?.session_id]);
      else if (watched === "card") await restampIds([before?.conversation_id, doc?.conversation_id]);
      else if (watched === "trigger") await restampIds([before?.created_by_conversation_id, doc?.created_by_conversation_id]);
      else if (watched === "task" && before) await taskChanged(before, { ...doc, _id: id });
      // A replace drops a stamp the new doc leaves out: recompute it outright.
      else if (watched === "conv") await restampIds([id, before?.parent_conversation_id, doc?.parent_conversation_id]);
      return res;
    },
    async delete(id: any) {
      const watched = is("workflow_runs", id) ? "run" : is("tasks", id) ? "task" : is("agent_tasks", id) ? "trigger" : is("subagent_slots", id) ? "slot" : is("session_decisions", id) ? "card" : null;
      const before = watched ? await rawDb.get(id) : null;
      const res = await db.delete(id);
      if (before && watched === "slot") await restampIds([before.parent_conversation_id]);
      if (before && watched === "card" && isOpenCard(before)) await restampIds([before.conversation_id]);
      if (before && watched === "run") await runChanged(before, null);
      else if (before && watched === "task") await taskChanged(before, null);
      else if (before && watched === "trigger" && isArmedSpawnTrigger(before)) await restampIds([before.created_by_conversation_id]);
      return res;
    },
  };
}
