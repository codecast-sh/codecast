// What a session reads when a message brings it back after a stop: which of its
// triggers are armed again, which came back paused, and which are still down.
// The arming itself is agentTaskRows' rearmStoppedTriggers; the message's own
// path puts this in the queue ahead of it (pendingMessageWrites rearmTriggersOnWake).
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { formatSessionMessage, isHostedAgentType, triggerEventLabel } from "@codecast/shared/contracts";
import { SYSTEM_SENDER } from "../sendAttribution";
import { applyReactivate, bringBackStoppedTriggers, withoutLandedFiring, type TaskCtx } from "./agentTaskRows";
import { currentStop, wakeRearmsSince } from "./seatKill";

// Listed one by one in the note; a session can hold hundreds.
const NOTE_ROWS = 40;

type Task = Doc<"agent_tasks">;

/** `late`: one-time triggers whose time passed during the stop, as they were then. */
export type BroughtBack = Record<"armed" | "late" | "paused" | "left", Task[]>;

const utc = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const handleOf = (t: Task) => t.short_id ?? String(t._id);
const nameOf = (t: Task) => JSON.stringify((t.display_title?.trim() || t.title).replace(/\s+/g, " ").slice(0, 100));

function section(head: string, rows: Task[], when: (t: Task) => string): string | null {
  if (!rows.length) return null;
  const lines = rows.slice(0, NOTE_ROWS).map((t) => `- ${handleOf(t)} ${nameOf(t)}, ${when(t)}`);
  if (rows.length > NOTE_ROWS) lines.push(`- and ${rows.length - NOTE_ROWS} more`);
  return [head, ...lines].join("\n");
}

const nextRun = (t: Task) => {
  if (t.schedule_type === "event" && !t.run_at) return t.event_filter ? `on ${triggerEventLabel(t.event_filter)}` : "on its event";
  return t.run_at ? `next ${utc(t.run_at)}` : "no time set";
};
const wasDue = (t: Task) => (t.run_at ? `was due ${utc(t.run_at)}` : "was due at once");

/** The message as queued. Null when the stop took nothing the session has to hear of. `hosted`: it has no shell for a command. */
export function closedTriggersNote({ stoppedAt, now, wasOpen }: { stoppedAt?: number; now: number; wasOpen: boolean }, r: BroughtBack, hosted: boolean): string | null {
  if (!r.armed.length && !r.late.length && !r.paused.length && !r.left.length) return null;
  const text = [
    `This session was closed${stoppedAt ? ` at ${utc(stoppedAt)}` : ""}, which stopped its triggers. ${wasOpen ? `A person wrote here at ${utc(now)}, which brought these back.` : `A message brought it back at ${utc(now)}.`}`,
    section("Armed again:", r.armed, nextRun),
    section("Armed again although their one time passed while the session was closed. Each runs within about a minute:", r.late, wasDue),
    r.late.length && !hosted ? `Cancel any of these that is no longer wanted, one at a time: cast trigger cancel ${handleOf(r.late[0])}` : null,
    section("Back, and paused:", r.paused, (t) => (t.run_at && t.run_at <= now ? wasDue(t) : nextRun(t))),
    section("Still stopped, so they will not run. Each comes back when the person it belongs to writes here or restores the session:", r.left, (t) => (t.schedule_type === "once" ? wasDue(t).replace("was due", "due") : t.schedule_type === "event" ? nextRun(t) : "recurring")),
  ].filter(Boolean).join("\n\n");
  return formatSessionMessage("unknown", text, { name: SYSTEM_SENDER, intent: "inform" });
}

/** Arms what a message brings back, and returns what to tell the session and when the stop was (agentTasks.rearmOnWake). */
export async function bringBackAndTell(ctx: TaskCtx, conv: Doc<"conversations">, person?: Id<"users">): Promise<{ content: string; at: number } | null> {
  const now = Date.now();
  // Already open, with triggers still waiting for whoever set them: those were named when it opened.
  const wasOpen = !conv.inbox_killed_at && !conv.inbox_dismissed_at;
  const { armed, paused, left } = await bringBackStoppedTriggers(ctx, conv, person ? { by: person } : { since: wakeRearmsSince(conv) });
  const isLate = (t: Task) => t.schedule_type === "once" && (t.run_at ?? 0) <= now;
  const asNow = (rows: Task[]): Promise<Task[]> => Promise.all(rows.map(async (t) => (await ctx.db.get(t._id)) ?? t));
  const at = currentStop(conv)?.at ?? conv.stop_record?.at ?? conv.inbox_dismissed_at;
  const content = closedTriggersNote({ stoppedAt: at, now, wasOpen }, {
    armed: await asNow(armed.filter((t) => !isLate(t))),
    late: armed.filter(isLate),
    paused: await asNow(paused),
    left: wasOpen ? [] : left,
  }, isHostedAgentType(conv.agent_type));
  return content ? { content, at: at ?? 0 } : null;
}

/** `cast trigger resume` on one trigger a stop took. False when its one firing had already landed. */
export async function resumeStopped(ctx: TaskCtx, task: Task): Promise<boolean> {
  const due = await withoutLandedFiring(ctx, task);
  return due ? await applyReactivate(ctx, due) : false;
}

// `cast trigger ls --stopped`: the newest this many in the span asked for.
export const STOPPED_LIST_CAP = 1000;

/** The person's triggers a close stopped in the span and nothing armed since, newest close first. */
export async function stoppedTriggers(ctx: { db: QueryCtx["db"] }, userId: Id<"users">, span: { since: number; until?: number; never_ran?: boolean }): Promise<Task[]> {
  return await ctx.db.query("agent_tasks")
    .withIndex("by_user_canceled_on_kill", (q) => q.eq("user_id", userId).gte("canceled_on_kill_at", span.since).lte("canceled_on_kill_at", span.until ?? Date.now()))
    .order("desc")
    .filter((q) => q.and(q.eq(q.field("status"), "completed"), span.never_ran ? q.eq(q.field("run_count"), 0) : true))
    .take(STOPPED_LIST_CAP);
}
