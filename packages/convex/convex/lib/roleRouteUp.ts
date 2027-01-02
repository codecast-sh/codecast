// A waiting session's route up to the role that hears for it, and a server
// written trigger run (a role's event, a project's source). A leaf apart from
// agentTasks.ts, so the needs-input path (notifications, idleSummary, owner
// waits) does not load the whole trigger module.
import { ACTIVE_AGENT_STATUSES, DAEMON_COMMAND_TTL_MS, HEARTBEAT_ALIVE_MS, isLocalCommandLine, isRecoveryContinueClientId, isToolResultCarrier, isTriggerFrameOf, triggerFiringSource, type RoleCard, type WaitingSession, triggerRunFrame, isClosedSession } from "@codecast/shared/contracts";
import { BLOCKED_FLAG_CLEAR, isBlockedConversation } from "../ccAccountsShared";
import { withoutKeptNote } from "./blockedWorkers";
import { type TaskCtx, messagesForFiring, patchTask, nextRecurringSlot, eventBatchAfterFiring, offCadence, parkedRunOf, heldRun } from "./agentTaskRows";
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { roleManagers } from "@codecast/shared/contracts/orgLead";
import { shownCharterOf } from "./roleCharter";
import { linkReaderFor } from "./access";
import { NOBODY, readRoleDoc, type RoleDocKind } from "./roleDocs";
import { roleServedInitiatives, servedMetricLines } from "./roleInitiatives";
import { roleReportsOf } from "../orgPeople";
import { reportWaitsWords } from "@codecast/shared/contracts/personProfile";
import { declaredStatus } from "@codecast/shared/contracts/inboxPlacement";
import type { AreaChange } from "@codecast/shared/contracts/orgAreas";
import { type RoleEventSpec, ROLE_NEEDS_INPUT_SPEC, findRoleEventTrigger, roleMachineAway } from "./orgRoutine";
import { reachableRole, enqueuePendingMessage, patchPendingMessageStatus, planStuckMessageHeal } from "../pendingMessages";
import { RESUME_TEXT } from "../pendingMessageWrites";
import { firingDriven, firingUnderWay, resumedFiringOf } from "@codecast/shared/contracts/triggerAgent";
export { firingDriven, firingUnderWay };
import { CLAIM_HOLD_MS } from "./sendRows";
import { runnerDeviceOf } from "./runnerDevice";
import { standingSessionOf } from "./sessionTell";
import { isSpawnedWorker } from "./workerSettleTrigger";
import type { PendingEvent } from "./eventFilterValidator";
import { notPriorityCard } from "./priorityCardAccess";
import { ensureRoleEventTrigger } from "./triggerInsert";

export const LEASE_DURATION_MS = 5 * 60 * 1000;

export function isUnansweredClaimRetry(
  task: Pick<Doc<"agent_tasks">, "status" | "lease_holder" | "firing_claimed_at">,
  daemonId: string,
  now: number,
): boolean {
  return task.status === "running" && task.lease_holder === daemonId && task.firing_claimed_at !== undefined
    && now - task.firing_claimed_at < LEASE_DURATION_MS;
}

/** Existing clients use retry_count to recognize a passed gate. The reply
 * carries that continuation hint without spending the stored failure budget.
 * The firing of a run that waited at a usage limit also goes out without its precheck, whatever its mode: the precheck
 * decides whether to start something new, this run passed it, and it may have used up the change that woke it. So the
 * saved precheck state stays where the waking firing left it. Empty and not absent: daemons before 2026-12-31 fill an absent
 * field in from the row they polled, and every daemon runs a firing with an empty precheck. */
export function firingClaimReply<T extends { retry_count?: number; precheck_delivery_pending?: boolean; precheck?: string; parked_run_session_uuid?: string; parked_run_at?: number }>(task: T): T {
  return { ...task, ...(task.precheck_delivery_pending ? { retry_count: Math.max(task.retry_count ?? 0, 1) } : {}), ...(heldRun(task) ? { precheck: "" } : {}) };
}

/** The stored claim and its reply carry the same identity, including retries by one daemon. */
export function nextFiringClaim(task: Pick<Doc<"agent_tasks">, "firing_generation" | "schedule_type" | "requested_run_source">, daemonId: string, now: number, leaseMs: number, protocol?: "claim-v1") {
  return {
    ...claimRunSourceFields(task),
    status: "running" as const,
    lease_holder: daemonId,
    lease_expires_at: now + leaseMs,
    firing_claimed_at: now,
    firing_generation: (task.firing_generation ?? 0) + 1,
    firing_protocol: protocol,
    firing_message_id: undefined,
  };
}

export async function daemonCompletionAllowed(ctx: TaskCtx, task: Doc<"agent_tasks">, args: { daemon_id?: string; firing_generation?: number }): Promise<boolean> {
  if (args.firing_generation !== undefined && args.firing_generation !== task.firing_generation) return false;
  if (!args.daemon_id) return true;
  if (task.lease_holder !== args.daemon_id) return false;
  // Old daemons complete even when send returned null. Only an accepted
  // message can complete an inject firing; a rejected send stays retryable.
  return !task.originating_conversation_id || (firingUnderWay(task)
    && task.firing_claimed_at !== undefined && await hasAcceptedInject(ctx, task));
}

async function hasAcceptedInject(ctx: TaskCtx, task: Doc<"agent_tasks">): Promise<boolean> {
  return task.firing_message_id !== undefined || (task.firing_generation === undefined
    && (await messagesForFiring(ctx, task)).length > 0);
}

/** A daemon's hand-back or precheck skip of a firing whose trigger was paused since: the firing it held goes (its message, if it took one,
 *  settles it first), and nothing else changes. True when the row was such a paused one. */
