// When a person's priorities pass runs: once a day (sd-5382), from the daily
// pass (priorityPassSweep.ts) for each (person, workspace) with new work.
// Replaying November, a pass that read a day of work at once matched the
// reference lists better and cost half as much as one after every burst of
// activity. Between passes the classifier (lib/priorityClassifier.ts) files
// new sessions under the priorities that exist; a brand-new priority waits
// for the next day's pass. A correction the person writes asks for a pass of
// its own (passActivity), PASS_DEBOUNCE_MS after their last one and no later
// than PASS_MAX_WAIT_MS after their first; priorityPassSchedule.ts holds the
// one job per pair those asks coalesce into. A call's summary landing asks
// for a pass for each person in it (passAfterCall, sd-6008), so what they
// took on there shows on their list minutes after the call.
//
// Automatic passes of one pair start only when a token bucket of dollars,
// refilled at 80% of the daily ceiling a day, holds one more
// (priorityPassSchedule.ts passAllowedAt; priorityPassRun
// PRIORITY_PASS_DAILY_USD, $5 a pair). An agent account (users.is_bot) gets
// no pass at all (decision qd7eghs: nobody reads it).
//
// Leaf: the correction write calls passActivity, which reads the pair's row
// (with no row, whether the feature is on) and schedules the write only when
// the pair's pending pass would move.

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { isRunLog } from "@codecast/shared/contracts";
import { isStandingSession } from "./orgOwnership";
import { parseWorkspaceKey } from "./accessKeys";
import { teamHasFeature, workspaceHasFeature } from "./teamFeatureGuard";
import { isTeamMember } from "../privacy";
import { classifyUserSend } from "./userSend";

const MINUTE = 60_000;
export const PASS_DEBOUNCE_MS = 10 * MINUTE;
export const PASS_MAX_WAIT_MS = 30 * MINUTE;
/** A pending pass moved by less than this stays as it is: a burst of pins writes the row about once a minute. */
export const PASS_DUE_SLACK_MS = MINUTE;
/** A pending pass this far past its time lost its job (a fire that failed): the next ask schedules a new one. */
export const PASS_DUE_STALE_MS = 5 * MINUTE;

type Pair = { user_id: Id<"users">; workspace: string };
export type PassSchedule = Doc<"priority_pass_schedules">;

export const scheduleRow = (ctx: { db: any }, userId: Id<"users">, workspace: string): Promise<PassSchedule | null> =>
  ctx.db
    .query("priority_pass_schedules")
    .withIndex("by_user_workspace", (q: any) => q.eq("user_id", userId).eq("workspace", workspace))
    .first();

/** The pair has a pass waiting on its job. */
export const pending = (row: PassSchedule | null, now: number): row is PassSchedule & { token: number } =>
  row?.token !== undefined && row.due_at > now - PASS_DUE_STALE_MS;

/**
 * When the pair's pass should run, given an ask at `now` that wants it
 * `delayMs` from now, and since when its burst has been waiting; null when the
 * pending pass already runs then or later (give or take PASS_DUE_SLACK_MS): an
 * ask never pulls a pending pass earlier, so one the gap holds stays held.
 */
export function nextPassDue(row: PassSchedule | null, now: number, delayMs: number): { due_at: number; since: number } | null {
  const live = pending(row, now);
  const since = live ? (row.since ?? now) : now;
  const due_at = Math.min(now + delayMs, since + PASS_MAX_WAIT_MS);
  if (live && due_at < row.due_at + PASS_DUE_SLACK_MS) return null;
  return { due_at, since };
}

// Pairs already asked for in this transaction (a cascade closing fifty tasks asks once per pair).
const askedIn = new WeakMap<object, Set<string>>();

/**
 * A correction in the pair: their pass runs after the person's corrections settle (priorityPassSchedule.request
 * writes the job). A context with no scheduler (a write helper's bare `{ db }`) asks for nothing.
 */
export async function passActivity(ctx: { db: any; scheduler?: any }, userId: Id<"users">, workspace: string): Promise<void> {
  if (!ctx.scheduler) return;
  const asked = askedIn.get(ctx.db) ?? new Set<string>();
  const key = `${userId}|${workspace}`;
  if (asked.has(key)) return;
  askedIn.set(ctx.db, asked.add(key));
  // The flag first: one read, and off for nearly everyone.
  if (!(await prioritiesOn(ctx, workspace)) || (await isBot(ctx, userId))) return;
  const row = await scheduleRow(ctx, userId, workspace);
  if (!nextPassDue(row, Date.now(), PASS_DEBOUNCE_MS)) return;
  // A pair with a row had the feature on when it was written; one without is checked here, so the feature off costs reads and no job.
  if (!row && !(await passOn(ctx, userId, workspace))) return;
  await ctx.scheduler.runAfter(0, (internal as any).priorityPassSchedule.request, { user_id: userId, workspace } satisfies Pair);
}

