import { isClosedSession, openDialogOf } from "@codecast/shared/contracts";
import { internalMutation } from "./functions";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { WORKER_SETTLE_WORDS, formatScheduledTask, isToolResultCarrier, parseUserMessage, threadStateHeadline } from "@codecast/shared/contracts";
import { hasUnreadWork, workerSettleWhy } from "./lib/sessionSettle";
import { isUserMessageNoise, stripMessageTags } from "./lib/userSend";
import { enqueuePendingMessage } from "./pendingMessages";
import { seatHearingOf, sentToEarlierSeat, stepDownOf } from "./lib/roleSeats";
import { drainFleet } from "./subagentFleet";
import { noteRefusedStart, refusedStartTold, refusedStartUntold } from "./lib/refusedStart";
import { fleetSlotOf } from "./lib/fleetSlots";
import { internal } from "./_generated/api";
import { dialogLine, dialogReachesPeople } from "./lib/dialogPeople";
import { isSpawnedWorker, type WorkerRow } from "./lib/workerSettleTrigger";
import { distinctShortRef } from "./conversationSessionLookup";

// A worker started with `cast spawn --subagent` reports to the session it
// nests under. Its settle wakes that parent with what it settled on, so a
// parent that parks on "waiting for my worker" is parked on a wake the system
// delivers (and the inbox can trust: a producing child keeps a dormant claim
// alive in placeProjectableRow). Trigger runs report through wakeRunOwner, and
// sessions under a role through the role's route up, so both stay out.
//
// The check runs one idle grace after the settle, so a worker's closing
// `cast state` has landed. Every sibling worker that settled and has not yet
// told the parent rides the same message: a fan-out that finishes together
// reads as one turn, not five.
//
// A worker that ended its turn by reporting with `cast send` already woke the
// parent with the result itself, so its settle tells nothing more: on
// 2026-10-14 jx77sf8 took a second, empty turn after nearly every report.
// Only a report close to the settle counts, so a note sent early in a long
// turn does not hide the finish; stalls and declared blocks always tell.
//
// A worker whose start its machine refused never settles and has no messages
// (lib/refusedStart.ts). It rides the same message, with the refusal.

const SIBLING_SCAN_LIMIT = 100;
/** How far back a worker with nothing pinned is searched for a typed line. */
const TYPED_SCAN_LIMIT = 40;
/** How long before a settle a `cast send` to the parent still counts as the report. */
export const REPORT_COVERS_SETTLE_MS = 5 * 60_000;

/** The worker told its parent the result itself at the end of this turn. */
function reportedItself(w: WorkerRow, why: string, settledAt: number): boolean {
  return (why === "ended" || why === "done") && w.reported_to_parent_at !== undefined &&
    settledAt - w.reported_to_parent_at <= REPORT_COVERS_SETTLE_MS;
}

function episodeOf(w: WorkerRow): string {
  return `${w.message_count ?? 0}:${threadStateHeadline(w.thread_state ?? "").slice(0, 200)}`;
}

/** `refused`: why its machine refused its start, for a worker that never ran. */
type Told = { worker: WorkerRow; why: string; typed?: string; refused?: string };

/** The frame the parent reads: one `<worker-report>` per worker (the web draws
 *  each as a live session row), a title for previews, and the ask. Each worker
 *  is named by `ref`, the prefix that picks it out (distinctShortRef). */
export function workerSettleFrame(told: Array<Told & { ref: string }>, now: number) {
  const workers = told.map(({ worker, why, typed, refused, ref }) => ({
    short_id: ref,
    title: (worker.title ?? "").slice(0, 80),
    why,
    since: now,
    state: refused || (why === "dialog" ? "" : threadStateHeadline(worker.thread_state ?? "")) || (typed ?? "").replace(/\s+/g, " ").slice(0, 200),
  }));
  const title = told.length === 1
    ? `Worker ${workers[0].short_id} ${WORKER_SETTLE_WORDS[told[0].why]}`
    : `${told.length} workers settled`;
  const read = told.length === 1 ? `cast read ${workers[0].short_id}` : "cast read <id>";
  const refused = told.filter((t) => t.refused).length;
  const body = [
    ...(refused < told.length ? [`Read the result with ${read} and act on it.`] : []),
    ...(refused ? [`A worker listed as could not start had run nothing at ${new Date(now).toISOString()}. Its brief is still queued and its machine may start it by itself once the reason clears, so by now it may be running or finished: look with cast sessions <id> before you decide anything about it. If it has started, leave it to its work. If it has not, clear the reason it gives. To replace it, cast kill it first, so the work is not done twice; until then it keeps its place among your running workers.`] : []),
  ].join(" ");
  return { title, workers, body };
}

/** The last line a person typed into the worker, for a report with nothing
 *  pinned. The conversation's last_message_preview is the last user-role row of
 *  any origin, so a harness notification or a session message would read as
 *  the report; those are skipped, and so is everything else that is not typed. */
async function lastTypedLine(ctx: any, conversationId: Id<"conversations">): Promise<string> {
  let seen = 0;
  for await (const m of ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conversationId)).order("desc")) {
    if (++seen > TYPED_SCAN_LIMIT) break;
    if (m.role !== "user" || isToolResultCarrier(m) || isUserMessageNoise(m.content ?? "")) continue;
    return parseUserMessage(m.content)?.body ?? stripMessageTags(m.content);
  }
  return "";
}

async function statusOf(ctx: any, conversationId: Id<"conversations">) {
  return await ctx.db
    .query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversationId))
    .first();
}

