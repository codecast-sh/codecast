// The agent_tasks writes a conversation's lifecycle needs: the one patch path
// (patchTask, which keeps conversations.armed_trigger_kind true), a kill's
// cancel and its undo, and stamping a run's conversation. Kept apart from
// agentTasks.ts so conversations.ts and cleanup.ts can call them without
// importing agentTasks, which reaches the big import cycle (ct-92432).
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { armedTriggerKindFor, liveTasksOf, type ArmedTriggerKind } from "../dormancy";
import { runParentOf, triggerPrecheckErrored } from "@codecast/shared/contracts";
import { TRIGGER_PROFILE_FIELDS, firingDriven, firingUnderWay } from "@codecast/shared/contracts/triggerAgent";
import { beganWithThisRun, runPinsOf } from "@codecast/shared/contracts/triggerRunPins";

export { beganWithThisRun, runPinsOf };
import { hostedHomeStamp } from "../assistant/routines";
import { canAccessConversation } from "./access";
import { makePermanent } from "./accessKeys";
import { inheritNoMemory, noMemoryFor } from "./sessionStarts";
import { withTriggerWakeBatch } from "./parkedWake";
import { roleAgendaWanted } from "./orgOwnership";
import { nextCadenceRun } from "@platform/assistant/cadence";

/** The role's morning agenda (orgAgenda.ts), known by its title. */
export const ROLE_AGENDA_TITLE = "Morning agenda";

export type TaskCtx = { db: any; scheduler?: { runAfter: (delayMs: number, fn: any, args: any) => Promise<unknown> } };

// Recompute conversations.armed_trigger_kind for one home from EVERY trigger
// that injects into it (several can), and write it only when it changed — the
// field is semantic, so each write is a sync-log action. Two functions write the
// field: this one, when a trigger ends, weakens or is deleted, and
// followArmedTrigger, when one trigger's own change settles the answer. Every
// lifecycle transition below routes its patch through patchTask, which picks
// between them, so the denormalized answer can never lag the agent_tasks rows
// the inbox no longer reads (sync-convergence C1).
export async function refreshArmedTriggerKind(
  ctx: TaskCtx,
  conversationId: Id<"conversations">,
): Promise<void> {
  const kind = armedTriggerKindFor(await liveTasksOf(ctx, conversationId));
  const conv = await ctx.db.get(conversationId);
  if (!conv) return;
  if ((conv.armed_trigger_kind ?? "none") === kind) return;
  await ctx.db.patch(conversationId, { armed_trigger_kind: kind });
}

const ARMED_RANK: Record<ArmedTriggerKind, number> = { none: 0, once: 1, standing: 2 };

// Keep a home's armed_trigger_kind true after ONE of its triggers moved from
// `before` to `after`, reading the home's other triggers only when they can
// matter. The home's kind is the strongest of its triggers', so an unchanged
// trigger changes nothing and a stronger one can only raise it; only a weaker
// one needs the others. A claim and a precheck skip leave a trigger armed, and
// a busy session holds hundreds of triggers: reading them all made every claim
// and skip on that session conflict with every other (Dec 25).
export async function followArmedTrigger(ctx: TaskCtx, conversationId: Id<"conversations">, before: ArmedTriggerKind, after: ArmedTriggerKind): Promise<void> {
  if (before === after) return;
  if (ARMED_RANK[after] < ARMED_RANK[before]) return await refreshArmedTriggerKind(ctx, conversationId);
  const conv = await ctx.db.get(conversationId);
  if (!conv || ARMED_RANK[(conv.armed_trigger_kind ?? "none") as ArmedTriggerKind] >= ARMED_RANK[after]) return;
  await ctx.db.patch(conversationId, { armed_trigger_kind: after });
}

// How long word of a departure stays readable: past any window still open on an old cursor.
const DEPARTURE_KEPT_MS = 30 * 24 * 3_600_000;

/** Leave word that a trigger is no longer this account's, for its windows that watch only changes (triggerFeed.webListChanged). */
async function noteDeparture(ctx: TaskCtx, userId: Id<"users">, taskId: Id<"agent_tasks">): Promise<void> {
  await ctx.db.insert("agent_task_departures", { user_id: userId, task_id: taskId, departed_at: Date.now() });
}

/** Delete a trigger's row. Its history and its home's armed marker are the
 *  caller's. Old departures go here and not where one is noted: a hand-over
 *  is a plain edit, and an edit deletes nothing (deleteActions.guard). */
export async function deleteTaskRow(ctx: TaskCtx, task: Doc<"agent_tasks">): Promise<void> {
  await ctx.db.delete(task._id);
  await noteDeparture(ctx, task.user_id, task._id);
  const old = await ctx.db.query("agent_task_departures").withIndex("by_user_departed", (q: any) => q.eq("user_id", task.user_id).lt("departed_at", Date.now() - DEPARTURE_KEPT_MS)).take(20);
  for (const d of old) await ctx.db.delete(d._id);
}

