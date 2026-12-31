// The order of a move between machines: the agent on the machine a session leaves ends before the one on the machine it
// moves to starts, and a session that goes back finds the id and the folder it had there. Two agents on one conversation
// both answer it, and the second one's id and folder take the first one's place on the row (2026-12-27).
//
//   conversations.move_wait     a start held until the machine left has answered its release_session. Its command carries
//                               `held_for_move` and reaches no machine, and no machine delivers messages meanwhile.
//   conversations.left_places   the id and folder the session had on each machine it left, newest first.
//
// The machine left answers within seconds (settleRelease). One that has gone quiet has no agent answering any more, so
// the start goes out at once. One that is up and does not answer keeps the session: sessionArrival.ts hands it back.
import { isClosedSession, isMachineSwitchNotice } from "@codecast/shared/contracts";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import { rememberSessionId } from "./accessKeys";
import { rebindRunsInParentPatch } from "./runsInParentStamp";

type Ctx = { db: any; scheduler?: any };
type Conv = Doc<"conversations">;

/** How often a held start asks whether the machine left has gone quiet. */
export const MOVE_WAIT_CHECK_MS = 20_000;
/** A machine that is up and has not picked up its release by then keeps the session. */
export const MOVE_HAND_BACK_MS = 3 * 60_000;
/** One that picked it up is ending the agent, or died doing so: the start goes out by then, inside the time a command lives (DAEMON_COMMAND_TTL_MS). */
export const MOVE_WAIT_MAX_MS = 4 * 60_000;

const PLACES_KEPT = 3;
/** Rows a move or a switch writes into the thread by itself. */
const MINTED_SUBTYPES = new Set(["machine_switch", "agent_switch"]);

/** The places to keep once the session leaves the machine it is on for `toDeviceId`. */
export function placesAfterLeaving(conv: Conv, toDeviceId: string, now: number): Conv["left_places"] {
  const kept = (conv.left_places ?? []).filter((p) => p.device_id !== toDeviceId && p.device_id !== conv.owner_device_id);
  if (!conv.owner_device_id || conv.owner_device_id === toDeviceId) return kept.length ? kept : undefined;
  const left = {
    device_id: conv.owner_device_id, user_id: conv.user_id, session_id: conv.session_id, agent_type: conv.agent_type, at: now,
    ...(conv.project_path ? { project_path: conv.project_path } : {}), ...(conv.git_root ? { git_root: conv.git_root } : {}),
  };
  return [left, ...kept].slice(0, PLACES_KEPT);
}

/** Whether anything was said in the thread since `at`, by the agent or to it. */
async function spokeSince(ctx: Ctx, conv: Conv, at: number): Promise<boolean> {
  const rows: Doc<"messages">[] = await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id).gt("timestamp", at)).take(20);
  return rows.some((m) => !MINTED_SUBTYPES.has(m.subtype ?? "") && !isMachineSwitchNotice(m.content));
}

/**
 * What the row takes back when the session returns to a machine it left: the folder it had there, and its id. `rebuild`
 * says the transcript under that id misses what was said elsewhere under another one, so the machine writes it afresh from
 * the thread. Only Claude's transcript is rebuilt under an id of our choosing; another agent that worked under a new id
 * keeps the new one.
 */
export async function placeToReturnTo(ctx: Ctx, conv: Conv, deviceId: string, runnerId: Id<"users">): Promise<{ fields: Partial<Conv>; rebuild: boolean } | null> {
  const place = conv.owner_device_id === deviceId ? undefined : conv.left_places?.find((p) => p.device_id === deviceId && String(p.user_id) === String(runnerId));
  if (!place) return null;
  const folder = place.project_path ? { project_path: place.project_path, git_root: place.git_root } : {};
  if (place.session_id === conv.session_id || place.agent_type !== conv.agent_type) return { fields: folder, rebuild: false };
  const spoke = await spokeSince(ctx, conv, place.at);
  if (spoke && conv.agent_type !== "claude_code") return { fields: folder, rebuild: false };
  await rememberSessionId(ctx, conv._id, conv.session_id, place.session_id);
  return { fields: { ...folder, session_id: place.session_id, ...rebindRunsInParentPatch(conv, place.session_id) }, rebuild: spoke };
}

type Superseded = { on: Pick<NonNullable<Conv["move_wait"]>, "release" | "from_device"> | null };

/** Close a command no machine must run any more. */
async function close(ctx: Ctx, id: Id<"daemon_commands">, error: string): Promise<void> {
  const row = await ctx.db.get(id);
  if (row && !row.executed_at) await ctx.db.patch(id, { executed_at: Date.now(), error, held_for_move: undefined });
}

/** A session on its way back to `deviceId` is not to be ended there by a release that machine has not picked up. */
async function closeUnreadReleases(ctx: Ctx, conv: Conv, deviceId: string): Promise<void> {
  const place = conv.left_places?.find((p) => p.device_id === deviceId);
  if (!place) return;
  const pending: Doc<"daemon_commands">[] = await ctx.db.query("daemon_commands").withIndex("by_user_pending", (q: any) => q.eq("user_id", place.user_id).eq("executed_at", undefined))
    .filter((q: any) => q.and(q.eq(q.field("command"), "release_session"), q.eq(q.field("target_device_id"), deviceId))).collect();
  for (const c of pending) if (!c.claimed_at && JSON.parse(c.args || "{}").conversation_id === conv._id) await close(ctx, c._id, "superseded");
}

