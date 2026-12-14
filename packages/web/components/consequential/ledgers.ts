// The reviews of the app's other consequential switches and acts, as data
// (ConsequentialSwitch SwitchLedger). Each is built from what its surface has
// on hand, and every row is a label and a value a glance takes in.
import type { SwitchLedger } from "./ConsequentialSwitch";
export { openAccountLedger } from "./accountLedgers";
import { MERGES_NEVER, RUNNING_ROW, STOP, costFigure, dayCostFigure, listRow, dayLimitFigure, plural, priceRow, startingRow, usd, type RunCost } from "./lineStartLedger";

const compact = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const areaOf = (projects: string[]) => (projects.length === 0 ? "No projects set" : projects.length <= 2 ? projects.join(", ") : `${projects.length} projects`);

/** A role's own switch (shared/contracts/roleAutonomy): it starts work and answers decisions in its area. */
export function roleAutonomyLedger(r: { name: string; handle: string; caps: { hands_per_day?: number | null; wakes_per_day?: number | null; tokens_per_day?: number | null }; usedToday?: number | null; projects: string[]; merges: boolean; cost?: RunCost | null }): SwitchLedger {
  // A role with no daily cap of its own has none: the review says so rather than show a default.
  const n = r.caps.hands_per_day ?? null;
  return {
    name: "Start work and decide",
    subject: `${r.name} · @${r.handle}`,
    hands: { its: ["Approach", "Next step", "What to start"], yours: ["Approving fixes", r.merges ? "Limits" : "Merge, deploy", "Switching it off"] },
    figures: [
      n != null ? dayLimitFigure(n) : { value: "∞", label: "a day, no limit", tone: "warn" },
      { value: String(r.usedToday ?? 0), label: "used today" },
      ...(n != null ? [dayCostFigure(r.cost, n)] : r.cost ? [costFigure(r.cost, 1, "a session")] : []),
    ],
    rows: [
      { k: "Area", v: areaOf(r.projects) },
      { k: "Runs on", v: "Its machine · repo, shell" },
      r.merges ? { k: "Merges", v: "On its own", tone: "warn" } : { k: "Merges", v: MERGES_NEVER, tone: "ok" },
      { k: "Tokens", v: r.caps.tokens_per_day != null ? `${compact(r.caps.tokens_per_day)} a day, max` : "No limit", ...(r.caps.tokens_per_day == null ? { tone: "warn" as const } : {}) },
      priceRow(r.cost),
      RUNNING_ROW,
    ],
    stop: STOP,
    confirm: "Let it decide",
  };
}

/** A line's merge step, turned back on under the limit it already has. */
export function mergeStepLedger(r: { name: string; limit: number | null; used: number }): SwitchLedger {
  return {
    name: "Merge step",
    subject: r.name,
    figures: r.limit === null ? [{ value: "∞", label: "merges a day", tone: "warn" }] : [{ value: String(r.limit), label: "merges a day, max", tone: "warn" }, { value: String(r.used), label: "today" }],
    rows: [
      { k: "Merges", v: "Approved branches", tone: "warn" },
      { k: "Into", v: "Default branch" },
      { k: "When", v: "Checks pass" },
      { k: "To undo", v: "Revert PR" },
    ],
    stop: "Switch off",
    confirm: "Turn on merging",
  };
}

/** The merge step's mode (regret.md R7): merge while the measured regret-free rate holds a bar, or on the daily count alone. */
export function mergeRateLedger(r: { name: string; to: "rate" | "count"; bar: number; min: number; rate: number | null; settled: number; limit: number | null; windowDays: number }): SwitchLedger {
  const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
  const holds = r.rate !== null && r.settled >= r.min && r.rate >= r.bar;
  return r.to === "rate" ? {
    name: "Merge on the rate",
    subject: r.name,
    shift: ["Count", "Rate"],
    figures: [
      { value: pct(r.bar), label: "bar", tone: "warn" },
      { value: pct(r.rate), label: "now", ...(holds ? {} : { tone: "warn" as const }) },
      { value: `${r.settled}/${r.min}`, label: "finished, min" },
    ],
    rows: [
      { k: "Merges", v: holds ? "While the rate holds" : "Paused until it holds", tone: holds ? "warn" : "ok" },
      { k: "Rate", v: `No fix in ${r.windowDays} days after live` },
      { k: "Daily limit", v: r.limit === null ? "None" : `${r.limit} a day`, ...(r.limit === null ? { tone: "warn" as const } : {}) },
      { k: "To undo", v: "Back to Count" },
    ],
    confirm: "Merge on the rate",
    keep: "Keep the count",
  } : {
    name: "Merge on the count",
    subject: r.name,
    shift: ["Rate", "Count"],
    figures: [{ value: r.limit === null ? "∞" : String(r.limit), label: "merges a day, max", tone: "warn" }, { value: pct(r.rate), label: "rate now" }],
    rows: [
      { k: "Merges", v: "Up to the daily limit", tone: "warn" },
      { k: "Rate", v: "Shown, not gating" },
    ],
    confirm: "Merge on the count",
    keep: "Keep the rate",
  };
}

/** An issue source that starts a session whenever an outside issue takes its label or assignee. */
export function issueSpawnLedger(r: { provider: "GitHub" | "Linear"; source: string; label?: string; assignee?: string }): SwitchLedger {
  return {
    name: "Spawn on delegation",
    subject: r.source,
    figures: [{ value: "1", label: "session per issue", tone: "warn" }, { value: "∞", label: "a day", tone: "warn" }],
    rows: [
      ...(r.label ? [{ k: "Label", v: r.label }] : []),
      ...(r.assignee ? [{ k: "Assignee", v: r.assignee }] : []),
      { k: "Who can", v: `Anyone on ${r.provider}`, tone: "warn" as const },
    ],
    stop: "Switch off",
    confirm: "Turn on spawning",
  };
}

