// Close is dormancy, not retirement: it may stop an agent only when nothing is
// in flight. The web decides at the click (lib/sessionClose); this is the
// server's own read of the row, so a close the client guessed wrong never cuts
// a turn off or drops a wake. Both sides only gather facts and ask the shared
// closeInFlightReason. Pure reads, no writes; stopReaders alone schedules.
import { closeInFlightReason, deriveLiveAt, HEARTBEAT_ALIVE_MS, isLoopFresh, openTasksHoldingClose, openTasksVouchForWaiting, ownerHandedOf, ownerToldThisEpisode, rowHeartbeatAliveAt, underOwnersModel, type InFlightFacts, type StopLoss } from "@codecast/shared/contracts";
import { pinPredatesUserMessage } from "@codecast/shared/contracts/inboxPlacement";
import { inboxOwnersOf } from "./inboxOwners";
import { cascadeTakesDownRow, goesDownWithLead, NESTED_GROUP_SCAN, parkDeclaredByRow, type HoldFacts } from "@codecast/shared/contracts/closeCascade";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { isBlockedConversation, isCurrentBlock, nestParentIdOf } from "../ccAccountsShared";
import { closeInFlightOf, nestedInFlightFrom, type CloseFacts, type NestedInFlight } from "@codecast/shared/contracts/closeKind";

// The nested group a hide of `lead` takes down with it (cleanup.ts
// cascadeHideToNestedChildren reads exactly this): Task subagents and
// agent-team teammates, newest first, the same bound on each index. The aside
// check reads the same list, so the two can never see different children.
export async function nestedGroupOf(ctx: { db: any }, lead: any): Promise<any[]> {
  const leadId = String(lead._id);
  const [taskSubs, spawned] = await Promise.all([
    ctx.db.query("conversations").withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", lead._id)).order("desc").take(NESTED_GROUP_SCAN),
    ctx.db.query("conversations").withIndex("by_spawned_by", (q: any) => q.eq("spawned_by_conversation_id", lead._id)).order("desc").take(NESTED_GROUP_SCAN),
  ]);
  const seen = new Set<string>();
  const out: any[] = [];
  for (const child of [...taskSubs, ...spawned]) {
    const id = String(child._id);
    if (id === leadId || seen.has(id)) continue;
    seen.add(id);
    if (nestParentIdOf(child) === leadId) out.push(child);
  }
  return out;
}

/** The readers of a card that have given no verdict on its version. */
const owing = (c: Doc<"session_decisions">) => (c.readers ?? []).filter((r) => !(c.checks ?? []).some((k) => k.angle === r.angle));

/** The readers still owing a verdict on a session's checking cards: a station's end stops its session, never these. */
export async function readersAtWork(ctx: { db: any }, askerId: unknown): Promise<Set<string>> {
  const cards: Doc<"session_decisions">[] = await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", askerId).eq("status", "checking")).collect();
  return new Set(cards.flatMap((c) => owing(c).map((r) => String(r.conversation_id))));
}

/** Every reader a session's cards name, whatever became of the card: seated on it, or with a verdict on it. None is a
 *  worker of the session's, so one that is not still reading (readersAtWork) ends with its station. */
export async function readersNamed(ctx: { db: any }, askerId: unknown): Promise<Set<string>> {
  const cards: Doc<"session_decisions">[] = await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", askerId)).collect();
  return new Set(cards.flatMap((c) => [...(c.readers ?? []), ...(c.checks ?? [])].map((r) => String(r.conversation_id))));
}

async function stopReaders(ctx: { scheduler?: any }, seats: Array<{ conversation_id: Doc<"conversations">["_id"] }>, unlessSeatedOn?: Doc<"session_decisions">["_id"]): Promise<void> {
  for (const id of new Set(seats.map((s) => s.conversation_id))) await ctx.scheduler?.runAfter(0, internal.cardRescue.stopReader, { conversation_id: id, ...(unlessSeatedOn ? { unless_seated_on: unlessSeatedOn } : {}) });
}

/** A card resolved while it was still being read, its asker already stopped: the readers that stop spared have nothing
 *  left to read and nobody left to stop them. While its asker lives they wait for its end: a station's takes every reader its
 *  cards name (readersNamed), and a kill takes all its nested sessions. */
export async function stopSparedReaders(ctx: { db: any; scheduler?: any }, row: Doc<"session_decisions">): Promise<void> {
  if (!owing(row).length || !(await ctx.db.get(row.conversation_id))?.inbox_killed_at) return;
  await stopReaders(ctx, owing(row));
}

