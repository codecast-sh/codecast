// Who ended a session, kept on its row (conversations.stop_record). A run's runner reads it for the session driving one
// of its stations (cli workflow/handStop.ts): a driver a person stopped is not replaced, one the run stopped itself may
// be, and only once its machine has said the process is gone (ct-117025). inbox_killed_at alone says none of that, and
// a crash or a reboot stamps nothing at all.
import { v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import type { stopRecordValidator } from "../stopRecordSchema";

export const stoppedByValidator = v.object({ user_id: v.optional(v.id("users")), session: v.optional(v.string()), run_id: v.optional(v.string()) });
export type StopRecord = Infer<typeof stopRecordValidator>;
export type StoppedBy = Infer<typeof stoppedByValidator>;

const UNKNOWN = "unknown";

type Stamps = Pick<Doc<"conversations">, "stop_record" | "inbox_killed_at" | "inbox_dismissed_at">;

/** How the row was stopped, or null while it stands: a restored session's record is spent. */
export function currentStop(conv: Stamps): StopRecord | null {
  const record = conv.stop_record;
  if (record && (record.at === conv.inbox_killed_at || record.at === conv.inbox_dismissed_at)) return record;
  return conv.inbox_killed_at ? { at: conv.inbox_killed_at, cause: UNKNOWN } : null;
}

/** Which stop's triggers a message no person wrote may arm again: those taken at or after this moment. A person's own
 *  stop holds until a person writes or restores, so none; one by a run, a machine or another session, or one nobody is
 *  named for, gives back what it took and leaves what an earlier stop took. */
export function wakeRearmsSince(conv: Stamps): number {
  const stop = currentStop(conv);
  // Hidden by something that recorded no stop, so it took nothing: what is down belongs to the record still kept.
  if (!stop) return conv.stop_record ? Infinity : 0;
  return stop.user_id && !stop.session && !stop.run_id ? Infinity : stop.since ?? stop.at;
}

/** The record a stop writes. Whoever stopped it first is named, except that a person's or another session's stop stands
 *  over a run's, whichever came first, until the run's has done its work: ending what a run left finished is no word
 *  about the run. Asked again, it waits for its machine's word afresh, and `since` keeps when it was first stopped, so a
 *  wake gives back what that stop took too.
 *  A run that asks again for a session stopped before stops were recorded does not make that stop its own. */
export function recordStop(conv: Stamps & Pick<Doc<"conversations">, "owner_device_id">, stop: { at: number; cause: string; by?: StoppedBy; already?: boolean }): StopRecord {
  const now = { at: stop.at, device_id: conv.owner_device_id ?? conv.stop_record?.device_id, gone_at: undefined };
  const standing = conv.stop_record && currentStop(conv) === conv.stop_record ? conv.stop_record : undefined;
  if (standing && (stop.by?.run_id || !(stop.by?.user_id || stop.by?.session) || (standing.run_id ? !!standing.gone_at : standing.at === stop.at))) {
    const since = standing.since ?? standing.at;
    return { ...standing, ...now, ...(since < stop.at ? { since } : {}) };
  }
  if (stop.already && stop.by?.run_id) return { ...now, cause: UNKNOWN };
  return { ...now, cause: stop.cause, ...stop.by };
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
  const id: Id<"conversations"> | null = typeof ref === "string" ? ctx.db.normalizeId("conversations", ref) : null;
  const conv = id ? await ctx.db.get(id) : null;
  if (!conv) return;
  const stop = currentStop(conv);
  if (!stop || stop.gone_at || command.created_at < stop.at - SAME_ACT_MS) return;
  // With no machine on record, only one that stopped something itself can say so: every other finds no process either.
  if (stop.device_id ? !(await reportedBy(ctx, command, stop.device_id, report.device_id)) : !report.result!.startsWith("killed_")) return;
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

// A role's own session is never killed by a bare kill (org-staffing.md S16):
// the seat would sit empty while its triggers keep firing and its sessions keep
// reporting to it. Every explicit kill door asks this first; the retire path
// decommissions the seat itself and passes `retiring`.
export async function refuseSeatKill(ctx: { db: any }, conv: any): Promise<void> {
  if (!conv?.standing_role_id) return;
  const role = await ctx.db.get(conv.standing_role_id);
  if (!role || role.status === "retired") return;
  throw new Error(`That is @${role.handle}'s own session. Killing it would leave the role with nobody doing its work; retire the role instead (cast role retire @${role.handle}, or its page), or talk the change over with the Head of People.`);
}
