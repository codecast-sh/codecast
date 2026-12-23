// Who ended a session, kept on its row (conversations.stop_record). A run's runner reads it for the session driving one
// of its stations (cli workflow/handStop.ts): a driver a person stopped is not replaced, one the run stopped itself may
// be, and only once its machine has said the process is gone (ct-117025). inbox_killed_at alone says none of that, and
// a crash or a reboot stamps nothing at all.
import type { Infer } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import type { stopRecordValidator, stoppedByValidator } from "../stopRecordSchema";

export type StopRecord = Infer<typeof stopRecordValidator>;
export type StoppedBy = Infer<typeof stoppedByValidator>;

const UNKNOWN = "unknown";

/** The record a stop writes. The first stop names who; asked again, it only waits for its machine's word afresh. A run
 *  that asks again for a session stopped before stops were recorded does not make that stop its own. */
export function recordStop(conv: Pick<Doc<"conversations">, "stop_record" | "owner_device_id">, stop: { at: number; cause: string; by?: StoppedBy; already?: boolean }): StopRecord {
  const kept = conv.stop_record?.at === stop.at ? conv.stop_record : undefined;
  if (kept) return { ...kept, gone_at: undefined };
  const device_id = conv.owner_device_id;
  if (stop.already && stop.by?.run_id) return { at: stop.at, cause: UNKNOWN, device_id };
  return { at: stop.at, cause: stop.cause, ...stop.by, device_id };
}

type Stamps = Pick<Doc<"conversations">, "stop_record" | "inbox_killed_at" | "inbox_dismissed_at">;

/** How the row was stopped, or null while it stands: a restored session's record is spent. */
export function currentStop(conv: Stamps): StopRecord | null {
  const record = conv.stop_record;
  if (record && (record.at === conv.inbox_killed_at || record.at === conv.inbox_dismissed_at)) return record;
  return conv.inbox_killed_at ? { at: conv.inbox_killed_at, cause: UNKNOWN } : null;
}

// What a machine answers a kill with once it has looked (cli daemon.ts killConversationBackends). Its watchdog also
// answers one it only cleared from the queue, which says nothing about the process.
const TORE_DOWN = /^(killed_\w+|no_process|no_session)$/;

// A stop and the kill it sends are one act, stamped moments apart.
const SAME_ACT_MS = 1_000;

/** A machine answered a kill: noted when it is the machine the session ran on and the process is gone. */
export async function noteStopDone(ctx: { db: any }, command: Doc<"daemon_commands">, report: { result?: string; error?: string; device_id?: string }): Promise<void> {
  if (command.command !== "kill_session" || report.error || !TORE_DOWN.test(report.result ?? "")) return;
  let ref: unknown;
  try { ref = JSON.parse(command.args ?? "{}").conversation_id; } catch { return; }
  const id = typeof ref === "string" ? ctx.db.normalizeId("conversations", ref) : null;
  const conv = id ? await ctx.db.get(id) : null;
  const stop = conv && currentStop(conv);
  if (!stop || stop.gone_at || command.created_at < stop.at - SAME_ACT_MS) return;
  if (stop.device_id && !(await reportedBy(ctx, command, stop.device_id, report.device_id))) return;
  await ctx.db.patch(id, { stop_record: { ...stop, gone_at: Date.now() } });
}

/** A CLI from before the report named its machine is known by the claim that machine took on the command. */
async function reportedBy(ctx: { db: any }, command: Doc<"daemon_commands">, device: string, reporter?: string): Promise<boolean> {
  if (reporter) return reporter === device;
  return !!(await ctx.db.query("daemon_command_claims").withIndex("by_command_device", (q: any) => q.eq("command_id", command._id).eq("device_id", device)).first());
}

/** The stop as a row named by id shows it: who in words, and whether the machine that would confirm it is offline. */
export async function stopView(ctx: { db: any }, conv: Doc<"conversations">, now: number) {
  const stop = currentStop(conv);
  if (!stop) return null;
  const person = stop.user_id ? await ctx.db.get(stop.user_id) : null;
  const name = person ? person.name || person.github_username || "a person" : null;
  const device = stop.device_id && !stop.gone_at
    ? await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", conv.user_id).eq("device_id", stop.device_id)).first()
    : null;
  return {
    at: stop.at,
    cause: stop.cause,
    by: stop.session ? `session ${stop.session}${name ? ` (${name})` : ""}` : name,
    run_id: stop.run_id ?? null,
    gone_at: stop.gone_at ?? null,
    machine_away: !!stop.device_id && !stop.gone_at && (!device || now - device.last_seen >= DEVICE_ONLINE_MS),
  };
}
