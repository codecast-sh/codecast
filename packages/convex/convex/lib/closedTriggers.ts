// What a session reads when a message brings it back after a stop: which of its
// triggers are armed again, which came back paused, and which are still down.
// The arming itself is agentTaskRows' rearmStoppedTriggers; the message's own
// path puts this in the queue ahead of it (pendingMessageWrites rearmTriggersOnWake).
import type { Doc } from "../_generated/dataModel";
import { formatSessionMessage, triggerEventLabel } from "@codecast/shared/contracts";
import { SYSTEM_SENDER } from "../sendAttribution";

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
