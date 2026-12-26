// What the trigger form starts from and how it reads a cadence: the duration the field takes (a parity port of
// `cast trigger add --in/--every`) and the values of a stored trigger, a copy or a blank form.
import { TRIGGER_EVENT_SHORTHANDS, triggerEventShorthand } from "@codecast/shared/contracts";
import { runValuesOf } from "./triggerFormFields";

export function parseDuration(input: string): number | undefined {
  const match = input.toLowerCase().trim().match(/^(\d+)\s*(s|sec|m|min|h|hr|hour|d|day)s?$/);
  if (!match) return undefined;
  const num = parseInt(match[1]);
  const unit = match[2][0];
  if (unit === "s") return num * 1000;
  if (unit === "m") return num * 60 * 1000;
  if (unit === "h") return num * 60 * 60 * 1000;
  if (unit === "d") return num * 24 * 60 * 60 * 1000;
  return undefined;
}

export type SchedKind = "now" | "in" | "every" | "on";

// interval_ms / delay back to a token parseDuration understands ("90m" if not a
// clean hour/day boundary, else "2h" / "3d").
function msToDurationToken(ms: number): string {
  const mins = Math.max(Math.round(ms / 60_000), 1);
  if (mins % (60 * 24) === 0) return `${mins / (60 * 24)}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

export function deriveInitial(t: any | undefined) {
  if (!t) {
    // Human-created schedules default to apply: you wrote the prompt, it just
    // does the task. Read-only is the marked exception (the checkbox below).
    // Agent-created schedules (cast trigger add) still default to propose —
    // their prompts were never reviewed by a person.
    return { ...runValuesOf(undefined), kind: "in" as SchedKind, duration: "30m", eventKey: "pr_comment" };
  }
  let kind: SchedKind = "in";
  let duration = "30m";
  let eventKey = "pr_comment";
  if (t.schedule_type === "recurring" && t.interval_ms) {
    kind = "every";
    duration = msToDurationToken(t.interval_ms);
  } else if (t.schedule_type === "event") {
    kind = "on";
    // A filter nothing names reads back as its raw pair, which is not one of
    // the options, so fall back to a real key rather than blanking the select.
    const named = triggerEventShorthand(t.event_filter ?? undefined);
    eventKey = named && TRIGGER_EVENT_SHORTHANDS[named] ? named : "pr_comment";
  } else if (t.schedule_type === "once" && t.run_at) {
    kind = "in";
    duration = msToDurationToken(Math.max(t.run_at - Date.now(), 60_000));
  }
  return { ...runValuesOf(t), kind, duration, eventKey };
}