/** A station's card whose seats were given to others, as it stood before: the readers it had are done, whether they
 *  answered or not, unless one is seated on the card again by the time the stop runs. The card no longer names them, so
 *  the station's end could not tell them from the sessions it leaves running (outlivesStation). */
export async function stopReplacedReaders(ctx: { scheduler?: any }, before: Pick<Doc<"session_decisions">, "_id" | "readers" | "checks">): Promise<void> {
  await stopReaders(ctx, [...(before.readers ?? []), ...(before.checks ?? [])], before._id);
}

/** The nested sessions a station's end leaves running when its run stops the
 *  station's own session (killConversation's `spare`): each that has a process
 *  of its own, by the rule a close uses (goesDownWithLead), and the readers
 *  still at work on its card. Any other reader its cards name ends with it. */
export async function outlivesStation(ctx: { db: any }, hand: any): Promise<Set<string>> {
  const [group, atWork, named] = await Promise.all([nestedGroupOf(ctx, hand), readersAtWork(ctx, hand._id), readersNamed(ctx, hand._id)]);
  const own = group.filter((c) => !goesDownWithLead(c)).map((c) => String(c._id));
  return new Set([...atWork, ...own.filter((id) => !named.has(id))]);
}

/** Whether a hide of a lead takes this member of its nested group down (the
 *  cascade's own per-child rule, cleanup.ts cascadeHideToNestedChildren). A
 *  close runs both with forceKill (dispatch: every close, whichever rail it
 *  arrives on, is a forced close), so the aside check scans exactly the
 *  members the close's cascade stops: a close is set aside for precisely the
 *  children it would otherwise stop. */
export function cascadeTakesDown(
  child: any,
  field: "inbox_dismissed_at" | "inbox_stashed_at",
  opts?: { forceKill?: boolean; close?: boolean },
): boolean {
  return cascadeTakesDownRow(child, field, { ...opts, queued: !!child.has_pending_messages });
}

/** Whether a close must set this conversation aside (stash) instead of
 *  stopping it: itself in flight, or a member of its nested group the close
 *  would take down. The gesture's own question, asked inside its mutation, so
 *  it stops at the first answer: a lead in flight reads none of its group, a
 *  member is judged by what its row says before anything is read for it, and
 *  one that has finished costs no reads (a lead with hundreds of finished
 *  subagents once timed this out). */
export async function closeSetsAsideOnServer(ctx: { db: any }, conv: any, now: number): Promise<boolean> {
  if (closeInFlightReason(await inFlightFactsOnServer(ctx, conv, now))) return true;
  return (await scanGroup(ctx, await nestedGroupOf(ctx, conv), now, true)) !== null;
}

/** Why a close would set this conversation aside: itself in flight, or
 *  through a member of its nested group ("nested_awaiting" when that member
 *  waits on the person, which outranks every reason but its own question;
 *  "nested" otherwise). Null when stopping it and its group loses nothing.
 *  Close advice's question, not the gesture's: it reads past a busy member to
 *  find a waiting one, so it costs what a group with none in flight costs.
 *  `group`: the nested group it read, for a caller that shows it. */
export async function closeInFlightOnServer(ctx: { db: any }, conv: any, now: number): Promise<{ inFlight: CloseFacts["inFlight"]; group: any[] }> {
  const [facts, group] = await Promise.all([inFlightFactsOnServer(ctx, conv, now), nestedGroupOf(ctx, conv)]);
  const own = closeInFlightReason(facts);
  const nested = own === "awaiting" ? null : await scanGroup(ctx, group, now, false);
  return { inFlight: closeInFlightOf(own, nested), group };
}

// The members a close takes down (cascadeTakesDown, as a forced close), in
// flight. `firstOnly`: the first answer will do (the gesture); otherwise a
// member waiting on the person is looked for past a busy one.
async function scanGroup(ctx: { db: any }, group: any[], now: number, firstOnly: boolean): Promise<NestedInFlight> {
  let nested: NestedInFlight = null;
  for (const child of group) {
    if (!cascadeTakesDown(child, "inbox_dismissed_at", { forceKill: true, close: true })) continue;
    const row = rowInFlightFacts(child, now);
    const flagged = row.queued || row.loopFresh || row.limitParked || row.fleetQueued;
    if (flagged && firstOnly) return "nested";
    // Finished: no process to ask anything, so its row's flags are the whole answer.
    if (child.status === "completed") {
      if (flagged) nested = "nested";
      continue;
    }
    nested = nestedInFlightFrom(closeInFlightReason(await inFlightFactsOnServer(ctx, child, now))) ?? nested;
    if (nested === "nested_awaiting" || (nested && firstOnly)) break;
  }
  return nested;
}