/** An issue source that creates an outside issue for every task born in its project. */
export function issuePushLedger(r: { provider: "GitHub" | "Linear"; source: string }): SwitchLedger {
  return {
    name: `Create issues on ${r.provider}`,
    subject: r.source,
    figures: [{ value: "1", label: "issue per new task", tone: "warn" }],
    rows: [
      { k: "Sends", v: "Title · description", tone: "warn" },
      { k: "Seen by", v: `${r.source} on ${r.provider}` },
      { k: "To undo", v: `Close on ${r.provider}` },
    ],
    stop: "Switch off",
    confirm: `Send to ${r.provider}`,
  };
}

/** A session's permission prompts, switched off for the rest of the session. */
export function allowAllLedger(r: { pending: number }): SwitchLedger {
  return {
    name: "Allow all",
    subject: "This session",
    figures: [{ value: String(r.pending), label: "approved now", tone: "warn" }, { value: "0", label: "prompts after", tone: "warn" }],
    rows: [
      { k: "Asks first", v: "Never", tone: "warn" },
      { k: "Can touch", v: "Files · shell · network", tone: "warn" },
      { k: "Lasts", v: "Until the session ends" },
      { k: "Other sessions", v: "Still ask", tone: "ok" },
    ],
    stop: "Change mode in the composer",
    confirm: "Allow all",
    keep: "Not now",
  };
}

/** A member's team visibility raised to the whole conversation, for new sessions. */
export function shareInFullLedger(r: { team: string; others: number; sees: string }): SwitchLedger {
  return {
    name: "Share in full",
    subject: r.team,
    figures: [{ value: String(r.others), label: r.others === 1 ? "teammate reads" : "teammates read", tone: "warn" }],
    rows: [
      { k: "They see", v: "Whole transcripts", tone: "warn" },
      { k: "Today", v: r.sees },
      { k: "Applies to", v: "New sessions" },
      { k: "Past", v: "Unchanged", tone: "ok" },
    ],
    stop: "Settings › Sync",
    confirm: "Share in full",
    keep: "Not now",
  };
}

/** One problem's line started again from its first step. `goOn`: the run is a person's yes to a step that stopped
 *  with nowhere to go; a run cannot pick up where another stopped, so the review says the new one redoes the steps
 *  up to it before it reaches the next. */
export function startAgainLedger(r: { problem: string; project: string | null; branch?: boolean; cost?: RunCost | null; about?: string | null; goOn?: { step: string; next: string | null; proof?: string; warn?: string | null };
  /** What the last run's station said blocks it, in its words: the review leads with it, since a new run meets it again until it clears. */ hold?: string | null;
  /** A built fix sent back from review (lib/line/fixReview reviewMove): what sends it back, and that the builder reads it
   *  on the task. A new run redoes the steps before the build, then builds on the same branch. */
  sendBack?: { act: "sendback" | "rebuild"; why: string[] } | null;
  /** A step that rested its advice on one case while the problem holds more findings: the new run proves on all of them. */
  reprove?: { step: string; findings: number } | null }): SwitchLedger {
  const g = r.goOn;
  const back = r.sendBack ?? null;
  return {
    name: r.reprove ? `${r.reprove.step} again on all ${r.reprove.findings} findings (new run)` : back ? (back.act === "rebuild" ? "Rebuild on main (new run)" : "Send back to Implement (new run)") : g ? `Go on${g.next ? ` to ${g.next}` : ""} (new run)` : "Start a new run",
    subject: r.problem,
    shift: null,
    ...(r.hold ? { alert: "The last run stopped blocked" } : r.goOn?.warn ? { alert: "Its proof check will send it back" } : {}),
    figures: [
      { value: "1", label: "run starts now" },
      costFigure(r.cost, 1),
      ...(r.about ? [{ value: `~${r.about}`, label: "until it asks you" }] : []),
    ],
    rows: [
      // The block leads: a new run meets it again until it clears.
      ...(r.hold ? [{ k: "Blocked", v: r.hold, tone: "warn" as const }] : []),
      listRow(r.cost),
      ...(back ? back.why.map((w, i) => ({ k: i ? "And" : "Sends back", v: w, tone: "warn" as const })) : []),
      ...(r.project ? [{ k: "Project", v: r.project }] : []),
      r.branch ? { k: "From", v: "Its fix branch", tone: "ok" } : { k: "From", v: "main" },
      ...(g ? [{ k: "Redoes", v: `Every step through ${g.step}`, tone: "warn" as const }, ...(g.next ? [{ k: "Then", v: `${g.next}, when ${g.step} passes again` }] : [])] : []),
      ...(r.reprove ? [{ k: "Last time", v: `${r.reprove.step} read one case`, tone: "warn" as const }, { k: "Reads", v: `All ${r.reprove.findings} findings` }, { k: "Then", v: `You decide again after ${r.reprove.step}` }] : []),
      ...(back ? [{ k: "Redoes", v: "Every step through Prove", tone: "warn" as const }, { k: "Then", v: back.act === "rebuild" ? "Implement rebases its branch on main" : "Implement fixes its branch" }, { k: "The builder reads", v: "Why, on the problem" }] : []),
      // What the proof check holds the change to, and a warning when the last run left nothing it can check.
      ...(g?.proof ? [{ k: "Proof", v: g.proof }] : []),
      ...(g?.warn ? [{ k: "Last time", v: g.warn, tone: "warn" as const }] : []),
      { k: "Ends", v: "Your decision" },
      { k: "Merges", v: MERGES_NEVER, tone: "ok" },
    ],
    stop: "Stop from its page",
    confirm: "Start the run",
    keep: "Not now",
  };
}