// Patch a trigger and keep its home's armed_trigger_kind in step, and its new
// home's when the patch moves it.
export async function patchTask(ctx: TaskCtx, task: Doc<"agent_tasks">, patch: Record<string, any>, refreshHomes?: Set<Id<"conversations">>) {
  // The row as it was before this write, for what judges the change after it (a fake db hands back the row it then mutates).
  const rowBefore = { ...task };
  if ("originating_conversation_id" in patch) {
    patch = { ...patch, hosted_home: await hostedHomeStamp(ctx, patch.originating_conversation_id) };
  }
  // A lost claim still owes this firing. A recorded run or a deliberate
  // stop closes the outage, so a restart can alert independently.
  const next = { ...task, ...patch };
  const stopped = !next.watch || next.status === "paused" || triggerSpent(next.status);
  if (task.watch_alert_id && (stopped || patch.last_run_at || patch.last_precheck_skip_at || patch.last_run_session_uuid)) {
    const alert = await ctx.db.get(task.watch_alert_id);
    if (alert && !alert.read) await ctx.db.patch(alert._id, { read: true });
    patch = { ...patch, watch_alert_id: undefined };
  }
  // The stored row, not the caller's copy: an earlier write in this transaction may have moved it.
  const stored = (await ctx.db.get(task._id)) ?? task;
  const home = stored.originating_conversation_id;
  const before = armedTriggerKindFor([stored]);
  const moved = { ...stored, ...patch };
  const newHome = moved.originating_conversation_id;
  const after = armedTriggerKindFor([moved]);
  const ends = triggerSpent(moved.status) && !triggerSpent(stored.status);
  await ctx.db.patch(task._id, { ...patch, touched_at: Date.now() });
  if (refreshHomes) {
    if (home) refreshHomes.add(home);
    if (newHome) refreshHomes.add(newHome);
  } else if (String(home) === String(newHome)) {
    // A trigger that ends recomputes its home outright: it may be the last to write there, so nothing later would correct a wrong stamp.
    if (home && ends) await refreshArmedTriggerKind(ctx, home);
    else if (home) await followArmedTrigger(ctx, home, before, after);
  } else {
    if (home) await followArmedTrigger(ctx, home, before, "none");
    if (newHome) await followArmedTrigger(ctx, newHome, "none", after);
  }
  if (patch.user_id && String(patch.user_id) !== String(stored.user_id)) await noteDeparture(ctx, stored.user_id, task._id);
  // A run session the schedule now names as its last: the schedule's link must never dangle (a temporary session is made permanent).
  if (patch.last_run_conversation_id) await makePermanent(ctx, patch.last_run_conversation_id, triggerSpent(next.status) ? "task" : "schedule");
  await followShepherdTrigger(ctx, rowBefore, next.status, patch);
  if (("run_at" in patch || "status" in patch) && next.status === "scheduled") await scheduleProjectFire(ctx, next, next.run_at);
}

// A batch is one transaction: keep every normal trigger side effect, then
// recompute each affected home's armed marker once, after all rows moved.
export async function patchTasks(ctx: TaskCtx, changes: Array<{ task: Doc<"agent_tasks">; patch: Record<string, any> }>): Promise<void> {
  const homes = new Set<Id<"conversations">>();
  await withTriggerWakeBatch(ctx.db, async () => {
    for (const { task, patch } of changes) await patchTask(ctx, task, patch, homes);
    for (const home of homes) await refreshArmedTriggerKind(ctx, home);
  });
}