export async function releasedPausedLease(ctx: TaskCtx, task: Doc<"agent_tasks">, daemonId: string): Promise<boolean> {
  if (task.status !== "paused" || task.lease_holder !== daemonId) return false;
  if (!(await completeAcceptedInject(ctx, task, Date.now()))) await patchTask(ctx, task, { lease_holder: undefined, lease_expires_at: undefined });
  return true;
}

/** A lost send reply must not turn its accepted message into another firing. */
export async function completeAcceptedInject(ctx: TaskCtx, task: Doc<"agent_tasks">, now: number): Promise<boolean> {
  if (!task.originating_conversation_id || !(await hasAcceptedInject(ctx, task))) return false;
  await patchTask(ctx, task, completedFieldsKeepingPause(task, now, {}));
  return true;
}

export function claimRunSourceFields(task: { schedule_type?: string; requested_run_source?: string }) {
  return {
    requested_run_source: undefined,
    last_run_source: triggerFiringSource(task.schedule_type, task.requested_run_source),
  };
}

// The frame a trigger run arrives in, built in one place for every writer (the
// cloud dispatch, a role's needs-input firing, and the daemon's local inject
// through injectFrame): the trigger's prompt with its lifecycle, the role's
// card when the trigger belongs to a role, the waiting session when one fired
// it, and a note when the session is stashed out of the person's sight.

/** What a run is told of a brief or charter limited to its owner. The frame
 *  lands in a session others may read, so it carries none of the text: a
 *  session under an account that can open the document reads it itself, and
 *  any other goes on without. Null for one that is not limited. */
async function limitedDocNote(ctx: TaskCtx, role: any, kind: RoleDocKind, account: Id<"users">): Promise<string | null> {
  if ((await readRoleDoc(ctx, role, kind, NOBODY)).state !== "closed") return null;
  return (await readRoleDoc(ctx, role, kind, account)).state === "open"
    ? "limited to its owner. This session can read it with cast brief; keep its words out of your state line and messages."
    : `limited to its owner, and this session's account can't open it. Go on without it, and don't write a new ${kind}.`;
}

/** `viewerId` is whose grants the scope, the people's waits and the charter are
 *  read with: the caller for `cast org where`. A wake has none: its scope is
 *  read as the person behind the role, and its brief and charter as `account`,
 *  whom the session it lands in runs under. */