/** How long after a call's summary lands its people's passes run: just past the pass's LATE_MARGIN_MS (priorityPassInputs), which reads only rows that old, so the pass reads the call. */
export const PASS_AFTER_CALL_MS = 6 * MINUTE;

/**
 * A call's summary landed: the pair's pass runs PASS_AFTER_CALL_MS from now, folded into one already
 * pending (never pulling it earlier), and paced by the pair's spend like any other (priorityPassSchedule fire).
 */
export async function passAfterCall(ctx: { db: any; scheduler?: any }, userId: Id<"users">, workspace: string): Promise<void> {
  if (!ctx.scheduler || !(await prioritiesOn(ctx, workspace)) || (await isBot(ctx, userId))) return;
  await ctx.scheduler.runAfter(0, (internal as any).priorityPassSchedule.request, { user_id: userId, workspace, delay_ms: PASS_AFTER_CALL_MS });
}

/** The most people on one call whose passes a landed summary asks for. */
const CALL_PASS_PEOPLE = 16;

/**
 * A call's summary landed (transcripts setSummary): each person it counts as in the call (spoke, was filmed, or ran
 * the scribe, as priorityPassInputs callsIn reads it) gets their pass in the call's team (passAfterCall).
 */
export async function passesAfterCall(ctx: { db: any; scheduler?: any }, t: Pick<Doc<"transcripts">, "participants" | "recorded_people" | "started_by" | "team_id">): Promise<void> {
  const people = new Set<string>([...(t.participants ?? []).map((p) => String(p.id)), ...(t.recorded_people ?? []).map(String), String(t.started_by)]);
  for (const id of [...people].slice(0, CALL_PASS_PEOPLE)) {
    const user = ctx.db.normalizeId("users", id);
    if (user) await passAfterCall(ctx, user, `team:${t.team_id}`);
  }
}

/**
 * A worker: a Task-tool subagent, or a session another session started to do
 * part of its work (`cast spawn`, a role's hand included), unless a person took
 * it over from that session (parent_released_at), subagent or not. A plan
 * handoff or a fork (parent_message_uuid) is the person's own session from
 * there. A worker's work is its parent's: it never reaches the pass nor stands
 * on a priority's list.
 */
export const isWorker = (c: Pick<Doc<"conversations">, WorkerFields>): boolean =>
  !c.parent_released_at && (!!c.is_subagent || (!!c.parent_conversation_id && !c.parent_message_uuid));
type WorkerFields = "is_subagent" | "parent_conversation_id" | "parent_message_uuid" | "parent_released_at";

/**
 * Whether a person drives the session: not a role's standing session, a
 * trigger's run, a workflow's run log or one of its station agents, nor a
 * worker (the sessions a known link or a done pin never counts,
 * lib/priorityLinks). A
 * person's own session that ran a workflow carries its run id too, and still
 * counts.
 */
export const personDriven = (conv: Pick<Doc<"conversations">, MachineFields | WorkerFields>): boolean => !machineSession(conv) && !isWorker(conv);

type MachineFields = "standing_role_id" | "anchor_id" | "agent_task_id" | "workflow_run_id" | "is_workflow_primary" | "is_workflow_sub";

type TypedConv = Pick<Doc<"conversations">, "_id" | "_creationTime" | "user_id" | "is_subagent" | "parent_message_uuid" | "forked_from">;

/** Messages after a fork point that personTyped reads for a typed one. */
const FORK_SCAN = 30;

/**
 * When the session's owner first typed in it (by `asOf`, for a replay), or null if they never did: priorities read
 * only the places the person types (Jason, 2026-12-11), so the classifier, a pass and a parent's placement never
 * reach a worker or station agent nobody typed into. A send is the owner's own (user_sends), never a teammate's, and a
 * picked card option is not typing (lib/userSend), so answering a worker's question does not count.
 *
 * A fork logs no send for what its owner types at the terminal (lib/userSend isProgramLaunched: its transcript
 * repeats the parent's history, which must not count twice), so a fork also counts a user message after its fork
 * point that classifyUserSend would call the owner's typing.
 */