/**
 * A new move ends the wait of the one before it. Its start is closed. What it waited on still counts, unless the session
 * goes back to that very machine before it picked the release up: then its agent never stopped, and the release is
 * closed too. The machine it was on its way to never started it, so nothing waits for that one. Null when no move was
 * waiting; else `on` is the release the new start has to wait on, if any.
 */
export async function supersedeMoveWait(ctx: Ctx, conv: Conv, toDeviceId: string): Promise<Superseded | null> {
  await closeUnreadReleases(ctx, conv, toDeviceId);
  const wait = conv.move_wait;
  if (!wait) return null;
  await close(ctx, wait.start, "superseded");
  await ctx.db.patch(conv._id, { move_wait: undefined });
  const release: Doc<"daemon_commands"> | null = await ctx.db.get(wait.release);
  if (!release || release.executed_at) return { on: null };
  if (toDeviceId === wait.from_device && !release.claimed_at) {
    await close(ctx, wait.release, "superseded");
    return { on: null };
  }
  return { on: { release: wait.release, from_device: wait.from_device } };
}

/** Hold `start` until the machine left has ended its agent. `earlier` is what an unfinished move still waits on. */
export async function holdStartForRelease(
  ctx: Ctx,
  conversationId: Id<"conversations">,
  opts: { start: Id<"daemon_commands">; release: Id<"daemon_commands"> | null; prior: { device_id: string; last_seen: number } | null; earlier: Superseded | null; handedBack?: boolean },
): Promise<void> {
  const now = Date.now();
  const on = opts.earlier ? opts.earlier.on : (opts.release && opts.prior && now - opts.prior.last_seen < DEVICE_ONLINE_MS ? { release: opts.release, from_device: opts.prior.device_id } : null);
  if (!on) return;
  await ctx.db.patch(opts.start, { held_for_move: true });
  await ctx.db.patch(conversationId, { move_wait: { ...on, start: opts.start, at: now, ...(opts.handedBack ? { handed_back: true } : {}) } });
  await ctx.scheduler?.runAfter(MOVE_WAIT_CHECK_MS, internal.sessionArrival.checkMoveWait, { conversation_id: conversationId, release: on.release });
}

/** Whether a person killed or closed the session after `at`, and has not brought it back. */
export function stoppedSince(conv: Conv, at: number): boolean {
  return (conv.inbox_killed_at ?? 0) >= at || (isClosedSession(conv) && conv.inbox_closed_at! >= at);
}

/** A killed or closed session is not started by the move it was in. The machine it left still ends its agent. */
export async function dropMoveWait(ctx: Ctx, conversationId: Id<"conversations">): Promise<void> {
  const conv: Conv | null = await ctx.db.get(conversationId);
  if (!conv?.move_wait) return;
  await close(ctx, conv.move_wait.start, "session_stopped");
  await ctx.db.patch(conv._id, { move_wait: undefined });
}

/** The held start goes out, and the waiting messages with it. */
export async function endMoveWait(ctx: Ctx, conv: Conv): Promise<void> {
  if (!conv.move_wait) return;
  if (stoppedSince(conv, conv.move_wait.at)) return dropMoveWait(ctx, conv._id);
  await ctx.db.patch(conv.move_wait.start, { held_for_move: undefined });
  await ctx.db.patch(conv._id, { move_wait: undefined });
}

/** The machine left answered: its agent has ended, or was not its to end any more. */
export async function settleRelease(ctx: Ctx, command: { _id: Id<"daemon_commands">; args?: string }): Promise<void> {
  const id = ctx.db.normalizeId("conversations", String(JSON.parse(command.args || "{}").conversation_id ?? ""));
  const conv: Conv | null = id ? await ctx.db.get(id) : null;
  if (conv?.move_wait?.release === command._id) await endMoveWait(ctx, conv);
}

/** A machine the session has left still writing to its row: a copy that came up late, or an old one. */
export function writesFromMachineLeft(conv: Conv, deviceId: string | undefined): boolean {
  return !!deviceId && !!conv.owner_device_id && conv.owner_device_id !== deviceId && !!conv.left_places?.some((p) => p.device_id === deviceId);
}

/**
 * Whether `sessionId` is an older copy of this conversation: an id it held once and has left. Its agent ending says
 * nothing about the one the conversation runs under now. An id never recorded is no older copy (a web start's first exit
 * can come before the row learns its real id).
 */
export async function isOlderCopy(ctx: Ctx, conv: Pick<Conv, "_id" | "session_id">, sessionId: string | undefined): Promise<boolean> {
  if (!sessionId || !conv.session_id || sessionId === conv.session_id) return false;
  return !!(await ctx.db.query("left_session_ids").withIndex("by_conversation", (q: any) => q.eq("conversation_id", String(conv._id))).filter((q: any) => q.eq(q.field("session_id"), sessionId)).first());
}