export async function roleCardOf(ctx: TaskCtx, roleId: Id<"org_roles"> | undefined, viewerId?: Id<"users">, account?: Id<"users">): Promise<RoleCard | null> {
  const role: any = roleId ? await ctx.db.get(roleId) : null;
  if (!role || role.status === "retired") return null;
  // Every manager, all equal (org-people.md P3), in one name.
  const reports_to = (await Promise.all(roleManagers(role).map(async (to: any) => {
    const parent: any = await ctx.db.get(to.kind === "role" ? to.role_id : to.user_id);
    return to.kind === "role" ? (parent ? `@${parent.handle}` : "") : (parent?.name ?? "");
  }))).filter(Boolean).join(" and ");
  const reader = viewerId ?? account ?? role.host_user_id;
  const charter = (viewerId ? null : await limitedDocNote(ctx, role, "charter", reader)) ?? await shownCharterOf(ctx, role, viewerId ?? NOBODY);
  const brief = await limitedDocNote(ctx, role, "brief", reader);
  const links = linkReaderFor(ctx, viewerId ?? role.host_user_id);
  const projects: any[] = (await Promise.all((role.scope?.project_ids ?? []).map((id: any) => links.row("projects", id)))).filter(Boolean);
  const plans: any[] = (await Promise.all((role.scope?.plan_ids ?? []).map((id: any) => links.row("plans", id)))).filter(Boolean);
  const served = await roleServedInitiatives(ctx, role);
  // The people who report to it and what of its area waits on each, read as
  // the person behind the role unless a reader is named: reporting grants nothing.
  const people = await roleReportsOf(ctx, role, viewerId ?? role.host_user_id, Date.now());
  const firstLine = (t: unknown, n: number) => {
    const line = String(t ?? "").split("\n")[0].trim();
    if (line.length <= n) return line;
    const cut = line.slice(0, n);
    return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), n / 2)).replace(/[\s,;:.]+$/, "")}…`;
  };
  return {
    handle: role.handle,
    name: role.name,
    reports_to,
    scope: [...projects, ...plans].map((r) => r.title).filter(Boolean),
    ...(firstLine(charter, 240) ? { charter: firstLine(charter, 240) } : {}),
    ...(brief ? { brief } : {}),
    goals: projects.map((p) => firstLine(p.goal, 160)).filter(Boolean).slice(0, 3),
    // What the area feeds, up to the top level goal, with each number read
    // against its target: the link from a role's day to the company's goals.
    ...(served.length ? { initiatives: served.map((i) => ({ short_id: i.short_id, title: i.title, metrics: servedMetricLines(i), chain: i.chain.map((c) => c.title) })) } : {}),
    ...(people.length ? { people: people.map((p) => ({ line: p.line, waits: reportWaitsWords(p.waits) })) } : {}),
  };
}

export async function triggerFrameFor(ctx: TaskCtx, task: Doc<"agent_tasks">, conversation: Doc<"conversations"> | null, waiting?: WaitingSession, change?: AreaChange): Promise<string> {
  const stashed = !!conversation && !conversation.inbox_killed_at && !!conversation.inbox_stashed_at;
  return triggerRunFrame(task, { role: await roleCardOf(ctx, task.role_id, undefined, conversation?.user_id ?? task.user_id), waiting, change, stashed });
}

// The route up (org-staffing.md S28): a session that reports to a role needs
// input, and the role's own event trigger fires for it. The run is written
// here rather than armed for the daemon to claim, because an event's run_at
// carries no payload and two sessions that block together would share one
// claim: each firing is its own frame, naming the session that waits. Null
// when nothing fired: the role cannot be reached (reachableRole), or the
// person paused or cancelled the trigger, which is their control over it.
/** The role and the armed trigger that would hear a waiting session, or null
 *  when nothing can: no standing session, the org off, the role's machine
 *  away (roleMachineAway), or the person paused or cancelled the trigger. A
 *  seat from before the trigger existed is armed here, on its first event. */
export async function roleHearing(ctx: TaskCtx, roleId: Id<"org_roles">, spec: RoleEventSpec = ROLE_NEEDS_INPUT_SPEC): Promise<{ standing: Doc<"conversations">; task: Doc<"agent_tasks"> } | null> {
  const reached = await reachableRole(ctx, roleId);
  if (!reached) return null;
  if (roleMachineAway(await runnerDeviceOf(ctx, reached.standing), Date.now())) return null;
  const task = await ctx.db.get((await ensureRoleEventTrigger(ctx, reached.role, reached.standing, spec)).id);
  return task && task.status === "scheduled" ? { standing: reached.standing, task } : null;
}

/** The roles that hear for a waiting session: its role for a session under
 *  one; for a role's own standing session, every role among its role's equal
 *  managers (org-people.md P3); none otherwise. A worker nested under the
 *  session that started it tells that session instead (workerSettle.tellParent),
 *  so no role hears for it. */
export async function routeUpTargets(ctx: TaskCtx, conv: Doc<"conversations">): Promise<{ targets: Id<"org_roles">[]; standingRole: any }> {
  if (isSpawnedWorker(conv as any)) return { targets: [], standingRole: null };
  const standingRole = conv.standing_role_id ? await ctx.db.get(conv.standing_role_id) : null;
  const targets = standingRole
    ? roleManagers(standingRole).flatMap((p: any) => (p.kind === "role" ? [p.role_id as Id<"org_roles">] : []))
    : conv.org_role_id ? [conv.org_role_id] : [];
  return { targets, standingRole };
}

/** Whether a waiting session's route up has a listener, without firing it. */
export async function routeUpHears(ctx: TaskCtx, conv: Doc<"conversations">): Promise<"hears" | "nobody" | "unreachable"> {
  const { targets } = await routeUpTargets(ctx, conv);
  if (!targets.length) return "nobody";
  for (const t of targets) if (await roleHearing(ctx, t)) return "hears";
  return "unreachable";
}

/** The standing session that would hear a wait for the role (roleHearing's rule), writing nothing: a trigger not armed yet would be. */
async function roleListener(ctx: TaskCtx, roleId: Id<"org_roles">): Promise<Id<"conversations"> | null> {
  const reached = await reachableRole(ctx, roleId);
  if (!reached || roleMachineAway(await runnerDeviceOf(ctx, reached.standing), Date.now())) return null;
  const task = await findRoleEventTrigger(ctx, reached.standing, ROLE_NEEDS_INPUT_SPEC.event, reached.role);
  return !task || task.status === "scheduled" ? reached.standing._id : null;
}

/** A wait to route. With `reach` nothing is written or sent: the sessions that would hear it are put there instead, each with how it answers for the wait. */
export type RoutedWait = { why: string; since: number; stuck?: boolean; reach?: Map<Id<"conversations">, "role" | "owner"> };

const pinnedLine = (conv: Doc<"conversations">) => String(conv.thread_state ?? "").split("\n")[0].slice(0, 200);
/** The ask a session's listener was told about, as hand_wake_notified_key holds it. */
export const waitEpisode = (conv: Doc<"conversations">) => `${conv.message_count ?? 0}:${pinnedLine(conv)}`;

/** Whether the session's listener already heard this ask. Nothing new was said
 *  at the same message count. Past it, a pin the session wrote again on its
 *  latest turn, on the line its listener was told, is the same ask: it took a
 *  turn (an acknowledgement, a check) and still waits on the same thing. That
 *  covers a declared block, and a process that ended while its pin says it
 *  waits. A question in prose under an older pin, and an open prompt, are new. */
export function waitAlreadyTold(conv: Doc<"conversations">, wait: Pick<RoutedWait, "why" | "stuck">): boolean {
  const [toldAt, ...toldLine] = String(conv.hand_wake_notified_key ?? "").split(":");
  if (toldAt !== "" && Number(toldAt) === (conv.message_count ?? 0)) return true;
  const line = pinnedLine(conv);
  if (!line || toldLine.join(":") !== line) return false;
  const status = declaredStatus(conv);
  if (wait.why === "stopped" || wait.why === "unresponsive") return status === "blocked" || status === "dormant";
  return !wait.stuck && status === "blocked";
}

/** How long a role holds an ask of a session under it before the ask goes to
 *  its people (notifications.raiseHeldAsk). The role reads it first and passes
 *  up what a person must decide, but its session can stop on a usage limit or
 *  a dead sign-in, or read the ask and leave it, and then nobody hears it. */
export const ROLE_ANSWER_MS = 2 * 60 * 60_000;

/** The role's own session has written to this one since it pinned its state, so
 *  what the pin asks has had its answer, whether or not the agent pinned again. */
export async function roleWroteSincePin(ctx: { db: any }, roleId: string, conv: Doc<"conversations">): Promise<boolean> {
  const standing = await standingSessionOf(ctx, { _id: roleId });
  if (!standing) return false;
  const last = await ctx.db.query("pending_messages")
    .withIndex("by_from_conversation", (q: any) => q.eq("from_conversation_id", standing._id).eq("conversation_id", conv._id))
    .order("desc").first();
  return !!last && last.created_at > (conv.thread_state_at ?? 0);
}

export async function fireRoleNeedsInput(
  ctx: TaskCtx,
  roleId: Id<"org_roles">,
  waiting: WaitingSession,
  clientId: string,
): Promise<Id<"pending_messages"> | null> {
  return fireRoleEvent(ctx, roleId, ROLE_NEEDS_INPUT_SPEC, { waiting }, clientId);
}

/** One firing of a role's event trigger (S28, S29): the run is written into
 *  the standing session as a frame naming what fired it (a waiting session,
 *  an area change), and the trigger's run count moves as on any run. */
export async function fireRoleEvent(
  ctx: TaskCtx,
  roleId: Id<"org_roles">,
  spec: RoleEventSpec,
  about: { waiting?: WaitingSession; change?: AreaChange },
  clientId: string,
): Promise<Id<"pending_messages"> | null> {
  const hearing = await roleHearing(ctx, roleId, spec);
  if (!hearing) return null;
  return deliverTriggerRun(ctx, hearing.task, hearing.standing, clientId, about);
}

/** One run written straight into a session by the server (a role's event, a
 *  project's source): its frame queued as the session's next turn, and the
 *  trigger's run settled as on any run. `pending_events` overrides the row's
 *  when the writer dropped some (a line the session wrote itself). */
export async function deliverTriggerRun(
  ctx: TaskCtx,
  task: Doc<"agent_tasks">,
  conversation: Doc<"conversations">,
  clientId: string,
  about: { waiting?: WaitingSession; change?: AreaChange; pending_events?: PendingEvent[] } = {},
): Promise<Id<"pending_messages">> {
  const frameTask = about.pending_events ? { ...task, pending_events: about.pending_events } : task;
  const id = await enqueuePendingMessage(ctx as any, conversation, task.user_id, {
    content: await triggerFrameFor(ctx, frameTask, conversation, about.waiting, about.change),
    origin: "scheduler",
    client_id: clientId,
  });
  await patchTask(ctx, task, { ...completedTaskRunFields(task, Date.now(), { conversation_id: String(conversation._id) }), ...claimRunSourceFields(task) });
  return id;
}

// A session under a role waits: fire the trigger of the role that hears for
// it, once per ask. A hand tells its role. A role's own standing session tells
// the role it reports to and speaks as the role; one that reports to a person
// is that person's own card and tells nobody ("nobody"). The ask is stamped on
// the row as the message count it was told at and the first line of the
// pinned state, because the needs-input check runs up to three times per
// settle and the reason a session waits can change while it waits (it
// declares blocked, then its process stops); waitAlreadyTold reads it back.
// "unreachable" means the role could not be told (fireRoleNeedsInput
// returned null) and the wait is still the person's to hear about.
export async function routeUpWaitingSession(
  ctx: TaskCtx,
  conv: Doc<"conversations">,
  wait: RoutedWait,
): Promise<"told" | "already" | "nobody" | "unreachable"> {
  // A killed or closed session's settle is its teardown, not a wait to raise.
  if (conv.inbox_killed_at || isClosedSession(conv)) return "nobody";
  const state = pinnedLine(conv);
  if (waitAlreadyTold(conv, wait)) return "already";
  // A session waiting on its own open decision is one ask: posting the
  // decision told the role (sessionDecisions.tellHearingRole), so the block or
  // the settle that follows it tells nobody again. A "question" is that
  // decision itself, routed when its session moves under a role.
  if (wait.why !== "question") {
    const openDecision = await ctx.db
      .query("session_decisions")
      .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", "pending"))
      // A priority card sitting in the session is not its question (lib/priorityCardAccess).
      .filter(notPriorityCard)
      .first();
    if (openDecision) return "already";
  }
  const { targets, standingRole } = await routeUpTargets(ctx, conv);
  if (!targets.length) return "nobody";
  const episode = waitEpisode(conv);
  let told = false;
  for (const target of targets) {
    if (wait.reach) {
      const listener = await roleListener(ctx, target);
      if (listener) wait.reach.set(listener, "role");
      told = told || !!listener;
      continue;
    }
    const id = await fireRoleNeedsInput(ctx, target, {
      short_id: conv.short_id ?? String(conv._id).slice(0, 7),
      title: (conv.title ?? "").slice(0, 80),
      why: wait.why,
      since: wait.since,
      ...(standingRole ? { role: standingRole.handle } : {}),
      state,
    }, `session-waits:${conv._id}:${episode}`);
    told = told || !!id;
  }
  if (!told) return "unreachable";
  if (!wait.reach) {
    await ctx.db.patch(conv._id, { hand_wake_notified_key: episode });
    if (!standingRole) await ctx.scheduler?.runAfter(ROLE_ANSWER_MS, internal.notifications.raiseHeldAsk, { conversation_id: conv._id, episode });
  }
  return "told";
}

export function completedTaskRunFields(
  task: Doc<"agent_tasks">,
  now: number,
  args: {
    summary?: string;
    conversation_id?: string;
    run_session_uuid?: string;
    needs_attention?: boolean;
    rearm_at?: number;
  },
  isLateSummary = false,
): Record<string, any> {
  const updates: Record<string, any> = {
    last_run_at: now,
    last_run_summary: args.summary,
    last_run_failed: false,
    retry_count: 0,
    failed_slots: undefined,
    last_run_conversation_id: args.conversation_id
      ? args.conversation_id as Id<"conversations">
      : undefined,
    last_run_session_uuid: args.run_session_uuid || undefined,
    last_run_needs_attention: !!args.needs_attention,
    lease_holder: undefined,
    lease_expires_at: undefined,
    // The focus was for this run; the next one is the routine's own. So was
    // the precheck's message: paths that build a frame without a claim
    // (cloud dispatch, role events) must not read it again.
    requested_run_focus: undefined,
    precheck_message: undefined,
    precheck_delivery_pending: undefined,
    parked_run_session_uuid: undefined, parked_run_at: undefined, // the run ended: nothing is left to resume
  };
  if (!isLateSummary) {
    updates.run_count = task.run_count + 1;
    Object.assign(updates, rearmedAfterRun(task, nextArmingAfterRun(task, now), args.rearm_at));
  } else if (args.rearm_at !== undefined) {
    // An inject run reports after the daemon already completed and re-armed
    // the row at injection; its recheck moves that arming.
    Object.assign(updates, rearmedAfterRun(task, { status: task.status, run_at: task.run_at }, args.rearm_at));
  }
  return updates;
}

/** A completion that reaches a trigger paused while its firing ran: the run happened, so it is counted and armed as any run is
 *  (a one-off ends completed), and only the pause survives it where something is left to pause. The pause's own stamps stay. */
export function completedFieldsKeepingPause(task: Doc<"agent_tasks">, now: number, args: Parameters<typeof completedTaskRunFields>[2]): Record<string, any> {
  const fields = completedTaskRunFields(task, now, args);
  return task.status === "paused" && fields.status === "scheduled" ? { ...fields, status: "paused" } : fields;
}

// A run that asked to look again (`cast trigger complete --again-in`): the
// trigger fires once more at that time, whatever its schedule. A recurring one
// keeps the slot it would have taken, so the run after the recheck returns to
// the cadence; a one-shot stays armed instead of finishing; an event trigger
// with events still waiting takes them at once, as it would have.
export function rearmedAfterRun(task: Pick<Doc<"agent_tasks">, "schedule_type">, next: Record<string, any>, rearmAt: number | undefined): Record<string, any> {
  if (rearmAt === undefined) return next;
  if (task.schedule_type === "recurring") return { ...next, status: "scheduled", run_at: rearmAt, cadence_slot_at: next.run_at };
  if (task.schedule_type === "event" && next.run_at !== undefined) return next;
  return { ...next, status: "scheduled", run_at: rearmAt };
}

// When a trigger fires next, once this firing is over. Shared by the completion
// path and the precheck skip path so a skipped firing re-arms a recurring
// trigger on its normal cadence instead of leaving it due and re-firing at once.
//
// A recurring trigger re-arms on its cadence: the first slot after now, counted
// from the slot this firing was armed for, never from when the run finished.
// Counting from the finish slid a daily check later by its own runtime every
// day, until it landed just past the 24 hour window its evidence had to fall
// in. A run that outlasts its interval skips the slots it missed, and a manual
// run ahead of the next slot leaves that slot standing.
export function nextArmingAfterRun(task: Pick<Doc<"agent_tasks">, "schedule_type" | "interval_ms" | "run_at" | "cadence_slot_at"> & Partial<Pick<Doc<"agent_tasks">, "pending_events" | "cadence">>, now: number): Record<string, any> {
  if (task.schedule_type === "recurring" && (task.cadence || task.interval_ms)) {
    return { status: "scheduled", run_at: nextRecurringSlot(task, now), cadence_slot_at: undefined };
  }
  // Disarmed until the next webhook, which sets run_at again. The events this
  // run was told about are spent here rather than at the claim: an inject run
  // reads its frame from the row after claiming (injectFrame), so clearing at
  // the claim would hand it an empty list (external-data.md X4). Events that
  // fired while this run held the trigger were never shown to it: they stay,
  // and the trigger is due again at once.
  if (task.schedule_type === "event") {
    return { status: "scheduled", ...eventBatchAfterFiring(task, now) };
  }
  // A one-shot keeps its run_at: nothing reads it once the status is terminal,
  // and it is the record of when this trigger actually fired.
  return { status: "completed" };
}

/** Older daemons forward injectFrame unchanged. Carry the claim in that
 * envelope too, so backend-first rollout does not require a new send argument. */
export async function claimedTriggerFrameFor(ctx: TaskCtx, task: Doc<"agent_tasks">, conversation: Doc<"conversations"> | null): Promise<string> {
  const frame = await triggerFrameFor(ctx, task, conversation);
  if (task.status !== "running" || !task.lease_holder || task.firing_generation === undefined) return frame;
  const claim = encodeURIComponent(JSON.stringify({
    task_id: task._id, generation: task.firing_generation, daemon_id: task.lease_holder,
  }));
  return frame.replace("<scheduled-task", `<scheduled-task claim-v1="${claim}"`);
}

// The run's agent process is gone: the daemon stamps the managed session "stopped" when the process it registered exits (its
// conversation row keeps no such field). A run never registered is not known to be over.
// `since`: a stop stamped before it is an older process's (registering a restarted session leaves the row "stopped" until its
// next status), so it says nothing of a run that went on after it.
export async function runAgentStopped(ctx: TaskCtx, runConv: Doc<"conversations">, since?: number): Promise<boolean> {
  const managed = await ctx.db.query("managed_sessions").withIndex("by_session_id", (q: any) => q.eq("session_id", runConv.session_id)).first();
  // The status's own time moves only when it changes: a write that kept it is stamped agent_status_write_at.
  return managed?.agent_status === "stopped" && (since === undefined || Math.max(managed.agent_status_updated_at ?? 0, managed.agent_status_write_at ?? 0) >= since);
}

// A run's agent parked at a usage limit: the CLI wrote its limit banner and the process ended (a headless `claude -p` cannot
// wait at the dialog an interactive session parks on). Stamped server-side from the banner, exactly like an interactive
// session's park (pending_api_error_kind "limit").
export function runIsLimitParked(runConv: Doc<"conversations"> | null): boolean {
  return runConv?.pending_api_error_kind === "limit";
}

/** A claim that does not resume the parked run starts another in its place, and an edit gives the run up: the old conversation's
 *  limit flag goes, so recovery never revives the run the trigger replaced, and a continue of codecast's own that still waits
 *  for its machine is withdrawn. A switch's later send is refused where it arrives (refusesTakenSwitchContinue). */
export async function releaseReplacedRun(ctx: TaskCtx, task: Pick<Doc<"agent_tasks">, "user_id" | "parked_run_session_uuid" | "parked_run_at" | "last_run_session_uuid">): Promise<void> {
  const conv = await parkedConversation(ctx, { user_id: task.user_id, parked_run_session_uuid: parkedRunOf(task) });
  if (!conv) return;
  await withdrawContinues(ctx, await ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", "pending")).take(50));
  if (conv.pending_api_error) await ctx.db.patch(conv._id, { ...BLOCKED_FLAG_CLEAR, ...withoutKeptNote(conv) });
}

/** The summary of a firing that ended because its run went on in its own session and ended without reporting (parkedRunLook). It
 *  says the report is missing, and a report that comes later is that run's and is counted once (completeTaskRun). */
export const RUN_WENT_ON_WITHOUT_REPORT = "Ended without a report: the run went on in its own session after a usage limit";

/** How soon a trigger looks again at a parked run that something else is working on. */
export const LOOK_AGAIN_MS = 3 * 60_000;

/** How long a conversation may be quiet behind an active status that a beating machine still reports before the status is taken
 *  for frozen. A working agent can be silent a long while (one long tool call, a subagent writing to its own conversation, a
 *  long Codex command), so the bound is long: a frozen status must end some time, and at this size no machine's clock matters. */
export const STATUS_QUIET_MAX_MS = 6 * 60 * 60_000;

/** Whether a restart, switch or reset-credit command of account recovery that names `conv` is on its way: waiting for its
 *  machine and not yet expired, or run without error a moment ago (the machine sends its continue after it ran). A failed or
 *  expired one is not: the banner still standing then means nobody took the run. */
async function recoveryCommandOnItsWay(ctx: TaskCtx, conv: Doc<"conversations">, now: number): Promise<boolean> {
  const names = (c: Doc<"daemon_commands">) => {
    if (c.command !== "switch_account" || !c.args?.includes(String(conv._id))) return false;
    try { return (JSON.parse(c.args).conversation_ids ?? []).includes(String(conv._id)); } catch { return false; }
  };
  const waiting: Doc<"daemon_commands">[] = await ctx.db.query("daemon_commands").withIndex("by_user_pending", (q: any) => q.eq("user_id", conv.user_id).eq("executed_at", undefined)).order("desc").take(200);
  if (waiting.some((c) => now - c.created_at < DAEMON_COMMAND_TTL_MS && names(c))) return true;
  const ran: Doc<"daemon_commands">[] = await ctx.db.query("daemon_commands").withIndex("by_user_pending", (q: any) => q.eq("user_id", conv.user_id).gt("executed_at", now - DAEMON_COMMAND_TTL_MS)).order("desc").take(200);
  return ran.some((c) => !c.error && names(c));
}

/** How long in a row a trigger waits for messages that are retried or have waited in the queue. A paste that never echoes is
 *  handed back and pasted again every couple of minutes, and without an end that cycle would hold the trigger for good. */
export const MESSAGE_WAIT_MAX_MS = 30 * 60_000;

/** Cancels codecast's own continues among `rows` (a recovery client id, and no person's) and the prompt of an earlier firing that
 *  resumed the thread, so none lands beside another run. Called only while no firing of the trigger holds the thread. */
async function withdrawContinues(ctx: TaskCtx, rows: Doc<"pending_messages">[]): Promise<void> {
  for (const row of rows) if (row.human !== true && (resumedFiringOf(row.client_id) || (row.content === RESUME_TEXT && isRecoveryContinueClientId(row.client_id)))) await patchPendingMessageStatus(ctx, row, { status: "cancelled" });
}

/** The message rows of `conv` the trigger must not run beside. One already handed to the agent cannot be taken back, and it may
 *  be a person's own as well as recovery's. The trigger waits for:
 *   - an injected row (in the pane, its echo not in yet) while the healer still waits for the echo (planStuckMessageHeal),
 *     counted from the newest of when the row was made, a daemon claimed it and the paste was verified;
 *   - a pending row a daemon claimed within CLAIM_HOLD_MS: it may paste from there, and a cancel no longer stops it.
 *  A claim says so however old or retried the row is: a daemon's scan stamps none, and every hand-back clears it
 *  (rependPendingMessage), so one that stands belongs to the attempt under way. A row on its first way in ends by itself. One
 *  that is not (made longer than CLAIM_HOLD_MS ago, a hold reason, a retry) can be pasted again and again, so once the trigger
 *  has waited MESSAGE_WAIT_MAX_MS in a row (`waitingSince`) it holds no longer. A verified paste holds one ack grace and then
 *  ends as delivered or failed.
 *  When nothing holds, every continue of codecast's own that has not landed is cancelled, so none lands beside the run the
 *  trigger takes. A user row that echoes lifts a limit park in the same mutation that marks it delivered, so there is no moment
 *  with a delivered row and the banner up. */
async function messageOnItsWay(ctx: TaskCtx, conv: Doc<"conversations">, now: number, waitingSince: number): Promise<boolean> {
  const rows = async (status: "pending" | "injected") => ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", status)).take(50);
  const all = [...await rows("injected"), ...await rows("pending")];
  const firstWayIn = (row: any) => row.delivery_disposition_reason === undefined && !(row.retry_count > 0) && now - row.created_at < CLAIM_HOLD_MS;
  const claimCounts = (row: any) => firstWayIn(row) || now - waitingSince < MESSAGE_WAIT_MAX_MS;
  const handedOver = (row: any) => row.status === "injected"
    ? planStuckMessageHeal({ ...row, created_at: claimCounts(row) ? Math.max(row.created_at, row.claimed_at ?? 0) : row.created_at }, now).kind === "skip"
    : claimCounts(row) && now - (row.claimed_at ?? 0) < CLAIM_HOLD_MS;
  if (all.some(handedOver)) return true;
  await withdrawContinues(ctx, all);
  return false;
}

/** The parked run's conversation, or null while it has not synced. */
export async function parkedConversation(ctx: TaskCtx, task: Pick<Doc<"agent_tasks">, "user_id" | "parked_run_session_uuid">): Promise<Doc<"conversations"> | null> {
  const uuid = task.parked_run_session_uuid;
  return uuid ? ctx.db.query("conversations").withIndex("by_session_id", (q: any) => q.eq("session_id", uuid)).filter((q: any) => q.eq(q.field("user_id"), task.user_id)).first() : null;
}

/** How many rows after the block continuedByOther reads. Past that it says no, which the look turns into "take", never into an end. */
const LOOK_ROWS = 200;

/** Whether somebody else continued the parked run, and when the newest such message reached the server (its `_creationTime`:
 *  the server's own clock, so the cap and the restart window count server against server however the machine's clock stands;
 *  a message that syncs late costs a wait only). Undefined: nobody did. Every prompt counts (recovery's continue, one from the
 *  app or the terminal, another agent's message, a goal's round, a chat wake: each set the run going, and taking it then does the
 *  work twice) except a tool result, a local command line, and this task's own frame in either form (isTriggerFrameOf), which
 *  belongs to the run the trigger resumed. What the harness writes by itself (an interrupt notice, a compaction summary, a task
 *  notification, command output, a reminder) is not flagged a prompt. The block and the messages are the machine's, so `last_user_message_at` against the
 *  block is the cheap first check, then the prompts after the block are read by the nav_prompt index (the flag every row a
 *  person or codecast might have sent carries, none of the tool results and rows the agent writes by itself), newest first.
 *  A run with more than LOOK_ROWS newer prompts of its own frames and none of them another's is said not to have been
 *  continued by another: a second frame into it, not a lost run. */
export async function continuedByOther(ctx: TaskCtx, task: Pick<Doc<"agent_tasks">, "_id" | "parked_run_at">, conv: Pick<Doc<"conversations">, "_id" | "last_user_message_at">): Promise<number | undefined> {
  const block = task.parked_run_at;
  if (block === undefined || (conv.last_user_message_at ?? 0) <= block) return undefined;
  const rows: Doc<"messages">[] = await ctx.db.query("messages").withIndex("by_conversation_nav_prompt", (q: any) => q.eq("conversation_id", conv._id).eq("nav_prompt", true).gt("timestamp", block)).order("desc").take(LOOK_ROWS);
  // Every prompt counts (another agent's message, a goal's round, a chat wake set a run going just as a person's does) except a
  // tool result, a local command line and this task's own frame in either form (isTriggerFrameOf): that is the run the trigger
  // resumed. What the harness writes by itself is not flagged a prompt.
  const sent = (m: Doc<"messages">) => !isToolResultCarrier(m) && !isLocalCommandLine(m.content) && !isTriggerFrameOf(m.content, String(task._id));
  const arrived = rows.filter(sent).map((m) => m._creationTime);
  return arrived.length ? Math.max(...arrived) : undefined;
}

/** What the run's agent is doing now, while its machine still beats for it: "works" on an active status, "asks" on a permission
 *  prompt only a person can answer. Neither ends with the cap, and a run that is neither (idle, stopped, a machine gone quiet) may.
 *  An active status whose conversation has been quiet for STATUS_QUIET_MAX_MS is a status that froze: a daemon that beats writes a
 *  working agent's status again every flush, and a frozen one just the same, so only the conversation's own activity tells the two
 *  apart. */
async function agentNow(ctx: TaskCtx, conv: Doc<"conversations">, now: number): Promise<"works" | "asks" | undefined> {
  const m = await ctx.db.query("managed_sessions").withIndex("by_session_id", (q: any) => q.eq("session_id", conv.session_id)).first();
  if (!m || now - (m.last_heartbeat ?? 0) > HEARTBEAT_ALIVE_MS) return undefined;
  if (m.agent_status === "permission_blocked") return "asks";
  return ACTIVE_AGENT_STATUSES.has(m.agent_status ?? "") && now - conv.updated_at < STATUS_QUIET_MAX_MS ? "works" : undefined;
}

/** What a trigger parked at a usage limit does when it is due, read off the run's own conversation. Nothing of recovery's is
 *  written on the trigger: whoever continues the run does it without telling the trigger, and the trigger sees it here.
 *  `parked_run_at` is the block's time and nothing moves it for the whole park. A banner that is merely gone proves nothing (a
 *  person can dismiss it), and a row parked before parked_run_at existed has no evidence, so both are "take", as before, unless
 *  the agent works or asks: that is read first, and waited for whatever the messages say.
 *   - "take": the conversation still stands at a limit (the one it parked for, or a newer one), so nobody took the run, or
 *     the take came to nothing, and no command of recovery's and no message just handed to the agent is on its way. Also a
 *     run whose only message after the block is the trigger's own frame (a firing given back after its resume started) once
 *     its agent stopped or went idle, a run that stopped at another block, and one whose rows past LOOK_ROWS hold no other's.
 *     The caller starts or resumes the run, and a continue still waiting to land is cancelled here. Its claim keeps the parked
 *     id and the limit flag until the run is alive (renewLease), so a launch that fails reads as "take" again.
 *   - "wait": the agent works (any client, whoever continued it and however long ago: the cap never ends a working run), or a
 *     command or a pasted message is on its way, or somebody else continued it and it has neither stopped nor passed the cap.
 *     The trigger stays parked and armed and looks again in LOOK_AGAIN_MS, which catches a second limit of that run.
 *   - "ended": somebody else continued the run and its agent then stopped, or sat idle, or its machine stopped beating, past
 *     the trigger's runtime cap, with no block standing. No report came, so the caller ends the firing as any run that exits
 *     without one (its creator hears it, or the person). The cap counts from the time the newest message of another's reached the server. */
export async function parkedRunLook(ctx: TaskCtx, task: Doc<"agent_tasks">, now: number, capMs: number): Promise<"take" | "wait" | "ended"> {
  const conv = await parkedConversation(ctx, task);
  if (!conv) return "take"; // a run whose conversation has not synced yet is the trigger's own
  // The same words at each look: only the next look's time moves, so a row that waits says one thing for as long as it waits.
  const again = async (summary: string, more: { parked_message_wait_at?: number } = {}) => {
    await patchTask(ctx, task, { ...offCadence(task, now + LOOK_AGAIN_MS), ...more, ...(task.last_run_summary === summary && task.last_run_failed === false ? {} : { last_run_summary: summary, last_run_failed: false }) });
    return "wait" as const;
  };
  // The wait goes on from the last look only when that look waited for a message too: any other outcome rewrote the summary.
  const since = task.last_run_summary === TYPED ? task.parked_message_wait_at ?? now : now;
  const take = async () => (await messageOnItsWay(ctx, conv, now, since)) ? again(TYPED, { parked_message_wait_at: since }) : "take" as const;
  if (runIsLimitParked(conv)) return (await recoveryCommandOnItsWay(ctx, conv, now)) ? again("Parked at a usage limit; account recovery is moving it") : take();
  // A run whose agent works is not ended or taken, whatever its messages' times say: a continue from a machine whose clock is
  // behind the block's, or an older row that synced last, must not start a second driver beside it.
  const agent = await agentNow(ctx, conv, now);
  if (agent) return again(agent === "asks" ? ASKS : WORKS);
  if (task.parked_run_at === undefined || (conv.last_user_message_at ?? 0) <= task.parked_run_at) return take();
  const arrived = await continuedByOther(ctx, task, conv);
  if (arrived === undefined) return take();
  // Server time against server time from here on. The agent's status may still read "stopped" from before, or not yet say it
  // started, for a moment after a continue: nothing ends inside one look of it, whatever the stop stamp says.
  const over = now - arrived >= LOOK_AGAIN_MS && (now - arrived >= capMs || await runAgentStopped(ctx, conv, arrived));
  if (!over) return again(WORKS);
  return isBlockedConversation(conv) ? take() : "ended"; // stopped at another block (sign-in, ...): not a finished run
}

const TYPED = "Parked at a usage limit; a message was just typed into it";
const WORKS = "The run stopped at a usage limit works again in its own session";
const ASKS = "The run stopped at a usage limit waits for a permission in its own session";

// A firing whose retries ran out. A one-shot or an event trigger had its
// firing and ends failed. A recurring trigger loses only this slot: the run
// counts as failed and it takes its next slot with fresh retries, until
// FAILED_SLOTS_TO_STOP slots in a row have failed, when it ends failed.
// Ending it at the first bad slot stopped a role's daily check for good, and
// nothing re-armed it (ct-95585); never ending it would page the owner every
// slot of a trigger that cannot work. The owner hears the first failed slot
// of a streak and the stop, nothing between.
export const FAILED_SLOTS_TO_STOP = 3;
/** What the owner is told of a failed firing: the trigger stopped, stays armed at its next slot, or was paused when its run failed. */
export type SpentNotice = "stopped" | "first_slot" | "paused" | null;
export function retriesSpentFields(task: Pick<Doc<"agent_tasks">, "schedule_type" | "interval_ms" | "run_at" | "cadence_slot_at" | "run_count"> & Partial<Pick<Doc<"agent_tasks">, "cadence" | "failed_slots">>, now: number): { fields: Record<string, any>; notice: Exclude<SpentNotice, "paused"> } {
  if (task.schedule_type !== "recurring") return { fields: { status: "failed", precheck_message: undefined }, notice: "stopped" };
  const failed_slots = (task.failed_slots ?? 0) + 1;
  if (failed_slots >= FAILED_SLOTS_TO_STOP) return { fields: { status: "failed", failed_slots, last_run_at: now, precheck_message: undefined }, notice: "stopped" };
  return {
    fields: { ...nextArmingAfterRun(task, now), retry_count: 0, run_count: task.run_count + 1, last_run_at: now, failed_slots, precheck_message: undefined },
    notice: failed_slots === 1 ? "first_slot" : null,
  };
}

/** The first words of the notice a spent firing sends its owner. */
export function retriesSpentLead(task: Pick<Doc<"agent_tasks">, "schedule_type">, notice: Exclude<SpentNotice, null>): string {
  if (notice === "paused") return "This run failed while the trigger was paused; it stays paused and did not run again.";
  if (notice === "first_slot") return "This run failed after its retries; the trigger stays armed and runs again at its next slot.";
  return task.schedule_type === "recurring" ? `Stopped after ${FAILED_SLOTS_TO_STOP} failed runs in a row.` : "Stopped after retries.";
}
