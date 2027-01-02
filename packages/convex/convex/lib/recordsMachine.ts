// A machine reserved for its records (devices.reserved_for starting "records", isRecordsReservation) takes no new
// work, whoever names it: no new session, run or line slot, and no session moves onto it (lib/machineChange). Decided here, on the server, so a machine's start
// is refused whatever version of the CLI asks. What already lives there goes on: a session's restart, its own
// triggers, a run already started. One rule for every path; each path says what is new.

import { isRecordsReservation } from "@codecast/shared/contracts";
import type { Doc, Id } from "../_generated/dataModel";
import { machineHold, requireTakeable, takeRefusal } from "./machineChange";
import { clearHasPendingIfQuiet } from "./queueWait";

type Ctx = { db: any };
type DeviceRow = { device_id?: string; label?: string | null; reserved_for?: string | null } | null | undefined;

/** Why `device` takes no new work, or null when it may: the reason a pass that starts work by itself records. */
export function recordsHold(device: DeviceRow): string | null {
  if (!device || !isRecordsReservation(device)) return null;
  // Keep the refusal one line, whatever the name and purpose hold.
  const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
  const name = oneLine(device.label || device.device_id || "This machine");
  return `${name} is reserved for its records (${oneLine(device.reserved_for!)}) and takes no new work`;
}

/** The same, said to whoever asked for the machine. */
export function recordsRefusal(device: DeviceRow): string | null {
  const hold = recordsHold(device);
  return hold && `${hold}. Choose another machine with --device <another machine>.`;
}

/** recordsHold for the machine `deviceId` of `userId`. */
export async function recordsHoldOn(ctx: Ctx, userId: Id<"users">, deviceId: string | null | undefined): Promise<string | null> {
  return deviceId ? recordsHold(await machineHold(ctx, userId, deviceId, "records")) : null;
}

/** recordsRefusal for the machine `deviceId` of `userId`, held under any of its device ids (machineHold); null when it is not theirs or not known. */
export async function recordsRefusalOn(ctx: Ctx, userId: Id<"users">, deviceId: string | null | undefined): Promise<string | null> {
  if (!deviceId) return null;
  return recordsRefusal(await machineHold(ctx, userId, deviceId, "records"));
}

/** The refusal as thrown, so a caller that catches can tell it from other failures (startQueued). */
export class RecordsRefusal extends Error {}

/** Throw the refusal for `deviceId` when it has one. Inside a mutation the throw takes back everything it wrote. */
export async function refuseNewWorkOn(ctx: Ctx, userId: Id<"users">, deviceId: string | null | undefined, what?: string): Promise<void> {
  const refusal = await recordsRefusalOn(ctx, userId, deviceId);
  if (refusal) throw new RecordsRefusal(what ? `${what} did not start: ${refusal}` : refusal);
}

/** Whether `conv` has never run anywhere: it has no machine yet, or is parked on one that has not placed it. */
const unplaced = (conv: any): boolean => !conv.owner_device_id || conv.cloud_placement === "pending";

/** Why `conv` may not be placed on `deviceId`, or null: a session that runs elsewhere would move (takeRefusal), and one
 *  that has never run would be new work there. */
export async function placeRefusal(ctx: Ctx, conv: any, deviceId: string): Promise<string | null> {
  return await takeRefusal(ctx, conv, deviceId) ?? (unplaced(conv) ? await recordsRefusalOn(ctx, conv.user_id, deviceId) : null);
}

/** placeRefusal as thrown. */
export async function requirePlaceable(ctx: Ctx, conv: any, deviceId: string): Promise<void> {
  await requireTakeable(ctx, conv, deviceId);
  if (unplaced(conv)) await refuseNewWorkOn(ctx, conv.user_id, deviceId);
}

/** Replace only the exact prefix previously written by the server, never summary prose matching a pattern. */
export function withRefusal(summary: string | undefined, refusal: string, previous?: string): string {
  const kept = withoutRefusal(summary, previous);
  return kept ? `${refusal}\n${kept}` : refusal;
}
export function withoutRefusal(summary: string | undefined, previous?: string): string | undefined {
  if (!previous || !summary) return summary;
  if (summary === previous) return undefined;
  return summary.startsWith(`${previous}\n`) ? summary.slice(previous.length + 1) : summary;
}