/** A problem whose findings say nothing, kept as real anyway: the line takes it up, so a run starts now, after the
 *  problems queued ahead (`ahead`), or not at all while its line is off (`off`, the keep waits for the switch). */
export function keepRealLedger(r: { problem: string; project: string | null; empty: number; of: number; now: boolean; ahead: number | null; off: boolean; cost?: RunCost | null; about?: string | null }): SwitchLedger {
  const starts = r.off ? { value: "0", label: "start: its flow is off" } : r.now ? { value: "1", label: "run starts now" } : { value: "1", label: r.ahead ? `run, after ${r.ahead} queued` : "run, next in line" };
  return {
    name: "Keep it as a problem",
    subject: r.problem,
    shift: null,
    alert: r.empty >= r.of ? "No finding supports it" : undefined,
    figures: [
      starts,
      costFigure(r.cost, 1),
      ...(r.about ? [{ value: `~${r.about}`, label: "until it asks you" }] : []),
    ],
    rows: [
      listRow(r.cost),
      ...(r.project ? [{ k: "Project", v: r.project }] : []),
      { k: "Findings", v: `${r.empty} of ${r.of} empty`, tone: "warn" },
      { k: "From", v: "main" },
      { k: "Ends", v: "Your decision" },
      { k: "Merges", v: MERGES_NEVER, tone: "ok" },
    ],
    stop: r.off ? "Close it from its page" : "Stop from its page",
    confirm: r.off ? "Keep it" : "Keep it and start",
    keep: "Not now",
  };
}

/** Problems under one failure cause started again (line-journeys.md LJ6.7), at the line's own pace: `count` start now
 *  (the first in the heading's order, `first` by name), `rest` wait under the heading for a later press (nothing
 *  else starts a problem whose run ended), `slots` a press. `hold`: what the review leads with (the line is off, so only a press starts a run; no place is free). */
export function startTheseAgainLedger(r: { name?: string; cause: string; count: number; rest?: number; slots?: number | null; first?: string[]; projects: string[]; cost?: RunCost | null; about?: string | null; hold?: string | null }): SwitchLedger {
  const rest = r.rest ?? 0;
  return {
    name: r.name ?? (r.count + rest === 1 ? "Start it again" : "Start these again"),
    subject: r.cause,
    shift: null,
    ...(r.hold ? { alert: r.hold } : {}),
    figures: [
      { value: String(r.count), label: r.count === 1 ? "run starts now" : "runs start now", tone: r.count ? "warn" : undefined },
      ...(rest ? [{ value: String(rest), label: "wait here" }] : []),
      costFigure(r.cost, r.count, "these"),
      ...(r.about ? [{ value: `~${r.about}`, label: "each" }] : []),
    ],
    rows: [
      listRow(r.cost, r.count),
      { k: "Where", v: areaOf(r.projects) },
      // The ones that start, by the names the list gives them, in its order.
      ...startingRow(r.count, r.first ?? []),
      // Each has a run on record, so the line's own sweep passes it by, on or off: only another press starts the rest.
      ...(rest ? [{ k: "Then", v: `${rest} stay here until you press again` }] : []),
      { k: "Ends", v: "Your decision" },
      { k: "Merges", v: MERGES_NEVER, tone: "ok" },
    ],
    stop: "Stop from each run's page",
    confirm: r.count === 1 ? "Start the run" : `Start ${r.count} runs`,
    keep: "Not now",
    ...(r.count === 0 && r.hold ? { blocked: r.hold } : {}),
  };
}

/** An agent's permission mode set to skip every prompt, for every session it starts from here. */
export function agentFullAccessLedger(r: { agent: string; label: string; from: string; sandbox: boolean }): SwitchLedger {
  return {
    name: `${r.agent}: ${r.label}`,
    subject: "New sessions",
    shift: [r.from, r.label],
    figures: [{ value: "0", label: "prompts", tone: "warn" }, { value: r.sandbox ? "Yes" : "No", label: "sandbox", tone: r.sandbox ? undefined : "warn" }],
    rows: [
      { k: "Asks first", v: "Never", tone: "warn" },
      { k: "Can touch", v: r.sandbox ? "Workspace" : "All files · network", tone: r.sandbox ? undefined : "warn" },
      { k: "Applies to", v: "New sessions, every machine" },
      { k: "Running", v: "Keep their mode", tone: "ok" },
    ],
    stop: `Pick ${r.from}`,
    confirm: `Use ${r.label}`,
    keep: `Keep ${r.from}`,
  };
}

/** The person's own sessions reading every direct message they are in. */
export function sessionDmAccessLedger(): SwitchLedger {
  return {
    name: "Sessions read your DMs",
    subject: "Your sessions",
    figures: [{ value: "All", label: "your DMs", tone: "warn" }],
    rows: [
      { k: "Reads", v: "Codecast and Slack DMs", tone: "warn" },
      { k: "Lands in", v: "Each reading session's transcript", tone: "warn" },
      { k: "Applies to", v: "Your own sessions, every machine" },
      { k: "Never", v: "Workspace agent · role sessions", tone: "ok" },
    ],
    stop: "Turn off here",
    confirm: "Let them read",
  };
}