// The facts a row carries itself: no reads.
function rowInFlightFacts(conv: any, now: number): Pick<InFlightFacts, "queued" | "loopFresh" | "limitParked" | "fleetQueued"> {
  return {
    queued: !!conv.has_pending_messages,
    loopFresh: !!conv.loop_state && isLoopFresh(conv.loop_state, now),
    // The pre-close row: a close is the dismissal isBlockedConversation would exclude.
    limitParked: isBlockedConversation({ ...conv, inbox_dismissed_at: undefined }) && isCurrentBlock(conv, now),
    fleetQueued: conv.subagent_slot === "queued",
  };
}

/** A message still waiting to reach this session: a wake a close never holds
 *  back (getConversationLifecycle's `closed` reads it too). */
export async function hasDeliverableMessage(ctx: { db: any }, convId: any): Promise<boolean> {
  for (const status of ["pending", "injected", "failed"] as const) {
    const row = await ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", convId).eq("status", status)).first();
    if (row) return true;
  }
  return false;
}

/** What a child its lead's close leaves up still holds (shared HoldFacts),
 *  from the database: its in-flight facts, its armed trigger and a park it
 *  declared. The web reads the same off the row (holdFactsOfRow).
 *  A finished child (completed) whose row says nothing waits for it costs no
 *  reads: the daemon marked its process gone, as closeSetsAsideOnServer assumes. */
export async function holdFactsOnServer(ctx: { db: any }, conv: any, now: number): Promise<HoldFacts> {
  const row = rowInFlightFacts(conv, now);
  const triggerArmed = (conv.armed_trigger_kind ?? "none") !== "none";
  const parkDeclared = parkDeclaredByRow(conv);
  if (finishedByRow(conv, now)) {
    return { ...row, inProcessRun: false, turnLive: false, awaitingInput: false, openBackgroundWork: false, triggerArmed, parkDeclared };
  }
  return { ...(await inFlightFactsOnServer(ctx, conv, now)), triggerArmed, parkDeclared };
}

/** A finished child whose row says nothing waits for it: it holds nothing,
 *  and telling so costs no reads (holdFactsOnServer). */
export function finishedByRow(conv: any, now: number): boolean {
  const row = rowInFlightFacts(conv, now);
  return conv.status === "completed" && (conv.armed_trigger_kind ?? "none") === "none" && !parkDeclaredByRow(conv) && !row.queued && !row.loopFresh && !row.limitParked && !row.fleetQueued;
}

const managedOf = (ctx: { db: any }, conv: any) =>
  ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).first();

/** The shared in-flight facts of one conversation, from the database.
 *  `preloaded`: its managed session, when the caller has read it already. */
