// Which sessions are the home of an armed inject trigger: the structural
// dormancy source that classifyWorkState cannot see from the turns alone.
//
// The rule mirrors the web's partitionTriggerInbox absorption (triggerTasks.ts):
// a trigger that injects into a session (has an originating_conversation_id),
// armed (scheduled / running), whose last run neither failed nor flagged
// attention. A PAUSED trigger is not a wake: nothing fires it until a person
// resumes it, so its home files by its own verdict. Counting it parked a
// finished session in Dormant for weeks behind a paused reminder. Failed / flagged runs are exactly the "parked but
// something warrants input" case, so they surface the home instead of parking
// it. Standing loops (recurring / event) and `once` follow-ups park with
// different strength (armedTriggerKindFor):
//   standing: a recurring / event loop drives the session; the machine owns
//             it outright, so the home parks over EVERY rest verdict.
//   once:     a single armed follow-up. It names the next actor only when the
//             session has nothing left for the human, so it demotes a `done`
//             rest to dormant and never touches needs_input (a reminder must
//             not hide an open ask). classifyWorkState applies that split.
import { HEARTBEAT_ALIVE_MS, isHostedAgentType, isLoopFresh, isMachineDeliveredMessage } from "@codecast/shared/contracts";
import { isArmedInjectTrigger, type InjectTriggerTask as SharedInjectTriggerTask } from "@codecast/shared/contracts/armedTrigger";
import { LIVE_RUN_STATUSES } from "@codecast/shared/contracts/shipRun";
import { nestParentIdOf } from "./ccAccountsShared";
import type { QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";

type InjectTriggerTask = SharedInjectTriggerTask & {
  originating_conversation_id?: Id<"conversations"> | null;
  schedule_type: string;
};

export function isStandingInjectTrigger(task: InjectTriggerTask): boolean {
  if (task.schedule_type !== "recurring" && task.schedule_type !== "event") return false;
  return isArmedInjectTrigger(task);
}

// The last user turn was delivered by machinery — another session's cast send,
// a trigger injection, a task notification, an agent-team teammate — rather
// than typed by the human. The SHARED isMachineDeliveredMessage, applied to
// the row's last_message_preview (its checks key off opening tags, so a
// truncated preview matches). A human who spoke last is triaging the session,
// so an armed-trigger home with a human turn on top classifies like any other
// conversation instead of parking.
export function isMachineDeliveredPreview(preview: string | null | undefined): boolean {
  return isMachineDeliveredMessage(preview);
}

// A hosted conversation's routine delivers each run's answer into it, so it
// never parks there: the answer files like any turn. The same rule as the
// shared projection's (inboxPlacement placeProjectableRow, v20).
function triggerMayPark(conv: { agent_type?: string | null }): boolean {
  return !isHostedAgentType(conv.agent_type);
}

// The machine-delivered-last-turn half of isArmedTriggerHomeOfKind, shared with the
// denormalized path below.
export function lastTurnAllowsPark(conv: { last_message_preview?: string | null }): boolean {
  return !conv.last_message_preview || isMachineDeliveredPreview(conv.last_message_preview);
}

// ── Denormalized armed state (conversations.armed_trigger_kind) ─────────────
//
// The inbox projection must stamp every row with zero extra reads, so the
// answer loadArmedTriggerHomes computes from agent_tasks is written onto the
// conversation row whenever a trigger is armed, paused, resumed, completed,
// cancelled or failed (agentTasks.refreshArmedTriggerKind). A semantic field:
// it rides the sync log and the base list for free.
export const ARMED_TRIGGER_KINDS = ["none", "standing", "once"] as const;
export type ArmedTriggerKind = (typeof ARMED_TRIGGER_KINDS)[number];

// The kind for one conversation given every agent_tasks row that injects into
// it. Standing wins over once: a recurring loop owns the session outright.
export function armedTriggerKindFor(tasks: InjectTriggerTask[]): ArmedTriggerKind {
  let kind: ArmedTriggerKind = "none";
  for (const task of tasks) {
    if (!isArmedInjectTrigger(task)) continue;
    if (isStandingInjectTrigger(task)) return "standing";
    kind = "once";
  }
  return kind;
}

// isArmedTriggerHome over the row's own denormalized field instead of a loaded
// set — same last-turn rule, no reads.
export function isArmedTriggerHomeOfKind(
  conv: { armed_trigger_kind?: string | null; last_message_preview?: string | null; agent_type?: string | null },
  kind: Exclude<ArmedTriggerKind, "none">,
): boolean {
  if ((conv.armed_trigger_kind ?? "none") !== kind) return false;
  return triggerMayPark(conv) && lastTurnAllowsPark(conv);
}

// ── Armed /loop wakeup (conversations.loop_state) ───────────────────────────
// The third structural dormancy source, after armed inject triggers and open
// background tasks: a session sleeping on a harness ScheduleWakeup. The
// denormalized loop_state rides the row (derived at message ingest), so this
// is zero extra reads — same contract as armed_trigger_kind. Standing
// strength: the loop owns the session's cadence. The same last-turn rule
// applies — a human who spoke last is triaging the session, so it classifies
// normally even while the wakeup stays armed. Only a FRESH "armed" parks:
// "waking" is the machine's own turn in flight (the active arms classify it),
// and an overdue wakeup is a dead harness whose promise must not hide the row.
export function isArmedLoopHome(
  conv: {
    loop_state?: { status: string; wakeup_at: number; fired_at?: number | null; event_at: number } | null;
    last_message_preview?: string | null;
  },
  now: number,
): boolean {
  const loop = conv.loop_state;
  if (!loop || loop.status !== "armed") return false;
  if (!isLoopFresh({ status: "armed", wakeup_at: loop.wakeup_at, fired_at: loop.fired_at ?? undefined, event_at: loop.event_at }, now)) return false;
  return lastTurnAllowsPark(conv);
}

// Lifecycle reads exclude finished history at the index, before rows are loaded.
export const LIVE_TRIGGER_STATUSES = ["scheduled", "running", "paused"] as const;

export async function liveTasksOf(ctx: { db: any }, conversationId: Id<"conversations">, link: "originating_conversation_id" | "created_by_conversation_id" = "originating_conversation_id"): Promise<Doc<"agent_tasks">[]> {
  const index = link === "originating_conversation_id" ? "by_origin_status" : "by_creator_status_origin";
  const rows: Doc<"agent_tasks">[] = [];
  for (const status of LIVE_TRIGGER_STATUSES) {
    rows.push(...await ctx.db.query("agent_tasks").withIndex(index, (q: any) => q.eq(link, conversationId).eq("status", status)).collect());
  }
  return rows.sort((a, b) => a._creationTime - b._creationTime);
}

// Statuses of a live agent that is doing something or asking: retiring it would cut that off.
const RETIRE_BUSY_STATUSES = new Set(["working", "thinking", "compacting", "starting", "waiting", "permission_blocked"]);

/**
 * Why a session must not be retired now, or null when nothing would be lost. The run read the session settled and
 * found no other work of its own, but that read is old by the time it asks, and it only sees the inbox row. A kill
 * also cancels every trigger bound to the session, drops its queued messages and tears down its nested children.
 * `askingRun` is the run retiring it at its own end, still running as it asks: any other live run keeps the session.
 */
export async function retireRefusal(ctx: { db: any }, conv: any, expectedMessageCount: number, now: number, askingRun?: Id<"workflow_runs">): Promise<string | null> {
  if (conv.inbox_killed_at) return "it is already stopped";
  // A pin is a person keeping it in their inbox: theirs to end, not the run's.
  if (conv.inbox_pinned_at) return "a person pinned it";
  if ((conv.message_count ?? 0) !== expectedMessageCount) return `it has moved since the run read it (${expectedMessageCount} messages then, ${conv.message_count ?? 0} now)`;
  const liveAgent = async (id: Id<"conversations">) => (await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", id)).collect())
    .filter((m: any) => now - (m.last_heartbeat ?? 0) < HEARTBEAT_ALIVE_MS);
  const held = await queuedOrArmed(ctx, conv._id);
  if (held) return `${held} for it`;
  if (await usedByAnotherRun(ctx, conv._id, askingRun)) return "another run still uses it";
  if ((await liveAgent(conv._id)).some((m: any) => RETIRE_BUSY_STATUSES.has(m.agent_status ?? ""))) return "it is working";
  // The kill cascades to its nested sessions, live or not, and takes their queued messages and triggers with them.
  const [subs, spawned] = await Promise.all([
    ctx.db.query("conversations").withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", conv._id)).take(200),
    ctx.db.query("conversations").withIndex("by_spawned_by", (q: any) => q.eq("spawned_by_conversation_id", conv._id)).take(200),
  ]);
  for (const child of [...subs, ...spawned]) {
    if (child.inbox_killed_at || nestParentIdOf(child) !== conv._id.toString()) continue;
    const name = child.short_id ?? String(child._id).slice(0, 7);
    if ((await liveAgent(child._id)).length) return `its nested session ${name} is live`;
    const childHeld = await queuedOrArmed(ctx, child._id);
    if (childHeld) return `${childHeld} for its nested session ${name}`;
  }
  return null;
}

/** Whether a live run beside `askingRun` was started by this session or carries its change: it sends its findings, gates and end here. */
async function usedByAnotherRun(ctx: { db: any }, id: Id<"conversations">, askingRun?: Id<"workflow_runs">): Promise<boolean> {
  for (const [index, field] of [["by_spawner_status", "spawner_conversation_id"], ["by_subject_status", "subject_conversation_id"]]) {
    for (const status of LIVE_RUN_STATUSES) {
      // Two at most: one of them may be the run that asks.
      const runs = await ctx.db.query("workflow_runs").withIndex(index, (q: any) => q.eq(field, id).eq("status", status)).take(2);
      if (runs.some((r: any) => r._id !== askingRun)) return true;
    }
  }
  return false;
}

/** What a kill of this conversation would drop: a message not delivered yet, or an armed trigger. */
async function queuedOrArmed(ctx: { db: any }, id: Id<"conversations">): Promise<string | null> {
  for (const status of ["pending", "injected", "held"]) {
    const queued = await ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", id).eq("status", status)).first();
    if (queued) return "a message delivery is outstanding";
  }
  return (await liveTasksOf(ctx, id)).length ? "a trigger is armed" : null;
}