/** Every off agent feature in a group, turned on at once on one machine. */
export function featuresAllLedger(r: { group: string; machine: string; names: string[]; appliesTo?: string }): SwitchLedger {
  return {
    name: `${r.group} features`,
    subject: r.machine,
    figures: [{ value: String(r.names.length), label: "capabilities added", tone: "warn" }],
    rows: [
      { k: "Adds", v: plural(r.names.length, "feature"), list: r.names },
      { k: "Applies to", v: r.appliesTo ?? "New sessions here" },
    ],
    stop: "Each card's switch",
    confirm: `Turn on ${r.names.length}`,
  };
}

/** A paused routine set running: a recurring agent run on its schedule. */
export function routineActivateLedger(r: { title: string; every: string; applies: boolean; cost?: RunCost | null; nextAt?: number | null }): SwitchLedger {
  return {
    name: `Activate ${r.title}`,
    subject: `Every ${r.every}`,
    shift: ["Paused", "Running"],
    figures: [{ value: "1", label: `paid run every ${r.every}`, tone: "warn" }, costFigure(r.cost, 1, "a run")],
    rows: [
      listRow(r.cost),
      r.applies ? { k: "Acts", v: "Applies changes", tone: "warn" } : { k: "Acts", v: "Proposes only", tone: "ok" },
      { k: "First run", v: r.nextAt ? new Date(r.nextAt).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" }) : "Next slot" },
    ],
    stop: "Pause its trigger",
    confirm: "Activate",
    keep: "Keep paused",
  };
}

/** A money answer of a template hire raised after the hire (org-hire.md H3): the role may spend more once its machine has it. */
export function answerRaiseLedger(r: { label: string; from: number; to: number; role: string; machine?: string | null }): SwitchLedger {
  return {
    name: `Raise ${r.label}`,
    subject: r.role,
    shift: [usd(r.from), usd(r.to)],
    figures: [{ value: usd(r.to), label: r.label, tone: "warn" }, { value: `+${usd(r.to - r.from)}`, label: "more than now", tone: "warn" }],
    rows: [
      { k: "Spent by", v: r.role },
      { k: "Applies", v: r.machine ? `Next host step · ${r.machine}` : "Next host step" },
    ],
    stop: `Lower it here`,
    confirm: `Raise to ${usd(r.to)}`,
    keep: `Keep ${usd(r.from)}`,
  };
}

/** Sessions killed: some in flight, or with triggers and queued messages the
 *  kill cancels. `working` names the sessions in flight and `lost` what the
 *  kill cuts off in them (a live turn by default); `queued` counts the
 *  sessions holding queued messages; `subject` names the one session. */
export function killSessionsLedger(r: { total: number; working: string[]; lost?: string[]; triggers?: string[]; queued?: number; subject?: string }): SwitchLedger {
  const w = r.working.length;
  const triggers = r.triggers ?? [];
  const t = triggers.length;
  const q = r.queued ?? 0;
  const few = (xs: string[]) => xs.slice(0, 4).concat(xs.length > 4 ? [`+${xs.length - 4} more`] : []);
  const one = r.total === 1;
  return {
    name: one ? "Kill session" : `Kill ${r.total} sessions`,
    subject: r.subject ?? (w ? `${w} working now` : `${r.total} sessions`),
    shift: ["Running", "Ended"],
    figures: [
      ...(w ? [{ value: String(w), label: "cut off", tone: "warn" as const }] : []),
      ...(t ? [{ value: String(t), label: t === 1 ? "trigger canceled" : "triggers canceled", tone: "warn" as const }] : []),
      ...(one ? [] : [{ value: String(r.total), label: "end" }]),
    ],
    rows: [
      ...(w ? [{ k: "Working", v: plural(w, "session"), list: few(r.working), tone: "warn" as const }, { k: "Lost", v: (r.lost?.length ? r.lost : ["Unfinished turns"]).join(" · "), tone: "warn" as const }] : []),
      ...(t ? [{ k: "Triggers", v: `${plural(t, "trigger")} canceled`, list: few(triggers), tone: "warn" as const }] : []),
      ...(q ? [{ k: "Queued", v: one ? "Messages dropped" : `Dropped in ${plural(q, "session")}`, tone: "warn" as const }] : []),
      { k: "To undo", v: w ? "Restore · that work lost" : "Restore · triggers re-arm" },
    ],
    confirm: one ? "Kill it" : `Kill ${r.total}`,
    keep: w ? "Keep running" : one ? "Keep it" : "Keep them",
  };
}

/** Force stop from inside one conversation: the kill (killSession), for when Stop does not end the turn. */
export function forceStopLedger(r: { title: string; working: boolean; subagents: number }): SwitchLedger {
  return {
    name: "Force stop",
    subject: r.title,
    shift: ["Running", "Killed"],
    figures: [
      { value: r.working ? "1" : "0", label: "turn cut off", tone: r.working ? "warn" : undefined },
      { value: String(r.subagents), label: r.subagents === 1 ? "subagent ends" : "subagents end", tone: r.subagents ? "warn" : undefined },
    ],
    rows: [
      { k: "Agent", v: "Process ended" },
      { k: "Lost", v: r.working ? "This turn's unfinished work" : "Nothing in flight", tone: r.working ? "warn" : undefined },
      { k: "Triggers", v: "Canceled" },
      { k: "Conversation", v: "Kept, under Killed" },
      { k: "To undo", v: "Restore · turn lost" },
    ],
    confirm: "Force stop",
    keep: "Keep running",
  };
}

/** A session's change sent through a flow of the pool (docs/architecture/flows.md FL4): the session freezes its own
 *  edits, binds them to a task, and its machine runs each step; an agent step starts a session of its own, a check runs
 *  a command that only looks, an automatic step runs one that acts (a rebase, a ship), and a person's step is a
 *  question in their queue. */
/** Shipping a session's change through a flow: what starts, what comes back to the session, what is asked of you, where it ends. */
/**
 * `stations`: the passing path's stations by name (a fan-out's branches each count), when the caller knows them;
 * `drawn`: the confirm draws them as a lane, so no row spells them. `stops`: the stations that can end the run.
 * `from`: where the change ships from, when that is a risk worth saying (far behind main, conflicting with it).
 * `asks`: what a person is asked on every run; `asksIf`: what makes a run ask a person only on some runs (its `asks_if`),
 * or "" when that route has none.
 */
export function flowRunLedger(r: { flow: string; session: string; count?: number; stages: ReadonlyArray<{ label: string; who: string; loops: ReadonlyArray<{ label: string }> }>; asks: ReadonlyArray<string>; asksIf?: string | null; ends: ReadonlyArray<string>; stations?: ReadonlyArray<string>; stops?: ReadonlyArray<string>; drawn?: boolean; from?: string | null; approves?: ReadonlyArray<string> | null }): SwitchLedger {
  const by = (who: string) => r.stages.filter((s) => s.who === who).map((s) => s.label);
  const agents = by("agent");
  const backs = r.stages.filter((s) => s.loops.length).map((s) => s.label);
  const n = r.count ?? 1, agentRuns = agents.length * n, asks = r.asks.length * n; // one run per session shipped
  const path = r.stations ?? r.stages.map((s) => s.label);
  const word = r.stations ? ["station", "stations"] : ["stage", "stages"];
  const maybe = !asks && r.asksIf != null;
  return {
    // The library's flow is itself called Ship: it ships this change, never "through Ship".
    name: r.flow === "Ship" ? (n > 1 ? "Ship these changes" : "Ship this change") : `Ship through ${r.flow}`,
    subject: r.session,
    shift: null,
    figures: [
      { value: String(path.length), label: path.length === 1 ? word[0] : word[1] },
      ...(n > 1 ? [{ value: String(n), label: "runs start", tone: "warn" as const }] : []),
      { value: String(agentRuns), label: agentRuns === 1 ? "agent session starts" : "agent sessions start", ...(agentRuns ? { tone: "warn" as const } : {}) },
      maybe ? { value: n > 1 ? `0–${n}` : "0–1", label: "questions for you" } : { value: String(asks), label: asks === 1 ? "question for you" : "questions for you" },
    ],
    rows: [
      ...(r.from ? [{ k: "From", v: r.from, tone: "bad" as const }] : []),
      { k: "Ships", v: n > 1 ? `Each session's change, one run apiece` : "This session's change" },
      // A press approves the judged files it lists here, and only those (convex changeApprovals.ts).
      ...(r.approves?.length ? [{ k: "Approves", v: r.approves.length === 1 ? r.approves[0] : `${r.approves.length} judged files`, tone: "warn" as const, ...(r.approves.length > 1 ? { list: [...r.approves] } : {}) }] : []),
      ...(r.drawn ? [] : [{ k: r.stations ? "Stations" : "Stages", v: path.join(" → ") }]),
      ...(agents.length ? [{ k: "An agent", v: agents.join(", ") }] : []),
      ...r.asks.map((q) => ({ k: "You", v: q })),
      ...(maybe ? [{ k: "You", v: r.asksIf ? `Only if ${r.asksIf}` : "On some runs" }] : []),
      ...(backs.length ? [{ k: "Comes back", v: `${n > 1 ? "to each session" : "to the session"} at ${backs.join(", ")}` }] : []),
      ...(r.stops ? (r.stops.length ? [{ k: "Can stop", v: r.stops.join(", ") }] : [])
        : r.ends.length ? [{ k: "Can stop", v: `${r.ends.length} ways`, list: [...r.ends] }] : []),
    ],
    stop: "Stop on its card",
    confirm: "Ship",
    keep: "Not now",
  };
}

/** Joining a team machine: a Linux user of your own on a box others share, which its admin can read. */
export function teamMachineJoinLedger(r: {
  machine: string; team: string; admin: string; linuxUser: string; members: number;
  load: { cpu_pct?: number; mem_free_gb: number; mem_total_gb: number; busy: boolean } | null;
  adminOnline: boolean;
}): SwitchLedger {
  return {
    name: "Join team machine",
    subject: `${r.machine} · ${r.team}`,
    shift: null,
    figures: [
      { value: String(r.members), label: r.members === 1 ? "member" : "members" },
      ...(r.load ? [
        ...(r.load.cpu_pct !== undefined ? [{ value: `${r.load.cpu_pct}%`, label: "CPU in use", ...(r.load.busy ? { tone: "warn" as const } : {}) }] : []),
        { value: `${Math.round(r.load.mem_free_gb)} GB`, label: `free of ${r.load.mem_total_gb}` },
      ] : []),
    ],
    rows: [
      { k: "Your user", v: r.linuxUser },
      { k: "Runs as", v: "You · your Claude account" },
      { k: "Root", v: `${r.admin} (admin)`, tone: "warn" },
      { k: "Installs", v: "Your bun, cast, agent CLIs" },
      { k: "Then", v: "Claude from the team pool, or sign in" },
      ...(r.adminOnline ? [] : [{ k: "Starts", v: `When ${r.admin}'s machine is back`, tone: "warn" as const }]),
      { k: "To undo", v: "Leave · your files stay" },
    ],
    confirm: `Join as ${r.linuxUser}`,
    keep: "Cancel",
  };
}

/** Redrawing a role's icon (roleIcon.ts, roleIcons.generate): three drawings
 *  and a judge on Claude Opus, replacing the icon every viewer with characters
 *  off sees. A second round runs only when the judge rejects all three. */
export function redrawIconLedger(r: { title: string; handle: string; concept: string | null; hint: string | null }): SwitchLedger {
  return {
    name: r.concept ? "Redraw icon" : "Draw icon",
    subject: `${r.title} · @${r.handle}`,
    shift: null,
    figures: [{ value: "$0.20", label: "about, $0.40 at most" }, { value: "~30 s", label: "to draw" }],
    rows: [
      { k: "Draws", v: "3 options, Claude Opus picks one" },
      { k: "Replaces", v: r.concept ?? "The letter tile" },
      { k: "Hint", v: r.hint ?? "None" },
      { k: "Seen by", v: "Everyone with Characters off" },
      { k: "Undo", v: "Redraw again" },
    ],
    confirm: r.concept ? "Redraw" : "Draw",
    keep: "Cancel",
  };
}

/** Sharing one of your machine's skills, commands or subagents into the workspace kit. */
export function kitShareLedger(r: { name: string; kindLabel: string; kit: string; members: number; runs: "prose" | "code" | "unknown"; machine: string }): SwitchLedger {
  return {
    name: "Share",
    subject: `${r.kindLabel} · ${r.name}`,
    shift: null,
    figures: [
      { value: String(r.members), label: r.members === 1 ? "person can see it" : "people can see it" },
      r.runs === "code"
        ? { value: "Code", label: "runs on their machines", tone: "warn" as const }
        : r.runs === "prose"
          ? { value: "Text", label: "read by their agents" }
          : { value: "Scanned", label: "on upload; code asks each machine" },
    ],
    rows: [
      { k: "Into", v: r.kit },
      { k: "From", v: r.machine },
      { k: "Turned on", v: "By each person, or an admin for all" },
      { k: "Undo", v: "Remove it from the kit" },
    ],
    confirm: "Share",
    keep: "Cancel",
  };
}

/** An admin turning a kit item on for every member's machines. */
export function kitTeamLedger(r: { name: string; kit: string; members: number; runsCode: boolean }): SwitchLedger {
  return {
    name: "On for the team",
    subject: r.name,
    shift: ["Off", "Team"],
    figures: [
      { value: String(r.members), label: r.members === 1 ? "person's machines" : "people's machines" },
      { value: r.runsCode ? "Code" : "Text", label: r.runsCode ? "each machine asks first" : "installs on next sync", ...(r.runsCode ? { tone: "warn" as const } : {}) },
    ],
    rows: [
      { k: "Kit", v: r.kit },
      { k: "Members can", v: "Turn it off for themselves" },
    ],
    stop: "Switch back to Me or Off",
    confirm: "Turn on for everyone",
    keep: "Cancel",
  };
}

/** Taking an item out of the kit: it uninstalls from every machine that has it through the kit. */
export function kitRemoveLedger(r: { name: string; kit: string; members: number }): SwitchLedger {
  return {
    name: "Remove from kit",
    subject: r.name,
    shift: null,
    alert: "Uninstalls on every machine",
    figures: [{ value: String(r.members), label: r.members === 1 ? "person affected" : "people affected", tone: "warn" }],
    rows: [
      { k: "Kit", v: r.kit },
      { k: "Versions", v: "Kept; share again to restore" },
    ],
    confirm: "Remove",
    keep: "Cancel",
  };
}

/** Share out (decisions/DecisionAreas): who would get which open decisions, as convex decisionShareOut.preview reads it. */
export type ShareOutPreview = {
  moves: Array<{ decision_id: string; from: string | null; to: string; short_id?: string; question: string }>;
  to: Array<{ user_id: string; name: string; count: number }>;
  considered: number;
  unmatched: number;
};

/** Share out's review: how many move, to whom, and what stays. Pure, so it is tested without a browser. */
export function shareOutLedger(p: ShareOutPreview): SwitchLedger {
  const stays = p.considered - p.moves.length;
  return {
    name: "Share out",
    subject: `${p.considered} open decision${p.considered === 1 ? "" : "s"} with an area`,
    shift: null,
    figures: [
      { value: String(p.moves.length), label: "move", tone: p.moves.length ? "warn" : undefined },
      { value: String(p.to.length), label: p.to.length === 1 ? "person" : "people" },
      { value: String(stays), label: "stay" },
      { value: String(p.unmatched), label: "no one covers" },
    ],
    rows: [
      ...p.to.map((t) => ({ k: t.name, v: `${t.count}`, list: p.moves.filter((m) => m.to === t.user_id).map((m) => `${m.short_id ? `${m.short_id} ` : ""}${m.question}`) })),
      { k: "Each person", v: "Told once" },
      { k: "Kept as is", v: "Passed, escalated, asked by name, protected" },
    ],
    confirm: p.moves.length ? `Share out ${p.moves.length}` : "Share out",
    keep: "Cancel",
    ...(p.moves.length ? {} : { blocked: "Nothing to move" }),
  };
}

/** The choice a key rotation asks: how long the key it replaces keeps working. */
export const OLD_KEY_CHOICES = ["24h more", "Ends now"] as const;
export type OldKeyChoice = (typeof OLD_KEY_CHOICES)[number];

/**
 * Rotating a keyed source's ingest key (convex ingest.rotateKey): a new key
 * shown once, and the old one kept for a day so the product sending with it
 * can ship the new one first, or ended at once for a leaked key.
 */
export function rotateKeyLedger(r: { source: string; prefix?: string | null; events24h: number; choice: OldKeyChoice }): SwitchLedger {
  const endsNow = r.choice === "Ends now";
  return {
    name: "Rotate key",
    subject: r.source,
    shift: null,
    ...(endsNow && r.events24h > 0 ? { alert: "Sends refused until redeploy" } : {}),
    figures: [
      { value: r.events24h.toLocaleString(), label: "events in 24h", ...(endsNow && r.events24h > 0 ? { tone: "warn" as const } : {}) },
      { value: endsNow ? "Now" : "In 24h", label: "old key stops", ...(endsNow ? { tone: "warn" as const } : {}) },
    ],
    rows: [
      ...(r.prefix ? [{ k: "Old key", v: `${r.prefix}…` }] : []),
      { k: "New key", v: "Shown once" },
      { k: "Until then", v: endsNow ? "Only the new key works" : "Both keys work", ...(endsNow ? { tone: "warn" as const } : { tone: "ok" as const }) },
    ],
    pick: { k: "Old key", options: OLD_KEY_CHOICES, value: r.choice },
    confirm: "Rotate",
    keep: "Cancel",
  };
}

/** A count that may have stopped at the counter's cap: "1,000+". */
export type CappedCount = { n: number; capped?: boolean };
const capped = (c: CappedCount) => `${c.n.toLocaleString()}${c.capped ? "+" : ""}`;

/** Pausing keeps everything and stops reading; removing deletes it. The review opens on Pause, the safe choice. */
export const REMOVE_SOURCE_CHOICES = ["Pause", "Remove"] as const;
export type RemoveSourceChoice = (typeof REMOVE_SOURCE_CHOICES)[number];

/**
 * Removing a source (convex ingest.removeSource then purgeSourceRows): its
 * issues with their samples, its metric watches, replays and app call audit
 * are deleted for good. Pause is offered beside it while the source is
 * active, and the review opens on it.
 */
export function removeSourceLedger(r: {
  source: string; provider: string; issues: CappedCount; open: CappedCount; tasked: CappedCount;
  watches: CappedCount; replays: CappedCount; calls?: CappedCount; choice: RemoveSourceChoice; canPause: boolean; keyed: boolean;
  /** The provider can hold recordings (or this source holds some): false drops the replays tile and row, as the overview does. */
  holdsReplays?: boolean;
}): SwitchLedger {
  const remove = r.choice === "Remove" || !r.canPause;
  const n = capped;
  const warn = remove ? { tone: "warn" as const } : {};
  const replays = r.holdsReplays !== false;
  return {
    name: remove ? "Remove source" : "Pause source",
    subject: `${r.source} · ${r.provider}`,
    shift: remove ? null : ["Active", "Paused"],
    ...(remove ? { alert: "Deleted for good, no undo" } : {}),
    figures: [
      { value: n(r.issues), label: `issues · ${n(r.open)} open`, ...warn },
      ...(replays ? [{ value: n(r.replays), label: "replays", ...warn }] : []),
      { value: n(r.watches), label: "metric watches", ...warn },
    ],
    rows: remove
      ? [
          ...(r.calls && r.calls.n ? [{ k: "App calls", v: `${capped(r.calls)} logged, deleted`, tone: "warn" as const }] : []),
          { k: "Tasks", v: r.tasked.n ? `${capped(r.tasked)} stay, unlinked` : "None filed" },
          { k: "Timeline", v: "Past rows stay" },
          ...(r.keyed ? [{ k: "Its key", v: "Refused at once", tone: "warn" as const }] : []),
        ]
      : [
          // One row per kind kept, each with its count, so no label is two nouns cut to fit.
          { k: "Issues", v: `${n(r.issues)} kept`, tone: "ok" as const },
          ...(replays ? [{ k: "Replays", v: `${n(r.replays)} kept`, tone: "ok" as const }] : []),
          { k: "Watches", v: `${n(r.watches)} kept`, tone: "ok" as const },
          { k: "New events", v: "Refused while paused" },
          { k: "To undo", v: "Resume" },
        ],
    ...(r.canPause ? { pick: { k: "Do", options: REMOVE_SOURCE_CHOICES, value: r.choice } } : {}),
    confirm: remove ? "Remove for good" : "Pause",
    keep: "Cancel",
  };
}

/** Ending a rotated-out key before its grace window does (convex ingest.endOldKey): every send still on it is refused. */
export function endOldKeyLedger(r: { source: string; prefix?: string | null; until: number; lastAt: number | null; events: number; ago: (t: number) => string; left: string }): SwitchLedger {
  const inUse = r.events > 0;
  return {
    name: "End old key",
    subject: r.source,
    shift: null,
    ...(inUse ? { alert: "Sends refused until redeploy" } : {}),
    figures: [
      { value: r.events.toLocaleString(), label: "events on it since rotating", ...(inUse ? { tone: "warn" as const } : {}) },
      { value: r.lastAt ? r.ago(r.lastAt) : "Never", label: "last used", ...(inUse ? { tone: "warn" as const } : {}) },
    ],
    rows: [
      ...(r.prefix ? [{ k: "Old key", v: `${r.prefix}…` }] : []),
      { k: "Ends by itself", v: `in ${r.left}` },
      { k: "After this", v: "Only the new key works", tone: "warn" as const },
    ],
    confirm: "End now",
    keep: "Keep it",
  };
}

/** Sending a deploy target live: what goes out (commits, sessions, CI), from what is live now, where it runs, and how to undo it. */
export function deployTargetLedger(r: {
  target: string; repository: string; action: "deploy" | "redeploy" | "rollback";
  fromSha: string | null; toSha: string | null; commits: number; sessions: string[]; unlinked?: number; ci: string;
  runsOn: string | null; undo: string | null; blocked?: string;
}): SwitchLedger {
  const short = (s: string | null) => (s ? s.slice(0, 7) : "nothing yet");
  const verb = r.action === "rollback" ? "Roll back" : r.action === "redeploy" ? "Redeploy" : "Deploy";
  const red = r.ci === "failed";
  return {
    name: `${verb} ${r.target}`,
    subject: r.repository,
    shift: [short(r.fromSha), short(r.toSha)],
    ...(red ? { alert: "CI is red on what this sends" } : {}),
    figures: r.action === "deploy"
      ? [
        { value: String(r.commits), label: r.commits === 1 ? "commit" : "commits" },
        { value: String(r.sessions.length), label: r.sessions.length === 1 ? "session" : "sessions" },
        { value: r.ci === "passed" ? "✓" : r.ci === "failed" ? "✕" : r.ci === "running" ? "…" : "–", label: `CI ${r.ci === "none" ? "not run" : r.ci}`, ...(r.ci !== "passed" ? { tone: "warn" as const } : {}) },
      ]
      : [{ value: short(r.toSha), label: "goes back live" }],
    rows: [
      ...(r.sessions.length ? [{ k: "Carries", v: r.sessions.length === 1 ? r.sessions[0] : `${r.sessions.length} sessions`, list: r.sessions.length > 1 ? r.sessions : undefined }] : []),
      ...(r.unlinked ? [{ k: "Not from a session", v: `${r.unlinked} ${r.unlinked === 1 ? "commit" : "commits"}` }] : []),
      ...(r.runsOn ? [{ k: "Runs on", v: r.runsOn }] : []),
      { k: "Goes live", v: "For everyone on it" , tone: "warn" as const },
      { k: "To undo", v: r.undo ?? "No earlier deploy to go back to", ...(r.undo ? {} : { tone: "warn" as const }) },
    ],
    confirm: r.action === "deploy" ? `Deploy ${r.commits} ${r.commits === 1 ? "commit" : "commits"}` : verb,
    keep: "Not now",
    ...(r.blocked ? { blocked: r.blocked } : {}),
  };
}

/** Connecting an outside agent to codecast over MCP (docs/architecture/agent-mcp.md): it reads as this account. */
export function agentConnectLedger(r: { client: string; host: string; account: string; workspaces: string[]; newHost?: boolean }): SwitchLedger {
  return {
    // The host is the identity (where the grant goes); the name is the agent's own claim.
    name: `Connect ${r.host}`,
    subject: `calls itself “${r.client}”`,
    shift: null,
    ...(r.newHost ? { alert: "First time connecting this site" } : {}),
    figures: [
      { value: String(r.workspaces.length), label: r.workspaces.length === 1 ? "workspace" : "workspaces" },
      { value: "0", label: "writes" },
    ],
    rows: [
      { k: "Reads as", v: r.account },
      { k: "Reads", v: "Docs, tasks, plans, pages, session cards", list: r.workspaces, tone: "warn" },
      { k: "Never", v: "Transcripts, vault, credentials", tone: "ok" },
      { k: "Lasts", v: "Until 90 days unused" },
    ],
    stop: "Settings › Connected agents",
    confirm: "Connect",
    keep: "Cancel",
  };
}

/** Revoking a `cast` token seen reading through /mcp: it also signs that machine's cast out. */
export function castTokenRevokeLedger(r: { name: string; lastRead: string }): SwitchLedger {
  return {
    name: "Revoke token",
    subject: r.name,
    shift: null,
    figures: [{ value: r.lastRead, label: "last read over MCP" }],
    rows: [
      { k: "Ends", v: "MCP reads with it", tone: "ok" },
      { k: "Also ends", v: "cast on the machine holding it", tone: "warn" },
      { k: "To undo", v: "cast auth on that machine" },
    ],
    confirm: "Revoke",
    keep: "Keep it",
  };
}

/** Ship on a line run's change card: the flow's ship station commits, pushes and opens a pull request, and merges
 *  when the flow says so. `failing`: the card's red checks, which lead the review. */
export function cardShipLedger(r: { title: string; failing: number }): SwitchLedger {
  const alert = r.failing > 0 ? `${r.failing} ${r.failing === 1 ? "check" : "checks"} red` : undefined;
  return {
    name: "Ship",
    subject: r.title,
    shift: ["Waiting", "Shipping"],
    alert,
    figures: [],
    rows: [
      { k: "Starts", v: "The flow's ship station", list: ["Commit", "Push", "Pull request", "Merge, if the flow merges"] },
      { k: "Decision", v: "Answered Ship" },
      { k: "To undo", v: "Revert PR" },
    ],
    confirm: alert ? "Ship anyway" : "Ship",
    keep: "Not now",
  };
}

/** "Invite Scribe to every huddle" in one workspace: an agent session starts on the person's account in each huddle there. */
export function autoScribeLedger(r: { workspace: string }): SwitchLedger {
  return {
    name: "Invite Scribe to every huddle",
    subject: r.workspace,
    figures: [
      { value: "1", label: "agent a huddle", tone: "warn" },
      { value: "0", label: "presses to start", tone: "warn" },
    ],
    rows: [
      { k: "Joins", v: `Every huddle in ${r.workspace}` },
      { k: "Runs on", v: "Your account", tone: "warn" },
      { k: "Does", v: "Lays out the board" },
      { k: "Speaks", v: "Never", tone: "ok" },
      { k: "One call", v: "Scribe chip › Remove" },
    ],
    stop: "Settings › Calls › Huddles",
    confirm: "Invite to every huddle",
    keep: "Keep off",
  };
}