export async function inFlightFactsOnServer(ctx: { db: any }, conv: any, now: number, preloaded?: any): Promise<InFlightFacts> {
  const { queued: flagged, loopFresh, limitParked, fleetQueued } = rowInFlightFacts(conv, now);
  const queued = flagged || await hasDeliverableMessage(ctx, conv._id);
  let inProcessRun = false;
  if (conv.workflow_run_id) {
    const run = await ctx.db.get(conv.workflow_run_id);
    inProcessRun = run?.run_kind === "workflow" && (run.status === "running" || run.status === "pending");
  }
  let turnLive = false;
  let awaitingInput = false;
  let openBackgroundWork = false;
  const managed = preloaded !== undefined ? preloaded : conv.message_count ? await managedOf(ctx, conv) : null;
  // No process behind it: nothing to cut off mid-turn.
  if (managed) {
    const holdOwner = conv.agent_type === "grok" && !managed.agent_status;
    const told = holdOwner && ownerToldThisEpisode(conv);
    const owners = told && !underOwnersModel(conv) ? await inboxOwnersOf(ctx, conv) : null;
    const live = deriveLiveAt({
      status: conv.status,
      agent_type: conv.agent_type,
      updated_at: conv.updated_at ?? 0,
      message_count: conv.message_count,
      has_pending_messages: !!conv.has_pending_messages,
      agent_status: managed.agent_status ?? null,
      agent_status_updated_at: managed.agent_status_updated_at ?? null,
      last_heartbeat: managed.last_heartbeat ?? null,
      daemon_alive_until: managed.last_heartbeat != null ? managed.last_heartbeat + HEARTBEAT_ALIVE_MS : null,
      last_role_is_user: conv.last_message_role === "user",
      activity: conv.activity ?? null,
      open_tasks: managed.open_tasks ?? null,
      open_tasks_at: managed.open_tasks_at ?? null,
      thread_state_status: conv.thread_state_status ?? null, thread_state_at: conv.thread_state_at ?? null, last_turn_at: conv.last_turn_at ?? null,
      pin_predates_user_message: pinPredatesUserMessage(conv), settle_verdict: conv.settle_verdict ?? null, settle_verdict_at: conv.settle_verdict_at ?? null,
      owner_handed: holdOwner ? ownerHandedOf({ ...conv, ...(owners ?? {}), owner_told: told }) : false,
    }, now);
    turnLive = !live.is_idle;
    openBackgroundWork = openTasksVouchForWaiting(managed.open_tasks_at, openTasksHoldingClose(managed.open_tasks, conv).length, rowHeartbeatAliveAt(managed, now));
    awaitingInput = live.awaiting_input || managed.agent_status === "permission_blocked";
    // An open poll outranks a turn that reads live, as on the inbox row: its tool call is open, and its status can lag.
    if (!awaitingInput) {
      const newest = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id))
        .order("desc")
        .first();
      awaitingInput = !!newest && newest.role === "assistant" && !!newest.tool_calls?.some((tc: any) => tc.name === "AskUserQuestion");
      if (awaitingInput) turnLive = false;
    }
  }
  return { queued, loopFresh, inProcessRun, turnLive, awaitingInput, limitParked, openBackgroundWork, fleetQueued };
}

/** What stopping this conversation would cut off or drop, itself first and
 *  then each child its kill takes down (cascadeHideToNestedChildren's rule),
 *  for the review a Done shows before it stops anything. */
export async function stopLossesOnServer(ctx: { db: any }, conv: any, now: number): Promise<StopLoss[]> {
  const group = (await nestedGroupOf(ctx, conv)).filter((c) => !c.standing_role_id && !c.inbox_killed_at && cascadeTakesDown(c, "inbox_dismissed_at", { forceKill: true }));
  return Promise.all([conv, ...group].map(async (c): Promise<StopLoss> => {
    const loss = { _id: String(c._id), title: c.title ?? null };
    if (finishedByRow(c, now)) return { ...loss, reason: null, queued: false };
    // The queue is told apart: it never hides the work beside it, nor reads as a live turn of its own (deriveLiveAt).
    const { queued, ...facts } = await inFlightFactsOnServer(ctx, { ...c, has_pending_messages: false }, now);
    return { ...loss, reason: closeInFlightReason({ ...facts, queued: false }), queued: queued || !!c.has_pending_messages };
  }));
}

// Pure decision for the conversation hide-transition hook (exported for tests).
//
//  "reap" — a never-prompted EMPTY pre-warm got hidden (dismissed OR stashed).
//           Quick-create eagerly boots a real agent per summon; a 0-message
//           pre-warm has nothing to preserve — leaving it running leaks a
//           zombie tmux that keeps the conversation is_connected and
//           re-surfaces it as a phantom "New session" card. The agent is
//           killed now; the hidden row goes with gcEmptyConversations.
//  "kill" — dismiss = kill. Stash is the keep-alive set-aside; dismiss retires
//           the session: tear the agent down and mark it completed (mirrors the
//           explicit killSession mutation). Gated on the TRANSITION (`doc` is
//           the pre-patch row) so a re-asserted dismiss can't re-kill, and an
//           undo (dismissed → null) never reaches here. Stays resumable.
//  "none" — a stash of a session with real work (the whole point of stash), or
//           a re-asserted dismiss.
//
// This is the decision for a PATCH; an explicit kill gesture is a desired state
// and overrides a "none" here — see applyHideTransition's forceKill.
export function classifyHideTransition(
  patch: { inbox_dismissed_at?: any; inbox_stashed_at?: any },
  doc: { inbox_dismissed_at?: number | null },
  hasNoWork: boolean,
): "reap" | "kill" | "none" {
  if (!patch.inbox_dismissed_at && !patch.inbox_stashed_at) return "none";
  if (hasNoWork) return "reap";
  if (patch.inbox_dismissed_at && !doc.inbox_dismissed_at) return "kill";
  return "none";
}
