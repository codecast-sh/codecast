// A machine reserved for its records (devices.reserved_for starting "records", isRecordsReservation) takes no new
// work, whoever names it: no new session, run, move or line slot. Decided here, on the server, so a machine's start
// is refused whatever version of the CLI asks. What already lives there goes on: a session's restart, its own
// triggers, a run already started. One rule for every path; each path says what is new.

import { isRecordsReservation } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";
import { ownDevice } from "./ownDevice";

type Ctx = { db: any };
type DeviceRow = { device_id?: string; label?: string | null; reserved_for?: string | null } | null | undefined;

/** Why `device` takes no new work, or null when it may. */
export function recordsRefusal(device: DeviceRow): string | null {
  if (!device || !isRecordsReservation(device)) return null;
  // One line, whatever the name and the purpose hold: a trigger's summary finds it again by that line (withoutRefusal).
  const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
  const name = oneLine(device.label || device.device_id || "This machine");
  return `${name} is reserved for its records (${oneLine(device.reserved_for!)}) and takes no new work. Choose another machine with --device <another machine>.`;
}

/** recordsRefusal for the machine `deviceId` of `userId`; null when it is not theirs or not known. */
export async function recordsRefusalOn(ctx: Ctx, userId: Id<"users">, deviceId: string | null | undefined): Promise<string | null> {
  if (!deviceId) return null;
  return recordsRefusal(await ownDevice(ctx, userId, deviceId));
}

/** The refusal as thrown, so a caller that catches can tell it from other failures (startQueued). */
export class RecordsRefusal extends Error {}

/** Throw the refusal for `deviceId` when it has one. Inside a mutation the throw takes back everything it wrote. */
export async function refuseNewWorkOn(ctx: Ctx, userId: Id<"users">, deviceId: string | null | undefined, what?: string): Promise<void> {
  const refusal = await recordsRefusalOn(ctx, userId, deviceId);
  if (refusal) throw new RecordsRefusal(what ? `${what} did not start: ${refusal}` : refusal);
}

/**
 * A trigger's last_run_summary with `refusal` as its first line, in front of the summary its last real run left, which
 * the next run reads (triggerFrame). A new refusal replaces only that line; withoutRefusal takes it off again.
 */
export function withRefusal(summary: string | undefined, refusal: string): string {
  const kept = withoutRefusal(summary);
  return kept ? `${refusal}\n${kept}` : refusal;
}
const REFUSAL_LINE = /^Not started: .* is reserved for its records .*$/;
export function withoutRefusal(summary: string | undefined): string | undefined {
  if (!summary) return summary;
  const nl = summary.indexOf("\n");
  if (!REFUSAL_LINE.test(nl < 0 ? summary : summary.slice(0, nl))) return summary;
  return nl < 0 ? undefined : summary.slice(nl + 1);
}

/**
 * Why a trigger made on a machine reserved for its records (created_device_id, where its daemon fires it) does not
 * fire, or null. One that runs into its session (originating_conversation_id) only sends that session a message, which
 * the server delivers wherever the session lives: no new work. One that starts a new session goes on only when the
 * session it belongs to (created_by_conversation_id), by its own row, lives on that machine.
 */
export async function triggerRefusalOnRecords(ctx: Ctx, task: { user_id: Id<"users">; created_device_id?: string; originating_conversation_id?: Id<"conversations">; created_by_conversation_id?: Id<"conversations"> }): Promise<string | null> {
  if (task.originating_conversation_id || !task.created_device_id) return null;
  const refusal = await recordsRefusalOn(ctx, task.user_id, task.created_device_id);
  if (!refusal) return null;
  const session = task.created_by_conversation_id ? await ctx.db.get(task.created_by_conversation_id) : null;
  return session?.owner_device_id === task.created_device_id ? null : `Not started: ${refusal}`;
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
  const { clearHasPendingIfQuiet } = await import("../pendingMessages");
  await clearHasPendingIfQuiet(ctx, conversationId);
}