/** A trigger in one of these states never fires again unless a person or a restore re-arms it. */
export function triggerSpent(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

// A pull request is shepherded only while its trigger can fire: a cancel, a
// kill or a spent retry turns shepherding off, and re-arming that same trigger
// turns it back on.
//
// The trigger may also hold a message for pull requests other than its own (the lead's carries the followers',
// lib/prWakeBatch), and nothing else in the code sees every write that makes it unable to deliver that message as it
// stands, so the others hear of it here, from the row as it was before the write (lib/prWakeUnread):
//   - spent (a merge, a cancel, off): the others get their reasons back, on their own triggers. Not for a kill: the
//     whole session goes, the others with it, and the undo brings them back together;
//   - re-armed after a kill: every pull request of the message gets its reasons back (re-arming drops the run_at, so
//     the message could not go out as it was anyway);
//   - paused: everyone on it gets their reasons back and its run_at goes, so a resume never delivers a message that
//     names pull requests which were told on their own meanwhile. Resuming starts the owner's chain again.
// The give-back itself is a mutation of its own (prShepherd.handBack, lib/prWakeUnread) that this schedules with the
// row as it was: this file is imported by half the backend, and the prompt and chain code it would otherwise load
// are not worth that closure (entryClosure.test.ts).
async function followShepherdTrigger(ctx: TaskCtx, task: Doc<"agent_tasks">, status: string, patch: Record<string, any>): Promise<void> {
  const home = task.originating_conversation_id;
  if (home && task.event_filter?.event_type === "task_shepherd") {
    // A session's task shepherd trigger: what waits lives on the shepherd rows, and triggerChanged acts only on rows holding this id (docs/architecture/task-shepherd.md T5).
    const tell = (mode: "spent" | "killed" | "rearm" | "pause" | "resume" | "ended") => ctx.scheduler?.runAfter(0, (internal as any).taskShepherd.triggerChanged, { conversation_id: home, trigger_id: task._id, mode });
    const [was, now] = [triggerSpent(task.status), triggerSpent(status)];
    if (!was && now) await tell(!!patch.canceled_on_kill_at && !task.canceled_on_kill_at ? "killed" : "spent");
    else if (was && !now && task.canceled_on_kill_at) await tell("rearm");
    else if (task.status !== "paused" && status === "paused") {
      await tell("pause");
      if (task.run_at != null) await ctx.db.patch(task._id, { run_at: undefined });
    } else if (task.status === "paused" && status === "scheduled") await tell("resume");
    else if (task.status === "running" && status !== "running" && !now) await tell("ended");
    return;
  }
  if (!home || task.event_filter?.event_type !== "pr_shepherd") return;
  const [wasSpent, isSpent] = [triggerSpent(task.status), triggerSpent(status)];
  const killed = !!patch.canceled_on_kill_at && !task.canceled_on_kill_at;
  const owner = async (): Promise<Doc<"pull_requests"> | undefined> =>
    (await ctx.db.query("pull_requests").withIndex("by_shepherd_conversation", (q: any) => q.eq("shepherd_conversation_id", home)).collect())
      .find((row: Doc<"pull_requests">) => row.shepherd_task_id === task._id);
  // A run that failed for the last time sent nothing, so its trigger is not read as running any more. Nor is one whose lease
  // lapsed: the machine claimed it and went away, and a run no machine holds has not read the message.
  const gone = task.status === "running" && task.lease_expires_at != null && task.lease_expires_at < Date.now();
  const held = { _id: task._id, originating_conversation_id: home, status: status === "failed" ? status : gone ? "scheduled" : task.status, run_at: task.run_at, last_run_at: task.last_run_at };
  const handBack = (mode: "spent" | "rearm" | "pause" | "resume", except?: Id<"pull_requests">) =>
    ctx.scheduler?.runAfter(0, internal.prShepherd.handBack, { task: held, mode, ...(except ? { except } : {}) });

  if (!wasSpent && isSpent && !killed) await handBack("spent", (await owner())?._id);
  else if (wasSpent && !isSpent && task.canceled_on_kill_at) await handBack("rearm");
  else if (task.status !== "paused" && status === "paused") {
    await handBack("pause");
    if (task.run_at != null) await ctx.db.patch(task._id, { run_at: undefined });
  } else if (task.status === "paused" && status === "scheduled") await handBack("resume");

  if (wasSpent === isSpent) return;
  const pr = await owner();
  if (pr) await ctx.db.patch(pr._id, { shepherd_enabled: !isSpent && pr.state === "open" });
}

/**
 * Keep the trigger on the session that shepherds the pull request. Left on the
 * earlier one, its wakes go there and killing that session cancels it.
 */
export async function moveShepherdTask(ctx: TaskCtx, task: Doc<"agent_tasks">, conversationId: Id<"conversations">): Promise<void> {
  if (String(task.originating_conversation_id) === String(conversationId)) return;
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return;
  await patchTask(ctx, task, {
    originating_conversation_id: conversationId,
    user_id: conversation.user_id,
    project_path: conversation.project_path,
  });
}

/** A project trigger whose runs are turns in the project's main session: the
 *  server fires it (projectSources.fireProjectTrigger), never a daemon. */
export function projectRunsInline(task: Pick<Doc<"agent_tasks">, "project_id" | "project_spawn">): boolean {
  return !!task.project_id && !task.project_spawn;
}

/** Wake the server firing for an inline project trigger at its run_at. Every
 *  arming path reaches it (patchTask, insertTask, matchTaskTriggers); the
 *  firing reads the row again, so an outrun wake does nothing. */
export async function scheduleProjectFire(ctx: TaskCtx, task: Pick<Doc<"agent_tasks">, "_id" | "project_id" | "project_spawn">, runAt: number | undefined): Promise<void> {
  if (!projectRunsInline(task) || runAt === undefined || !ctx.scheduler) return;
  await ctx.scheduler.runAfter(Math.max(0, runAt - Date.now()), internal.projectSources.fireProjectTrigger, { task_id: task._id });
}

// A recurring trigger keeps a cadence: slots one interval apart. run_at is when
// the daemon may next claim the row, and it leaves the cadence for a manual
// run, a retry or a limit park. Those writes go through here, which keeps the
// slot the trigger was armed for, so the arming after the run
// (nextArmingAfterRun) returns to the cadence instead of restarting it from
// wherever the detour ended.
// The first cadence slot after `after`: on the wall clock when the routine
// keeps one (hostedWallCadence), else one interval on.
export function nextRecurringRun(task: Pick<Doc<"agent_tasks">, "interval_ms"> & Partial<Pick<Doc<"agent_tasks">, "cadence">>, after: number): number {
  return task.cadence ? nextCadenceRun(task.cadence, after) : after + (task.interval_ms ?? 0);
}

/** The first recurring slot after now, keeping a future slot or the existing
 * interval rhythm. Shared by completion, precheck skips and wake recovery. */
export function nextRecurringSlot(task: Pick<Doc<"agent_tasks">, "interval_ms" | "run_at" | "cadence_slot_at"> & Partial<Pick<Doc<"agent_tasks">, "cadence">>, now: number): number {
  const slot = task.cadence_slot_at ?? task.run_at ?? now;
  if (slot > now) return slot;
  if (task.cadence || !task.interval_ms) return nextRecurringRun(task, now);
  return slot + (Math.floor((now - slot) / task.interval_ms) + 1) * task.interval_ms;
}

/** A delivered event firing consumes what it saw. Events received after its
 * claim remain due for the next run; an empty subscription stays disarmed. */
export function eventBatchAfterFiring(task: Pick<Doc<"agent_tasks">, "pending_events">, now: number): Pick<Doc<"agent_tasks">, "pending_events" | "run_at"> {
  const late = (task.pending_events ?? []).filter((event) => event.after_claim);
  return { pending_events: late.length ? late : undefined, run_at: late.length ? now : undefined };
}

const clearedFiringLease = { lease_holder: undefined, lease_expires_at: undefined, firing_claimed_at: undefined, firing_message_id: undefined };

// Re-arm a retired schedule. Exists for the hide-gesture affordance: killing a
// session cancels its injecting schedules as a side effect (see
// cancelTasksBoundToConversation), and both the "Keep schedule" toast action
// and undo-of-hide need to reverse exactly that side effect. Also revives a
// failed schedule. Recurring re-arms one interval out (not an immediate fire),
// or at the next slot it already had when a stop took it;
// a once-task keeps its future run_at or re-arms a minute out. Pending event
// batches keep their future time or become due now; empty event triggers stay disarmed.
export async function applyReactivate(ctx: TaskCtx, task: Doc<"agent_tasks">) {
  if (task.status !== "completed" && task.status !== "failed") return false;
  const now = Date.now();
  await patchTask(ctx, task, {
    status: "scheduled",
    ...clearedFiringLease,
    canceled_on_kill_at: undefined,
    canceled_on_kill_from: undefined,
    paused_by_project_id: undefined,
    paused_by_role_id: undefined,
    requested_run_source: undefined,
    // A revived schedule starts fresh: its first firing is not a retry of
    // the dead one (triggerFiringContinues), carries none of its message, and
    // its gate asks again from nothing (a change the dead run never acted on
    // must not read as "unchanged").
    retry_count: 0,
    // Nor is it failing: the dead run stops being its last word (ct-95585).
    last_run_failed: false,
    failed_slots: undefined,
    precheck_message: undefined,
    precheck_delivery_pending: undefined,
    precheck_state: undefined,
    cadence_slot_at: undefined,
    run_at:
      task.schedule_type === "event"
        ? (task.pending_events?.length ? Math.max(task.run_at ?? now, now) : undefined)
        : task.schedule_type === "recurring" && (task.interval_ms || task.cadence)
          ? (task.canceled_on_kill_at ? nextRecurringSlot(task, now) : nextRecurringRun(task, now))
          : task.run_at && task.run_at > now
            ? task.run_at
            : now + 60_000,
  });
  return true;
}

/** How many let-go runs a trigger remembers. */
const LET_GO_RUNS = 10;

/** The row's list with one more run the trigger let go (let_go_runs). */
export function letGoRun(task: Pick<Doc<"agent_tasks">, "let_go_runs">, uuid: string | undefined, replaced = false): { let_go_runs?: Doc<"agent_tasks">["let_go_runs"] } {
  return uuid ? { let_go_runs: [...(task.let_go_runs ?? []).filter((r) => r.uuid !== uuid), { uuid, at: Date.now(), ...(replaced ? { replaced } : {}) }].slice(-LET_GO_RUNS) } : {};
}

/** The run a trigger's park names: the parked id, or after a beat or a claim dropped that, the last run while the block's mark stands. */
export const parkedRunOf = (task: Pick<Doc<"agent_tasks">, "parked_run_session_uuid" | "parked_run_at" | "last_run_session_uuid">): string | undefined =>
  task.parked_run_session_uuid ?? (task.parked_run_at !== undefined ? task.last_run_session_uuid : undefined);

/** Whether the firing is that of a run that met a usage limit: it waits, or the claim resumed or replaced it and it has not ended. */
export const heldRun = (task: { parked_run_session_uuid?: string; parked_run_at?: number }): boolean =>
  !!task.parked_run_session_uuid || task.parked_run_at !== undefined;

/** What a report from `uuid` is when the trigger let that run go: "drop" while a newer firing runs, is parked or was the last to
 *  end, since it would end or overwrite that one; "late" when the run is still the last one and was counted as it went on.
 *  Undefined: any other report (a replaced run's included, while nothing newer has started). */
export function olderRunReport(task: Pick<Doc<"agent_tasks">, "let_go_runs" | "status" | "lease_holder" | "lease_expires_at" | "parked_run_session_uuid" | "last_run_session_uuid">, uuid: string | undefined, now = Date.now()): "drop" | "late" | undefined {
  const run = uuid ? task.let_go_runs?.find((r) => r.uuid === uuid) : undefined;
  if (!run) return undefined;
  if (firingDriven(task, now) || task.parked_run_session_uuid || task.last_run_session_uuid !== uuid) return "drop";
  return run.replaced ? undefined : "late";
}

/** What the end of a parked run takes from the row, and what it leaves: the parked thread and the block's mark go, and the run is
 *  one the trigger let go. A stop in the middle of the run ends the firing too, or a firing that comes after it would put its frame into
 *  the run the person stopped, and that run's late report or an older switch's continue would land beside the new one. A pause
 *  does not end one (the run's thread may go on, and the next claim looks at it before it sends anything). */
export function givenUpPark(task: Pick<Doc<"agent_tasks">, "parked_run_session_uuid" | "parked_run_at" | "last_run_session_uuid" | "let_go_runs">): { parked_run_session_uuid?: undefined; parked_run_at?: undefined; let_go_runs?: Doc<"agent_tasks">["let_go_runs"] } {
  return { parked_run_session_uuid: undefined, parked_run_at: undefined, ...letGoRun(task, parkedRunOf(task), true) };
}

/** What a trigger edit does to a run parked at a limit, and the one rule for it: the owner's change wins. An edit of the
 *  agent, account, profile or definition (and, for a Codex profile run, its model) drops the parked session and the block's mark (also when only the mark is left; the patch says so, in every path that edits them), and
 *  a claim whose trigger moved some other way (the definition's own client) drops it in parkedRunKept (agentTaskPins.ts). */
export function parkedRunDroppedBy(task: Pick<Doc<"agent_tasks">, "parked_run_session_uuid" | "parked_run_at" | "last_run_session_uuid" | "let_go_runs" | "agent_type" | "codex_profile">, patch: Record<string, unknown>, changed: readonly string[]): Partial<ReturnType<typeof givenUpPark>> {
  const moved = changed.some((k) => (k === "agent_type" ? ((patch.agent_type as string | undefined) ?? "claude") !== (task.agent_type ?? "claude") : ["cc_account", ...TRIGGER_PROFILE_FIELDS, "agent_definition", ...(task.codex_profile ? ["model"] : [])].includes(k))); // a Codex profile run keeps its thread's model, so a new one is a new run
  return (task.parked_run_session_uuid || task.parked_run_at !== undefined) && moved ? givenUpPark(task) : {};
}

// Resolve a spawned run's conversation (session_id IS the uuid the daemon
// assigned via `claude --session-id`) and stamp agent_task_id on it, so the run
// stays attributable to its schedule forever — not just while it's the latest.
// A spawned run nests under the session that armed it (runParentOf) as a
// subagent row, the same shape `cast spawn --subagent` makes, so it never
// surfaces as a loose inbox card nobody owns. The daemon stamps both
// at birth (createConversation agent_task_id + parent_conversation_id); this
// is the backfill for rows born without them. Idempotent; returns the
// conversation, or null if it hasn't synced yet.
export async function stampRunConversation(
  ctx: TaskCtx,
  userId: Id<"users">,
  task: Doc<"agent_tasks">,
  runSessionUuid: string,
  // `spawned`: the caller is the daemon naming a run it launched (the run's own create or its link). Only such a call
  // pins, and only the conversation that run began: one born after this claim (or the run being resumed), never the
  // session that armed the trigger or any other that a hand-typed `cast trigger complete` names.
  opts: { backfill?: boolean; spawned?: boolean } = {},
): Promise<Doc<"conversations"> | null> {
  const conv = await ctx.db
    .query("conversations")
    .withIndex("by_session_id", (q: any) => q.eq("session_id", runSessionUuid))
    .filter((q: any) => q.eq(q.field("user_id"), userId))
    .first();
  if (!conv) return null;
  const patch: Record<string, any> = {};
  const firstStamp = conv.agent_task_id !== task._id;
  if (firstStamp) patch.agent_task_id = task._id;
  // A run is never a loose inbox card. It nests under the session that armed
  // it (runParentOf: every spawn schedule, repeating included) whatever that
  // session's inbox state, a stashed parent or a subagent worker included: the
  // outcomes a person must see wake the parent (runOwnerWakeOf), and a wake
  // brings a stashed or killed parent back, so hiding the run loses nothing.
  // A repeating run with no parent to nest under is born stashed instead, and
  // surfaces only for those same outcomes (wakeRunOwner). A once run with no
  // parent stays a card: its single result is the deliverable. Only the first
  // stamp hides, so a run the user brought back stays back; the backfill
  // (nestLooseTriggerRuns) applies the rule to runs stamped before it existed.
  // A run blocked on the human is an open ask and is never hidden.
  if (!conv.parent_conversation_id) {
    const parent = runParentOf(task);
    const parentConv = parent && parent.toString() !== conv._id.toString() ? await ctx.db.get(parent) : null;
    if (parentConv && parentConv.user_id.toString() === userId.toString()) {
      patch.parent_conversation_id = parent;
      patch.is_subagent = true;
      Object.assign(patch, inheritNoMemory(parentConv));
    } else if (
      (firstStamp || opts.backfill) &&
      task.schedule_type !== "once" &&
      !conv.inbox_stashed_at &&
      !conv.inbox_pinned_at &&
      conv.thread_state_status !== "blocked"
    ) {
      patch.inbox_stashed_at = Date.now();
    }
  } else if (firstStamp && !conv.no_memory) {
    // Born with its parent already linked: the flag comes from that parent the first time the run is stamped.
    Object.assign(patch, await noMemoryFor(ctx, undefined, conv.parent_conversation_id));
  }
  if (opts.spawned && beganWithThisRun(task, conv)) Object.assign(patch, runPinsOf(task, conv));
  if (Object.keys(patch).length > 0) {
    await ctx.db.patch(conv._id, patch);
    Object.assign(conv, patch);
  }
  return conv;
}

// Kill is the strongest triage gesture — "make this stop". Any armed schedule
// that INJECTS into the killed conversation (originating_conversation_id, the
// `--context current` kind) would resurrect it on its next fire — the
// scheduler's injection un-kills the session for delivery — silently defeating
// the kill. So killSession cancels those schedules in the same transaction.
// Schedules that merely post summaries to the conversation
// (target_conversation_id) never wake it, and spawn-type schedules whose RUN
// was killed are untouched: each run is its own session, and killing one run
// doesn't mean "stop the program" — the schedule strip on the run gives the
// user that verb explicitly.
export async function cancelTasksBoundToConversation(
  ctx: TaskCtx,
  userId: Id<"users">,
  conversationId: Id<"conversations">
): Promise<number> {
  const tasks = (await liveTasksOf(ctx, conversationId)).filter((task) => String(task.user_id) === String(userId));
  // A restore re-arms exactly what this kill stopped, not naturally finished work.
  await patchTasks(ctx, tasks.map((task) => ({ task, patch: { status: "completed", canceled_on_kill_at: Date.now(), canceled_on_kill_from: task.status, ...(firingUnderWay(task) ? givenUpPark(task) : {}) } })));
  return tasks.length;
}

// The tasks one conversation originated, read through the conversation's own
// index. A kill and its undo run this once per session in the tree; scanning
// the runner's tasks by status instead read their whole trigger history each
// time (2.3 MB per session for a heavy user), so undoing the kill of a session
// with a handful of subagents read 19 MB in one mutation and was refused.
export async function tasksOriginatedBy(ctx: TaskCtx, conversationId: Id<"conversations">): Promise<Doc<"agent_tasks">[]> {
  return await ctx.db
    .query("agent_tasks")
    .withIndex("by_originating_conversation", (q: any) => q.eq("originating_conversation_id", conversationId))
    .collect();
}

export async function runnerTasksOriginatedBy(ctx: TaskCtx, userId: Id<"users">, conversationId: Id<"conversations">) {
  return (await tasksOriginatedBy(ctx, conversationId)).filter((task) => task.user_id.toString() === userId.toString());
}

/** The session a role is seated in: its anchor's conversation, read as a
 *  leaf (orgRoles.standingConversationOf reaches the big import cycle). */
export async function roleSeatOf(ctx: TaskCtx, roleId: Id<"org_roles"> | undefined): Promise<Doc<"conversations"> | null> {
  const role = roleId ? await ctx.db.get(roleId) : null;
  const anchor = role?.anchor_id ? await ctx.db.get(role.anchor_id) : null;
  return anchor?.conversation_id ? await ctx.db.get(anchor.conversation_id) : null;
}

// A role's triggers belong to its standing session, so they fire as the
// account that runs it: that account's daemon claims them (getDueTasks reads
// by user_id), runs their precheck on the session's machine and injects as
// the session's owner (sendMessageToSession). The session changes hands when
// it moves across accounts (a role move, a failover, a device claim), and a
// trigger left under the old account fired from the wrong daemon and was
// refused at every firing (ct-95585). Only a trigger whose home IS its role's
// seat follows the seat: a role trigger pointed anywhere else is never handed
// to whoever owns that session, so nobody can choose a teammate's machine to
// run it on. A person's own trigger on a session is theirs and keeps its owner.
export async function roleTriggerRunnerOf(ctx: TaskCtx, task: Pick<Doc<"agent_tasks">, "role_id" | "user_id" | "originating_conversation_id">): Promise<Id<"users"> | null> {
  const seat = await seatOfRoleTrigger(ctx, task);
  return seat && String(seat.user_id) !== String(task.user_id) ? seat.user_id : null;
}

/** The seat of a role trigger that lives on it; null for a person's trigger
 *  or a role trigger left anywhere else. */
export async function seatOfRoleTrigger(ctx: TaskCtx, task: Pick<Doc<"agent_tasks">, "role_id" | "originating_conversation_id">): Promise<Doc<"conversations"> | null> {
  if (!task.role_id || !task.originating_conversation_id) return null;
  const seat = await roleSeatOf(ctx, task.role_id);
  return seat && String(seat._id) === String(task.originating_conversation_id) ? seat : null;
}

/** The one account that may change what a trigger runs or where (its
 *  precheck, home, prompt, agent, checkout, permissions): for a role trigger
 *  on its seat the account running the seat, which is whose daemon claims it
 *  next (roleTriggerRunnerOf hands it over at the claim, before any precheck
 *  runs), even while the row still names a stale owner; for every other
 *  trigger its owner. Nobody else picks what runs on someone's machine. */
export async function rewriterOf(ctx: TaskCtx, task: Pick<Doc<"agent_tasks">, "role_id" | "user_id" | "originating_conversation_id">): Promise<{ userId: Id<"users">; seat: boolean }> {
  const seat = await seatOfRoleTrigger(ctx, task);
  return seat ? { userId: seat.user_id, seat: true } : { userId: task.user_id, seat: false };
}

/** Hand every role trigger seated on a conversation to the account that runs
 *  it. Returns how many changed hands. */
export async function handRoleTriggersToRunner(ctx: TaskCtx, conversationId: Id<"conversations">): Promise<number> {
  let handed = 0;
  const tasks: Doc<"agent_tasks">[] = await ctx.db.query("agent_tasks")
    .withIndex("by_origin_role", (q: any) => q.eq("originating_conversation_id", conversationId).gt("role_id", undefined)).collect();
  for (const task of tasks) {
    const runner = await roleTriggerRunnerOf(ctx, task);
    if (!runner) continue;
    await patchTask(ctx, task, { user_id: runner });
    handed++;
  }
  return handed;
}

/** Cancel every open task a conversation originated (a retired standing role's
 *  routines): cancelled, not completed, so nothing re-arms them. Returns the count. */
// `only` narrows the cancel to the tasks a caller owns (a seat's own routine),
// leaving whatever else the person armed on the thread alone.
export async function cancelTasksOriginatingFrom(ctx: TaskCtx, conversationId: Id<"conversations">, now = Date.now(), only?: (task: any) => boolean): Promise<number> {
  // A trigger a stop took reads completed, but a wake would arm it again, so it is cancelled with the live ones.
  const taken = (await ctx.db
    .query("agent_tasks")
    .withIndex("by_origin_status", (q: any) => q.eq("originating_conversation_id", conversationId).eq("status", "completed"))
    .collect()).filter((task: any) => task.canceled_on_kill_at !== undefined);
  const tasks = [...await liveTasksOf(ctx, conversationId), ...taken].filter((task) => !only || only(task));
  await patchTasks(ctx, tasks.map((task) => ({ task, patch: { status: "cancelled", canceled_on_kill_at: undefined, canceled_on_kill_from: undefined, updated_at: now, ...givenUpPark(task) } })));
  return tasks.length;
}

// The mirror of cancelTasksBoundToConversation: bring back the schedules a stop
// took. Only tasks stamped canceled_on_kill_at qualify, so a schedule that
// completed naturally stays completed, and so does a once trigger whose firing
// had landed when the stop came. One a pause holds returns paused
// (pauseOnReturn), any other armed. Every way clears the stamp, so a second
// call is a no-op. `since` leaves out what an earlier stop took. Returns how
// many are armed again.
export async function reactivateTasksCanceledOnKill(
  ctx: TaskCtx,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  since = 0,
): Promise<number> {
  return (await bringBackTaken(ctx, userId, conversationId, since)).armed.length;
}

/** The rows as they were while stopped. `left` stays down: an earlier stop's, and anyone else's. */
type BroughtBackRows = Record<"armed" | "paused" | "left", Doc<"agent_tasks">[]>;

async function bringBackTaken(ctx: TaskCtx, userId: Id<"users">, conversationId: Id<"conversations">, since: number): Promise<BroughtBackRows> {
  const out: BroughtBackRows = { armed: [], paused: [], left: [] };
  for (let task of await tasksOriginatedBy(ctx, conversationId)) {
    if (task.status !== "completed" || !task.canceled_on_kill_at) continue;
    if (String(task.user_id) !== String(userId) || task.canceled_on_kill_at < since) {
      out.left.push(task);
      continue;
    }
    const due = await withoutLandedFiring(ctx, task);
    if (!due) continue;
    task = due;
    const pause = await pauseOnReturn(ctx, task);
    if (pause) {
      await patchTask(ctx, task, { status: "paused", ...unmark, ...pause });
      out.paused.push(task);
    } else if (await applyReactivate(ctx, task)) out.armed.push(task);
  }
  return out;
}

const unmark = { canceled_on_kill_at: undefined, canceled_on_kill_from: undefined, ...clearedFiringLease };

/** A stopped trigger before it is armed again, less a firing that had landed:
 *  null for a one-time one, which has had its run and stays ended. */
export async function withoutLandedFiring(ctx: TaskCtx, task: Doc<"agent_tasks">): Promise<Doc<"agent_tasks"> | null> {
  if (!(await firingLanded(ctx, task))) return task;
  if (task.schedule_type === "once") {
    await patchTask(ctx, task, unmark);
    return null;
  }
  const batch = eventBatchAfterFiring(task, Date.now());
  await patchTask(ctx, task, batch);
  return { ...task, ...batch };
}

/** Whether a one-shot or event firing had its message reach the session,
 *  or is on its way there: replaying it would deliver twice. A message the stop
 *  cancelled before any machine took it never landed. */
async function firingLanded(ctx: TaskCtx, task: Doc<"agent_tasks">): Promise<boolean> {
  if ((task.schedule_type !== "once" && task.schedule_type !== "event") || task.canceled_on_kill_from !== "running" || task.firing_claimed_at === undefined) return false;
  return (await messagesForFiring(ctx, task)).some((m) => m.status !== "cancelled"
    || !!(m.claimed_at || m.paste_verified_at || m.delivered_at || m.echo_message_id));
}

/** New claims name their receipt; pre-deployment claims use the existing timestamp lookup. */
export async function messagesForFiring(ctx: TaskCtx, task: Doc<"agent_tasks">): Promise<Doc<"pending_messages">[]> {
  if (!task.originating_conversation_id || task.firing_claimed_at === undefined) return [];
  const rows: Array<Doc<"pending_messages"> | null> = task.firing_generation !== undefined
    ? (task.firing_message_id ? [await ctx.db.get(task.firing_message_id)] : [])
    : await ctx.db.query("pending_messages")
      .withIndex("by_conversation_created", (q: any) => q.eq("conversation_id", task.originating_conversation_id).gte("created_at", task.firing_claimed_at))
      .collect();
  return rows.filter((m): m is Doc<"pending_messages"> => m !== null && m.origin === "scheduler"
    && m.content.includes(`task-id="${task._id}"`));
}

/** The pause a trigger returns under, or null when it returns armed. A project
 *  or a role is asked how it stands now, since a pause or a resume made while
 *  the session was stopped passed the trigger by; the stamp lets its later
 *  resume bring the trigger back. */
async function pauseOnReturn(ctx: TaskCtx, task: Doc<"agent_tasks">): Promise<Partial<Pick<Doc<"agent_tasks">, "paused_by_project_id" | "paused_by_role_id">> | null> {
  if (task.canceled_on_kill_from === "paused") {
    // By hand, or by a project or role that is gone: nobody's resume is coming but a person's.
    const id = task.paused_by_project_id ?? task.paused_by_role_id;
    const by = id ? await ctx.db.get(id) : null;
    if (!by || by.status === "retired") return {};
  }
  return currentTriggerPause(ctx, task);
}

/** The current automatic holds, read together on wake and on either resume.
 * Manual pauses are handled by their caller, independently of these holds. */
export async function currentTriggerPause(ctx: TaskCtx, task: Doc<"agent_tasks">): Promise<Pick<Doc<"agent_tasks">, "paused_by_project_id" | "paused_by_role_id"> | null> {
  const project = task.project_id ? await ctx.db.get(task.project_id) : null;
  const home = task.originating_conversation_id ? await ctx.db.get(task.originating_conversation_id) : null;
  const role = home?.standing_role_id ? await ctx.db.get(home.standing_role_id) : null;
  const agenda = role && task.title === ROLE_AGENDA_TITLE && String(task.role_id ?? "") === String(role._id);
  const projectHeld = project && projectQuiet(project.status);
  const roleHeld = role && (role.status === "paused" || (agenda && !(await roleAgendaWanted(ctx, role))));
  return projectHeld || roleHeld ? {
    paused_by_project_id: projectHeld ? project._id : undefined,
    paused_by_role_id: roleHeld ? role._id : undefined,
  } : null;
}

/**
 * A stopped session is back: arm the triggers its stop took. The one path for a
 * restore, a Restart and a message (agentTasks.rearmOnWake).
 *
 * `by` is the person bringing it back. It scans the runner's triggers, and that
 * person's own when they are someone else, the two scans a stop makes. With no
 * person, `since` says which stop's triggers may come back (seatKill
 * wakeRearmsSince).
 *
 * The stop record stays on the row while any stamped triggers remain down,
 * including another owner's. So a record on a session that is not
 * stopped means triggers still wait for a person, and a send into any other
 * session reads nothing for this.
 */
export async function rearmStoppedTriggers(
  ctx: TaskCtx,
  conv: Pick<Doc<"conversations">, "_id" | "user_id" | "stop_record">,
  wake: { by: Id<"users"> } | { since: number },
): Promise<number> {
  return (await bringBackStoppedTriggers(ctx, conv, wake)).armed.length;
}

/** rearmStoppedTriggers, naming the triggers for the note a woken session reads (closedTriggers.ts). */
export async function bringBackStoppedTriggers(
  ctx: TaskCtx,
  conv: Pick<Doc<"conversations">, "_id" | "user_id" | "stop_record">,
  wake: { by: Id<"users"> } | { since: number },
): Promise<BroughtBackRows> {
  const person = "by" in wake ? wake.by : null;
  const own = await bringBackTaken(ctx, conv.user_id, conv._id, "since" in wake ? wake.since : 0);
  let out = own;
  if (person && String(person) !== String(conv.user_id)) {
    const theirs = await bringBackTaken(ctx, person, conv._id, 0);
    out = { armed: [...own.armed, ...theirs.armed], paused: [...own.paused, ...theirs.paused], left: theirs.left };
  }
  if (conv.stop_record && !out.left.length) await ctx.db.patch(conv._id, { stop_record: undefined });
  return out;
}

/**
 * Whether a patch on a session's row is the restore or undo gesture that brings
 * its triggers back (dispatch.ts): it clears a hide stamp the row had. Read it on
 * the row as it was before the patch.
 *
 * Both stamps count, because the two kill surfaces do not write the same fields:
 * applyHideTransition stamps inbox_dismissed_at and inbox_killed_at, while the
 * killSession command stamps inbox_killed_at alone.
 *
 * A session a machine's message already brought back has neither, and keeps its
 * stop record while triggers a person stopped are still down. The same gesture on
 * it, which then clears only its stash, brings those back.
 */
export function patchBringsTriggersBack(
  row: Pick<Doc<"conversations">, "inbox_dismissed_at" | "inbox_killed_at" | "stop_record">,
  patch: Record<string, unknown>,
): boolean {
  // A new kill may clear the stash in the same patch. Its clears are not a restore.
  if (patch.inbox_dismissed_at || patch.inbox_killed_at) return false;
  const clears = (field: string) => field in patch && !patch[field];
  if (row.inbox_dismissed_at || row.inbox_killed_at) {
    return (clears("inbox_dismissed_at") && !!row.inbox_dismissed_at) || (clears("inbox_killed_at") && !!row.inbox_killed_at);
  }
  return !!row.stop_record && (clears("inbox_dismissed_at") || clears("inbox_killed_at") || clears("inbox_stashed_at"));
}

/** A project at rest: paused, or done. Its triggers wait with it. */
export function projectQuiet(status: string | undefined): boolean {
  return status === "paused" || status === "done";
}

/** A project's status moved: going quiet pauses every armed trigger it feeds
 *  and stamps each, waking resumes only the ones its quiet paused, so a
 *  trigger a person paused by hand stays paused. Same rule as a role's pause
 *  (org-staffing.md S25). */
export async function syncProjectTriggers(ctx: TaskCtx, projectId: Id<"projects">, from: string | undefined, to: string | undefined): Promise<number> {
  if (projectQuiet(from) === projectQuiet(to)) return 0;
  const rows: Doc<"agent_tasks">[] = await ctx.db.query("agent_tasks").withIndex("by_project", (q: any) => q.eq("project_id", projectId)).collect();
  let moved = 0;
  for (const t of rows) {
    if (projectQuiet(to) && (t.status === "scheduled" || t.status === "running")) {
      await patchTask(ctx, t, { status: "paused", paused_by_project_id: projectId, paused_by_role_id: undefined, ...(t.status === "scheduled" ? { lease_holder: undefined, lease_expires_at: undefined } : {}) }); // a scheduled row's lease is never carried into a pause (firingUnderWay)
      moved++;
    } else if (!projectQuiet(to) && t.status === "paused" && String(t.paused_by_project_id ?? "") === String(projectId)) {
      // An event trigger stays disarmed until its next event, as applyResume leaves it, unless it has a time to run at (an open
      // window, a run that asked to look again, a run parked at a usage limit) or events that wait.
      const pause = await currentTriggerPause(ctx, t);
      if (pause) await patchTask(ctx, t, { status: "paused", ...pause });
      else if (firingUnderWay(t)) await patchTask(ctx, t, { status: "running", paused_by_project_id: undefined, paused_by_role_id: undefined }); // the run the pause left under way goes on
      else {
        const now = Date.now();
        const run_at = t.schedule_type === "event" && t.run_at === undefined && !t.pending_events?.length ? undefined : Math.max(t.run_at ?? 0, now);
        await patchTask(ctx, t, { status: "scheduled", paused_by_project_id: undefined, paused_by_role_id: undefined, run_at });
      }
      moved++;
    }
  }
  return moved;
}

export function offCadence(task: Doc<"agent_tasks">, runAt: number): { run_at: number; cadence_slot_at?: number } {
  return task.schedule_type === "recurring"
    ? { run_at: runAt, cadence_slot_at: task.cadence_slot_at ?? task.run_at }
    : { run_at: runAt };
}

// The newest conversation stamped as a run of this task (linkRunConversation
// stamps agent_task_id within seconds of the spawn), for callers that hold
// no run uuid: the reclaim sweep judging a lapsed lease.
export async function latestRunConversation(ctx: TaskCtx, task: Doc<"agent_tasks">): Promise<Doc<"conversations"> | null> {
  if (task.originating_conversation_id) return null;
  const runs: Doc<"conversations">[] = await ctx.db
    .query("conversations")
    .withIndex("by_agent_task", (q: any) => q.eq("agent_task_id", task._id))
    .collect();
  const latest = runs.sort((a, b) => b._creationTime - a._creationTime)[0];
  // Through the stamp, so the run nests under its owner like every other path.
  return latest ? stampRunConversation(ctx, task.user_id, task, latest.session_id) : null;
}

/** The run the firing holding the lease started, or null. A run conversation from before this firing's claim belongs
 *  to an earlier firing: judging a lapsed lease by it retired healthy triggers on a two-day-old run (ct-92447). A row
 *  claimed before firing_claimed_at existed falls back to when the previous firing ended. */
export function runOfCurrentFiring<T extends { _creationTime: number }>(
  task: Pick<Doc<"agent_tasks">, "firing_claimed_at" | "last_run_at" | "last_precheck_skip_at">,
  latest: T | null,
): T | null {
  const firingBegan = task.firing_claimed_at ?? Math.max(task.last_run_at ?? 0, task.last_precheck_skip_at ?? 0);
  return latest && latest._creationTime >= firingBegan ? latest : null;
}

export async function firingRunConversation(ctx: TaskCtx, task: Doc<"agent_tasks">): Promise<Doc<"conversations"> | null> {
  return runOfCurrentFiring(task, await latestRunConversation(ctx, task));
}

/** A firing its daemon lost before any run began: due again at once, with no
 *  retry counted. A watch keeps the time it was owed, so its overdue alert
 *  still counts from there. */
export function lostFiringFields(task: Doc<"agent_tasks">, now: number) {
  return {
    status: "scheduled" as const,
    ...offCadence(task, task.watch ? task.run_at ?? now : now),
    requested_run_source: task.last_run_source === "manual" ? "manual" as const : undefined,
    lease_holder: undefined,
    lease_expires_at: undefined,
  };
}

/** The run record of a firing its --precheck gate refused: no agent ran, so
 *  the skip row is the run. `fields` re-arm the trigger as a finished run
 *  would (nextArmingAfterRun) and carry whatever else this skip sets. */
export async function recordPrecheckSkip(
  ctx: TaskCtx,
  task: Doc<"agent_tasks">,
  skip: { command: string; exit_code?: number; timed_out: boolean; duration_ms: number; output?: string; reason: string; source: string },
  fields: Record<string, unknown>,
): Promise<void> {
  const now = Date.now();
  await ctx.db.insert("agent_task_precheck_skips", { task_id: task._id, user_id: task.user_id, ...skip, created_at: now });
  await patchTask(ctx, task, {
    last_precheck_skip_at: now,
    last_precheck_skip_reason: skip.reason,
    last_precheck_skip_errored: triggerPrecheckErrored(skip),
    // A firing that recorded its skip worked: retries count failures in a row,
    // never across healthy firings. A skip ran no agent, so it says nothing
    // about the last real run: failed_slots and last_run_failed stand until a
    // clean run or a re-arm (ct-95585).
    retry_count: 0,
    lease_holder: undefined,
    lease_expires_at: undefined,
    ...givenUpPark(task), // a daemon's skip never gets here with a waiting run (skipTaskRun); the server's own refusal ends its firing
    ...fields,
  });
}

/** The conversation `id` names, or null when the caller cannot read it. */
export async function accessibleConversationId(ctx: { db: any }, userId: Id<"users">, id: string): Promise<Id<"conversations"> | null> {
  const convId = ctx.db.normalizeId("conversations", id);
  const conv = convId ? await ctx.db.get(convId) : null;
  return conv && (await canAccessConversation(ctx, userId, conv)) ? convId : null;
}
