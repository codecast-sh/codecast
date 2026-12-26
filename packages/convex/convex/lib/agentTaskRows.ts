// The agent_tasks writes a conversation's lifecycle needs: the one patch path
// (patchTask, which keeps conversations.armed_trigger_kind true), a kill's
// cancel and its undo, and stamping a run's conversation. Kept apart from
// agentTasks.ts so conversations.ts and cleanup.ts can call them without
// importing agentTasks, which reaches the big import cycle (ct-92432).
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { armedTriggerKindFor, type ArmedTriggerKind } from "../dormancy";
import { runParentOf, triggerPrecheckErrored } from "@codecast/shared/contracts";
import { hostedHomeStamp } from "../assistant/routines";
import { makePermanent } from "./accessKeys";
import { nextCadenceRun } from "@platform/assistant/cadence";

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
  const kind = armedTriggerKindFor(await tasksOriginatedBy(ctx, conversationId));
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

// Patch a trigger and keep its home's armed_trigger_kind in step, and its new
// home's when the patch moves it.
export async function patchTask(ctx: TaskCtx, task: Doc<"agent_tasks">, patch: Record<string, any>) {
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
  await ctx.db.patch(task._id, patch);
  if (String(home) === String(newHome)) {
    // A trigger that ends recomputes its home outright: it may be the last to write there, so nothing later would correct a wrong stamp.
    if (home && ends) await refreshArmedTriggerKind(ctx, home);
    else if (home) await followArmedTrigger(ctx, home, before, after);
  } else {
    if (home) await followArmedTrigger(ctx, home, before, "none");
    if (newHome) await followArmedTrigger(ctx, newHome, "none", after);
  }
  // A run session the schedule now names as its last: the schedule's link must never dangle (a temporary session is made permanent).
  if (patch.last_run_conversation_id) await makePermanent(ctx, patch.last_run_conversation_id, triggerSpent(next.status) ? "task" : "schedule");
  await followShepherdTrigger(ctx, rowBefore, next.status, patch);
  if (("run_at" in patch || "status" in patch) && next.status === "scheduled") await scheduleProjectFire(ctx, next, next.run_at);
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
  if (home && task.event_filter?.event_type === "task_shepherd") return await followTaskShepherdTrigger(ctx, task, home, status, patch);
  if (!home || task.event_filter?.event_type !== "pr_shepherd") return;
  const [wasSpent, isSpent] = [triggerSpent(task.status), triggerSpent(status)];
  const killed = !!patch.canceled_on_kill_at && !task.canceled_on_kill_at;
  const owner = async (): Promise<Doc<"pull_requests"> | undefined> =>
    (await ctx.db.query("pull_requests").withIndex("by_shepherd_conversation", (q: any) => q.eq("shepherd_conversation_id", home)).collect())
      .find((row: Doc<"pull_requests">) => row.shepherd_task_id === task._id);
  // A run that failed for the last time sent nothing, so its trigger is not read as running any more.
  const held = { _id: task._id, originating_conversation_id: home, status: status === "failed" ? status : task.status, run_at: task.run_at, last_run_at: task.last_run_at };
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

// A session's task shepherd trigger (taskShepherd.ts). What waits lives on the shepherd rows, never on the trigger, so
// whatever happens to it loses nothing: a stood-down or killed trigger turns the shepherd off (a kill's undo turns it back
// on), a pause drops the run it held (what it said is owed again) and a resume starts the chain again. A run claiming
// the trigger settles what its message carried, and the end of that run starts the chain for what waits (what did not
// fit in the message, or came while it ran), so a chain that gave up on a long run leaves nothing with nobody coming.
// Every event names the trigger, and the rows act only if they hold it: a late word about an old trigger turns nothing off.
// These are the writes that reach it: every patch of a trigger goes through patchTask above, a claim (agentTasks
// claimNext), a run's end (completed or retried: the running status going back), a stale lease's reclaim, a pause and
// resume (agentTasks applyPause/applyResume) and a cancel or kill. orgHandoff's raw cancel of scheduled or paused role
// triggers is the one write that does not pass here, and a shepherd trigger belongs to a session, never to a role.
async function followTaskShepherdTrigger(ctx: TaskCtx, task: Doc<"agent_tasks">, home: Id<"conversations">, status: string, patch: Record<string, any>): Promise<void> {
  const tell = (mode: "spent" | "killed" | "rearm" | "pause" | "resume" | "claimed" | "ended") => ctx.scheduler?.runAfter(0, (internal as any).taskShepherd.triggerChanged, { conversation_id: home, trigger_id: task._id, mode });
  const [wasSpent, isSpent] = [triggerSpent(task.status), triggerSpent(status)];
  if (!wasSpent && isSpent) await tell(!!patch.canceled_on_kill_at && !task.canceled_on_kill_at ? "killed" : "spent");
  else if (wasSpent && !isSpent && task.canceled_on_kill_at) await tell("rearm");
  else if (task.status !== "paused" && status === "paused") {
    await tell("pause");
    if (task.run_at != null) await ctx.db.patch(task._id, { run_at: undefined });
  } else if (task.status === "paused" && status === "scheduled") await tell("resume");
  else if (task.status !== "running" && status === "running") await tell("claimed");
  else if (task.status === "running" && status !== "running" && !isSpent) await tell("ended");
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

// Re-arm a retired schedule. Exists for the hide-gesture affordance: killing a
// session cancels its injecting schedules as a side effect (see
// cancelTasksBoundToConversation), and both the "Keep schedule" toast action
// and undo-of-hide need to reverse exactly that side effect. Also revives a
// failed schedule. Recurring re-arms one interval out (not an immediate fire);
// a once-task keeps its future run_at or re-arms a minute out.
export async function applyReactivate(ctx: TaskCtx, task: Doc<"agent_tasks">) {
  if (task.status !== "completed" && task.status !== "failed") return false;
  await patchTask(ctx, task, {
    status: "scheduled",
    canceled_on_kill_at: undefined,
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
    precheck_state: undefined,
    cadence_slot_at: undefined,
    run_at:
      task.schedule_type === "event"
        ? undefined
        : task.schedule_type === "recurring" && task.interval_ms
          ? nextRecurringRun(task, Date.now())
          : task.run_at && task.run_at > Date.now()
            ? task.run_at
            : Date.now() + 60_000,
  });
  return true;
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
  opts: { backfill?: boolean } = {},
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
    } else if (
      (firstStamp || opts.backfill) &&
      task.schedule_type !== "once" &&
      !conv.inbox_stashed_at &&
      !conv.inbox_pinned_at &&
      conv.thread_state_status !== "blocked"
    ) {
      patch.inbox_stashed_at = Date.now();
    }
  }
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
  let cancelled = 0;
  for (const task of await runnerTasksOriginatedBy(ctx, userId, conversationId)) {
    if (task.status !== "scheduled" && task.status !== "running" && task.status !== "paused") continue;
    // Stamp WHY it completed: a restore of the killed session re-arms exactly
    // the schedules this kill took down (reactivateTasksCanceledOnKill),
    // without touching schedules that ran to natural completion.
    await patchTask(ctx, task, { status: "completed", canceled_on_kill_at: Date.now() });
    cancelled++;
  }
  return cancelled;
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
  for (const task of await tasksOriginatedBy(ctx, conversationId)) {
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
  let cancelled = 0;
  for (const task of await tasksOriginatedBy(ctx, conversationId)) {
    if (task.status === "cancelled" || task.status === "completed" || task.status === "failed") continue;
    if (only && !only(task)) continue;
    await patchTask(ctx, task, { status: "cancelled", updated_at: now });
    cancelled++;
  }
  return cancelled;
}

// The mirror of cancelTasksBoundToConversation: re-arm the schedules a kill
// canceled, called on the un-kill transition (web restore / undo, cast
// undismiss). Only tasks stamped canceled_on_kill_at qualify — a schedule that
// completed naturally stays completed. Reuses applyReactivate, which also
// clears the stamp so a second restore is a no-op.
export async function reactivateTasksCanceledOnKill(
  ctx: TaskCtx,
  userId: Id<"users">,
  conversationId: Id<"conversations">
): Promise<number> {
  let rearmed = 0;
  for (const task of await runnerTasksOriginatedBy(ctx, userId, conversationId)) {
    if (task.status !== "completed" || !task.canceled_on_kill_at) continue;
    if (await applyReactivate(ctx, task)) rearmed++;
  }
  return rearmed;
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
      await patchTask(ctx, t, { status: "paused", paused_by_project_id: projectId, paused_by_role_id: undefined });
      moved++;
    } else if (!projectQuiet(to) && t.status === "paused" && String(t.paused_by_project_id ?? "") === String(projectId)) {
      // An event trigger stays disarmed until its next event, as applyResume
      // leaves it, unless a window was open at the pause: its lines run now.
      const now = Date.now();
      const run_at = t.schedule_type === "event" ? (t.pending_events?.length ? now : undefined) : Math.max(t.run_at ?? 0, now);
      await patchTask(ctx, t, { status: "scheduled", paused_by_project_id: undefined, run_at });
      moved++;
    }
  }
  return moved;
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
    ...fields,
  });
}