/**
 * Why a trigger made on a machine reserved for its records (created_device_id, where its daemon fires it) does not
 * fire, or null. An unassigned spawn uses the authenticated claiming machine. One that runs into its session (originating_conversation_id) only sends that session a message, which
 * the server delivers wherever the session lives: no new work. One that starts a new session goes on only when the
 * session it belongs to (created_by_conversation_id), by its own row, lives on that machine.
 */
async function triggerRefusalOnRecords(ctx: Ctx, task: { user_id: Id<"users">; created_device_id?: string; originating_conversation_id?: Id<"conversations">; created_by_conversation_id?: Id<"conversations"> }, claimingDevice?: string): Promise<string | null> {
  const device = task.created_device_id ?? claimingDevice;
  if (task.originating_conversation_id || !device) return null;
  const refusal = await recordsRefusalOn(ctx, task.user_id, device);
  if (!refusal) return null;
  const session = task.created_by_conversation_id ? await ctx.db.get(task.created_by_conversation_id) : null;
  return session?.owner_device_id === device ? null : `Not started: ${refusal}`;
}

/** Whether a due trigger is left out of a machine's poll. One refused is handed out once per refusal, so its claim can
 *  say why (last_run_summary, which `cast trigger show` prints). */
export async function dueRefusedOnRecords(ctx: Ctx, task: Doc<"agent_tasks">, claimingDevice?: string): Promise<boolean> {
  const refusal = await triggerRefusalOnRecords(ctx, task, claimingDevice);
  return !!refusal && (!task.created_device_id || task.last_run_summary === withRefusal(task.last_run_summary, refusal, task.records_refusal_line));
}

/** Whether a claim of this trigger is refused, saying why on the trigger once. A refusal for one claimant must not hide
 *  an unassigned trigger from an open machine, so that one is told nothing. One not refused loses the line an earlier
 *  refusal left, on the row and on `task`, before the claim reads either. */
export async function claimRefusedOnRecords(ctx: Ctx, task: Doc<"agent_tasks">, claimingDevice?: string): Promise<boolean> {
  const refusal = await triggerRefusalOnRecords(ctx, task, claimingDevice);
  if (!refusal) {
    await dropRefusalLine(ctx, task);
    return false;
  }
  const said = withRefusal(task.last_run_summary, refusal, task.records_refusal_line);
  if (task.created_device_id && (task.last_run_summary !== said || task.records_refusal_line !== refusal)) {
    await ctx.db.patch(task._id, { last_run_summary: said, records_refusal_line: refusal });
  }
  return true;
}

/** A refusal stood in front of the last run's summary: the run now claimed reads that summary alone, on the row and on `task`. */
async function dropRefusalLine(ctx: Ctx, task: Doc<"agent_tasks">): Promise<void> {
  if (task.records_refusal_line === undefined) return;
  const clean = { last_run_summary: withoutRefusal(task.last_run_summary, task.records_refusal_line), records_refusal_line: undefined };
  await ctx.db.patch(task._id, clean);
  Object.assign(task, clean);
}

/**
 * A start refused here leaves no message another machine could claim, which would start the session there instead:
 * the row's waiting messages, and the first message the start would have sent (`first`), stay on the row as
 * undeliverable, readable and retried only by a person. The row's pending flag is settled as its messages' own
 * transitions settle it (clearHasPendingIfQuiet).
 */
export async function keepRefusedWords(ctx: Ctx, conversationId: Id<"conversations">, first?: { author: Id<"users">; content: string }): Promise<void> {
  const waiting = await ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", "pending")).collect();
  for (const m of waiting) await ctx.db.patch(m._id, { status: "undeliverable" });
  if (first?.content) {
    await ctx.db.insert("pending_messages", { conversation_id: conversationId, from_user_id: first.author, content: first.content, status: "undeliverable", created_at: Date.now(), retry_count: 0 });
  }
  await clearHasPendingIfQuiet(ctx, conversationId);
}