export async function performTellParent(
  ctx: any,
  args: { conversation_id: Id<"conversations">; status_ts?: number },
): Promise<{ told: number; reason?: string }> {
  const worker: WorkerRow | null = await ctx.db.get(args.conversation_id);
  if (!worker || !(worker.message_count || worker.hand_wake_notified_key) || !isSpawnedWorker(worker)) return { told: 0, reason: "not_worker" };
  // A closed worker stopped because the person closed it: its "stopped" is the
  // teardown, not news for its lead (closedSession.ts: machine reports treat a
  // close like a kill).
  if (isClosedSession(worker)) return { told: 0, reason: "closed" };
  const session = await statusOf(ctx, worker._id);
  const now = Date.now();
  // A newer status change owns its own check.
  if (args.status_ts !== undefined && session?.agent_status_updated_at !== args.status_ts) return { told: 0, reason: "superseded" };
  const parent = await ctx.db.get(worker.parent_conversation_id!);
  // A closed lead still hears its worker: a worker woken by its own trigger or a
  // send did real work, and its report is a wake for the lead (a real one).
  if (!parent || String(parent.user_id) !== String(worker.user_id)) return { told: 0, reason: "no_parent" };
  // A lead that was a role's seat and stepped down: the current seat reads it.
  const past = await stepDownOf(ctx, parent);
  const successor = await seatHearingOf(ctx, parent, worker, past);
  const reader = successor ?? parent;
  if (reader.inbox_killed_at) return { told: 0, reason: "no_parent" };

  const siblings: WorkerRow[] = await ctx.db
    .query("conversations")
    .withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", parent._id))
    .order("desc")
    .take(SIBLING_SCAN_LIMIT);
  const candidates = [worker, ...siblings.filter((s) => String(s._id) !== String(worker._id))];
  const told: Told[] = [];
  for (const c of candidates) {
    if (!isSpawnedWorker(c) || c.hand_wake_notified_key === episodeOf(c) || isClosedSession(c)) continue;
    // One the other of the two hears of (`parent` or the current seat) is left to its own check.
    if (past && c !== worker && !!(await seatHearingOf(ctx, parent, c, past)) !== !!successor) continue;
    if (!c.message_count) {
      const refused = await refusedStartUntold(ctx, c, now);
      if (!refused) continue;
      told.push({ worker: c, why: "not_started", refused });
      continue;
    }
    const status = c === worker ? session : await statusOf(ctx, c._id);
    // A terminal dialog is its people's to answer. One that reached none of
    // them is told here, whatever the worker's status says.
    const dialog = !!openDialogOf(c) && status?.agent_status !== "stopped";
    if (dialog && (await dialogReachesPeople(ctx, c))) continue;
    const why = dialog ? "dialog" : workerSettleWhy(c, status?.agent_status, now);
    if (!why) continue;
    // A worker can go idle without declaring completion. Give its parent one
    // chance to intervene, then wait for completion or an explicit escalation.
    if (why === "ended" || why === "done") {
      if (hasUnreadWork(c, status?.agent_status_updated_at)) continue;
      if (c.worker_return === "done" || c.worker_return === why) continue;
      await ctx.db.patch(c._id, { worker_return: why });
      if (reportedItself(c, why, status?.agent_status_updated_at ?? now)) continue;
    }
    told.push({ worker: c, why });
  }
  // A settled worker gives its slot back, and the queue behind it starts.
  if ((await fleetSlotOf(ctx, worker)) === "running") await drainFleet(ctx, worker.user_id);
  if (told.length === 0) return { told: 0, reason: "already" };
  const named: Array<Told & { ref: string }> = [];
  for (const t of told) {
    const typed = t.why === "dialog" ? await dialogLine(ctx, t.worker) : t.refused || threadStateHeadline(t.worker.thread_state ?? "") ? undefined : await lastTypedLine(ctx, t.worker._id);
    // The parent acts on this ref with `cast read`, which opens the caller's
    // own newest match first, so a shared short id could open another session.
    named.push({ ...t, typed, ref: await distinctShortRef(ctx, t.worker) });
  }

  const frame = workerSettleFrame(named, now);
  if (successor) frame.body += ` ${sentToEarlierSeat(await distinctShortRef(ctx, parent))}`;
  await enqueuePendingMessage(ctx, reader, worker.user_id, {
    content: formatScheduledTask(frame),
    moved_from_conversation_id: successor ? parent._id : undefined,
    origin: "scheduler",
    client_id: `worker-settled:${told.map(({ worker: w, refused }) => `${w._id}@${refused ? `start-refused:${now}` : episodeOf(w)}`).join(",")}`,
  });
  for (const { worker: w, refused } of told) await ctx.db.patch(w._id, { hand_wake_notified_key: refused ? refusedStartTold(refused) : episodeOf(w) });
  return { told: told.length };
}

/** Called on every status change into a settled status: schedules the check
 *  for spawned workers only, one idle grace out. */

export const tellParent = internalMutation({
  args: { conversation_id: v.id("conversations"), status_ts: v.optional(v.number()) },
  handler: (ctx, args) => performTellParent(ctx, args),
});

/** A machine answered a start_session with an error. Called in the report's own transaction. */
export const startRefused = internalMutation({
  args: { start_args: v.optional(v.string()), error: v.string() },
  handler: (ctx, args): Promise<void> => noteRefusedStart(ctx, args.start_args, args.error),
});