export async function firstTyped(ctx: { db: any }, conv: TypedConv, asOf?: number): Promise<number | null> {
  const until = (q: any) => (asOf === undefined ? q : q.lte("timestamp", asOf));
  const sent: Doc<"user_sends"> | null = await ctx.db
    .query("user_sends")
    .withIndex("by_conversation_timestamp", (q: any) => until(q.eq("conversation_id", conv._id)))
    .filter((q: any) => q.and(q.eq(q.field("user_id"), conv.user_id), q.neq(q.field("decision.picked"), true)))
    .first();
  if (conv.is_subagent || !(conv.parent_message_uuid || conv.forked_from)) return sent?.timestamp ?? null;
  const point: Doc<"messages"> | null = conv.parent_message_uuid
    ? await ctx.db.query("messages").withIndex("by_message_uuid", (q: any) => q.eq("message_uuid", conv.parent_message_uuid)).first()
    : null;
  const after: Doc<"messages">[] = await ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q: any) => until(q.eq("conversation_id", conv._id).gt("timestamp", point?.timestamp ?? conv._creationTime)))
    .take(FORK_SCAN);
  const typed = after.find((m) => classifyUserSend(conv as Doc<"conversations">, m)?.user_id === conv.user_id);
  return typed && (!sent || typed.timestamp < sent.timestamp) ? typed.timestamp : sent?.timestamp ?? null;
}

/** Whether the session's owner typed in it (firstTyped). */
export const personTyped = async (ctx: { db: any }, conv: TypedConv, asOf?: number): Promise<boolean> => (await firstTyped(ctx, conv, asOf)) !== null;

/** A machine's session: a role's standing session, a trigger's run, a workflow's run log or one of its station agents. */
export const machineSession = (conv: Pick<Doc<"conversations">, MachineFields>): boolean =>
  isStandingSession(conv) || !!conv.agent_task_id || isRunLog(conv) || !!conv.is_workflow_sub;

/** An agent account (users.is_bot): nobody reads its priorities, so it gets no pass and no classifier call (decision qd7eghs). */
async function isBot(ctx: { db: any }, userId: Id<"users">): Promise<boolean> {
  return !!((await ctx.db.get(userId)) as Doc<"users"> | null)?.is_bot;
}

// Each workspace's priorities flag, read once per transaction: one pin asks it from several hooks.
const flagsIn = new WeakMap<object, Map<string, Promise<boolean>>>();

/** Whether the priorities feature is on in a workspace: a team's own flag (one read), or for a personal one any of its person's teams'. Read once per transaction. */
export function prioritiesOn(ctx: { db: any }, workspace: string): Promise<boolean> {
  let flags = flagsIn.get(ctx.db);
  if (!flags) flagsIn.set(ctx.db, (flags = new Map()));
  if (!flags.has(workspace)) {
    const ws = parseWorkspaceKey(workspace);
    flags.set(workspace, !ws ? Promise.resolve(false) : ws.type === "team" ? teamHasFeature(ctx, ws.teamId, "priorities") : workspaceHasFeature(ctx, { user_id: ws.userId }, "priorities"));
  }
  return flags.get(workspace)!;
}

/**
 * Whether priorities can be on wherever a session counts, read before working
 * out which workspace that is: its team's flag (one read) when it has a team
 * with the feature on, else its owner's personal workspace's.
 */
export async function prioritiesPossibleFor(ctx: { db: any }, conv: Pick<Doc<"conversations">, "team_id" | "user_id">): Promise<boolean> {
  if (conv.team_id && (await prioritiesOn(ctx, `team:${conv.team_id}`))) return true;
  return prioritiesOn(ctx, `user:${conv.user_id}`);
}

/** Whether the priorities feature is on where the pass would write: a team key only for a member, a personal key only for its own person, and never for an agent account. */
export async function passOn(ctx: { db: any }, userId: Id<"users">, workspace: string): Promise<boolean> {
  const ws = parseWorkspaceKey(workspace);
  if (!ws) return false;
  // The flag first: one read, and false for nearly everyone.
  const on = ws.type === "team" ? (await prioritiesOn(ctx, workspace)) && (await isTeamMember(ctx, userId, ws.teamId)) : String(ws.userId) === String(userId) && (await prioritiesOn(ctx, workspace));
  return on && !(await isBot(ctx, userId));
}
