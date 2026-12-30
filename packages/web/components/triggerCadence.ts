// Human-readable cadence for `cast trigger add` commands, rendered inline in the
// conversation view. Parses the three mutually-exclusive timing flags the CLI accepts
// (`--every`, `--on`, `--in`) directly from the command args.

// The labels and the vocabulary they describe are shared with the CLI, so a new
// `--on` event shows up here without a second edit. Re-exported because this
// module is where the trigger surfaces already look for them.
import { TRIGGER_EVENT_LABELS, triggerEventLabel, triggerStoppedByClose, type WaitingSession } from "@codecast/shared/contracts";
export { TRIGGER_EVENT_LABELS, triggerEventLabel };

/** Why a session a trigger fired for waits, in the reader's words, by the kind the run names. */
const WAITING_WORDS: Record<string, string> = {
  blocked: "is blocked",
  decision: "asks for a decision",
  waiting: "is waiting on an answer",
  awaiting_input: "asked a question",
  permission_blocked: "waits on a permission",
  stopped: "has stopped",
  unresponsive: "is not responding",
};

/** Why a session waits and for how long, in words: "is blocked for 9m".
 *  Web's and mobile's trigger cards both read it. */
export function waitingWords(w: Pick<WaitingSession, "why" | "since">, firedAt: number): string {
  const why = WAITING_WORDS[w.why] ?? `is waiting (${w.why.replace(/_/g, " ")})`;
  return w.since > 0 && firedAt > w.since ? `${why} for ${fmtDuration(firedAt - w.since)}` : why;
}

// Compact duration for countdowns and intervals: "45s", "12m", "2h 30m", "3d 4h".
export function fmtDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d ${remHours}h` : `${days}d`;
}

// Absolute wall-clock label: "9:58 PM" on the anchor day (today unless one
// is given), "Jul 12 9:58 PM" otherwise. Pairs with fmtDuration: countdown
// answers "how long", this answers "when". A call's thread anchors on the
// call's own day, so a line from an earlier day says so.
export function fmtClock(ts: number, anchor: number = Date.now()): string {
  const d = new Date(ts);
  const sameDay = new Date(anchor).toDateString() === d.toDateString();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (sameDay) return time;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

/** Said of a trigger its session's close stopped, never "done"; null for any other. */
export function stoppedByCloseText(task: { status: string; canceled_on_kill_at?: number }, now?: number): string | null {
  const at = triggerStoppedByClose(task);
  return at === null ? null : `stopped when its session closed ${fmtClock(at, now)}`;
}

// Machine timestamps inside prose a person reads (a run summary saying
// "resumes 2026-11-17T10:02:00.000Z"): each ISO-8601 instant becomes the
// viewer's local clock, and with `now` how far off it is ("Nov 17 5:02 AM,
// in 2d 22h"). Text without one comes back unchanged.
const ISO_INSTANT_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/g;
export function readableTimes(text: string, now?: number): string {
  return text.replace(ISO_INSTANT_RE, (iso) => {
    const at = Date.parse(iso);
    if (Number.isNaN(at)) return iso;
    const clock = fmtClock(at, now);
    if (now === undefined) return clock;
    const gap = fmtDuration(Math.abs(at - now));
    return at >= now ? `${clock}, in ${gap}` : `${clock}, ${gap} ago`;
  });
}

const DURATION_RE = /^(\d+)\s*(s|sec|m|min|h|hr|hour|d|day)s?$/i;
const DURATION_UNIT_NAMES: Record<string, string> = { s: "second", m: "minute", h: "hour", d: "day" };

// "8h" -> "8 hours", "30m" -> "30 minutes", "1d" -> "1 day". Falls back to the raw token if unrecognized.
export function humanizeDurationToken(token: string): string {
  const m = token.trim().match(DURATION_RE);
  if (!m) return token;
  const num = parseInt(m[1], 10);
  const unit = DURATION_UNIT_NAMES[m[2][0].toLowerCase()];
  if (!unit) return token;
  return `${num} ${unit}${num === 1 ? "" : "s"}`;
}

// Cadence label straight from an agent_tasks record (the authoritative fields,
// not command-line args): "every 8h", "on PR comment", "one-time". Used by the
// schedule strip above the conversation; parseTriggerCadence below stays for
// rendering `cast trigger add` command cards, where only args are available.
export function describeTaskCadence(task: {
  schedule_type: "once" | "recurring" | "event";
  interval_ms?: number;
  event_filter?: { event_type: string } | null;
}): string {
  if (task.schedule_type === "recurring" && task.interval_ms) {
    return `every ${fmtDuration(task.interval_ms)}`;
  }
  if (task.schedule_type === "event") {
    // triggerEventLabel reverse-maps a raw webhook filter too, so an old
    // trigger armed on "pull_request" reads as words rather than a field name.
    return task.event_filter ? `on ${triggerEventLabel(task.event_filter)}` : "on event";
  }
  return "one-time";
}

// A schedule due for more than this without being claimed is stuck — the
// daemon normally picks work up within ~30s, so minutes of overdue means no
// eligible device is listening (daemon down, wrong machine, laptop asleep).
export const TASK_OVERDUE_MS = 2 * 60_000;

// Live state label for a schedule row: a countdown that reads as a sentence
// ("in 2h 6m"), or the state word when there's no ticking clock ("due",
// "paused", "running", "event"). Once a due task sits unclaimed past the
// overdue threshold the label says HOW stuck it is ("due 12m") — that's an
// operational signal, not a countdown. Shared by every schedule row surface
// so the wording can't drift between the dock, the rows, and the strip.
export function taskStateLabel(
  task: { status: string; run_at?: number; canceled_on_kill_at?: number },
  now: number
): string {
  if (task.status === "paused") return "paused";
  if (task.status === "running") return "running";
  if (triggerStoppedByClose(task)) return "stopped";
  if (task.status === "completed") return "done";
  if (task.status === "failed") return "failed";
  if (task.run_at === undefined) return "event";
  const ms = task.run_at - now;
  if (ms > 0) return `in ${fmtDuration(ms)}`;
  return -ms >= TASK_OVERDUE_MS ? `due ${fmtDuration(-ms)}` : "due";
}

// True when a scheduled task has sat unclaimed past the overdue threshold.
export function isTaskOverdue(
  task: { status: string; run_at?: number },
  now: number
): boolean {
  return task.status === "scheduled" && task.run_at !== undefined && now - task.run_at >= TASK_OVERDUE_MS;
}

// Extract the human-readable cadence from `cast trigger add` args. The three timing flags are
// mutually exclusive; absent all of them the task runs immediately ("now").
export function parseTriggerCadence(args: string): string | null {
  // The first positional is the prompt (usually quoted). Strip it so flag-like words inside the
  // prompt (e.g. "review --in depth") can't be mistaken for real timing flags.
  const flags = args.replace(/^\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/, "");
  const grab = (name: string) => {
    const m = flags.match(new RegExp(`(?:^|\\s)--${name}[=\\s]+("[^"]*"|'[^']*'|\\S+)`));
    return m ? m[1].replace(/^['"]|['"]$/g, "").trim() : null;
  };
  const isDuration = (v: string) => DURATION_RE.test(v);

  const every = grab("every");
  if (every && isDuration(every)) return `every ${humanizeDurationToken(every)}`;
  const on = grab("on");
  if (on) return `on ${triggerEventLabel(on)}`;
  const delay = grab("in");
  if (delay && isDuration(delay)) return `in ${humanizeDurationToken(delay)}`;
  return "now";
}
