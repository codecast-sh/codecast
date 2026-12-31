// A session's under-line as plain words, for a surface that draws text only
// (`cast sessions`): what sessionActivity says the row is doing. Working and
// Shipping carry their own words; a Sleeping row's are said here from what
// wakes it. The web and the phone draw the same facts as pills and bars.
//
// Imported by path (@codecast/shared/contracts/sessionActivityWords), never
// through the contracts barrel.
import type { DormantTriggerRow } from "./dormantWake";
import type { SessionActivity } from "./sessionActivity";
import { queuedWords } from "./workQueue";

/** A span in the fewest characters, never rounded up past a unit: "45s", "90m", "3h", "2d". */
export function shortSpan(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 120) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/** The wait's target as a person reads it: "@ashot", "jx7c6zk", "ct-12 landing", "#42". */
function waitTarget(on: { kind: string; ref: string; label?: string }): string {
  if (on.kind === "session") return on.label ?? on.ref.slice(0, 7);
  if (on.kind === "task") return `${on.ref} landing`;
  if (on.kind === "pr") return on.ref.replace(/^[^#]*(?=#)/, "");
  return on.ref;
}

/** Who has to answer an open prompt, when an agent does. */
export const askedOfWords = (by: string | null): string => `on ${by ?? "its lead"} to answer`;
export const askingWords = (by: string | null): string => `waiting ${askedOfWords(by)}`;

export function sessionActivityWords<T extends DormantTriggerRow>(a: SessionActivity<T>, now: number): string {
  if (a.state !== "sleeping") return a.words;
  switch (a.flavor) {
    case "asking":
      return askingWords(a.by);
    case "waiting":
      if (a.on) return `waiting on ${waitTarget(a.on)}`;
      if (a.wake?.kind === "blocker") return "waiting on a blocker landing";
      if (a.wake?.kind === "priority") return "its priority is asleep";
      if (a.wake?.kind === "spawn") return "waiting on a trigger it armed";
      if (a.wake?.kind === "recovery") return `${a.wake.reason === "auth" ? "stopped by an expired sign-in" : "stopped by a usage limit"} · ${a.wake.kept ? "a message wakes it" : "continues by itself"}`;
      if (a.wake?.kind === "arriving") return "a message is on its way";
      if (a.wake?.kind === "undelivered") return `${a.wake.machine ?? "its machine"} isn't responding${a.wake.since != null ? ` · ${shortSpan(now - a.wake.since)}` : ""}`;
      return a.wake?.kind === "worker" ? "waiting on a worker it started" : "waiting on a task";
    case "scheduled": {
      const w = a.wake;
      if (w.kind === "background") return `timed wait · ${w.what}`;
      if (w.kind === "trigger_unloaded") return "a trigger is armed";
      const task = w.row.task;
      const more = w.others > 0 ? ` · +${w.others} more` : "";
      if (task.status === "running") return `trigger running${more}`;
      if (task.run_at != null) return `wakes in ${shortSpan(task.run_at - now)}${more}`;
      return `wakes on ${task.event_filter?.event_type ?? "an event"}${more}`;
    }
    case "stalled": {
      const left = a.wake.back - now;
      return left > 0 ? `nothing scheduled · back to you in ${shortSpan(left)}` : "nothing scheduled · back to you now";
    }
    case "snoozed":
      return `snoozed · back in ${shortSpan(a.wake.at - now)}`;
    case "parked":
      return "parked by you";
    case "unconfirmed":
      return `no word on its ${a.wake.wake} for ${shortSpan(now - a.wake.since)}`;
    case "queued":
      return queuedWords(a.wake.place);
  }
}
