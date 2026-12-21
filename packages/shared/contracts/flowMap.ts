// The flow map (the Flows page's Signals and Flows stages): every source of a
// team's problems, where its problems go, and where they stand. One shape for
// the server's flowMap.forTeam and the web page that draws it, and the pure
// readings both share: a problem's outcome, a source's state and its normal
// day. Pure.

import { runEnd, type AnsweredGate, type LineRunStations } from "./lineRunEnd";
import { readyWithGoal } from "./goalsBrief";
import type { FlowFunnel } from "./lineFunnel";
import type { FlowBacklog, SourceCoverage } from "./lineVolume";

export const FLOW_MAP_DAYS = 14;
/** How far back a source's problems count toward its outcomes. */
export const FLOW_MAP_OUTCOME_DAYS = 30;
/** How far back a problem that ran off the live flow counts as an escape. */
export const FLOW_MAP_ESCAPE_DAYS = 7;
export const DAY_MS = 86_400_000;
/** A live run unchanged this long is stalled: 99.5% of a healthy station's runs finish inside 7.7h (Union, Oct 2026).
 *  A run waiting on a person (FlowMapStep.waiting) is never stalled. */
export const STALLED_MS = 8 * 3_600_000;

export type FlowMapGroup = "conversations" | "people" | "product" | "pipeline";
export type FlowMapState = "flowing" | "quiet" | "stopped";
export type FlowMapOutcome = "queued" | "notReady" | "running" | "waiting" | "shipped" | "closed" | "failed" | "parked";
export type FlowMapOutcomes = Record<FlowMapOutcome, number> & { total: number };

/** A lane: one flow of the live flow's family (the spine, a variant, the judge flow). */
export type FlowMapLane = {
  /** The flow's slug. */
  key: string;
  label: string;
  workflowId: string;
  kind: "spine" | "variant" | "judge";
  /** The source keys it takes (its graph's serves=). */
  sources: string[];
  /** Its stations in graph order, with the live runs standing at each. */
  steps: FlowMapStep[];
};

/** A station and the live runs standing at it: waiting on a person (paused at a card, named by a pending blocking
 *  decision, or its task holding a wait), else running, of those stalled when unchanged for STALLED_MS. `runs` names
 *  each one counted, with where it stands (a server from before it sends none). */
export type FlowMapStep = { id: string; label: string; running: number; stalled: number; waiting: number; runs?: FlowMapStepRun[] };

/** One live run a step counts: moving (running, not stalled), stalled, or waiting on a person. */
export type FlowMapStand = "moving" | "stalled" | "waiting";
export type FlowMapStepRun = { id: string; stand: FlowMapStand };

/** What a run list narrows to: "running" counts moving and stalled together, as FlowMapStep.running does. */
export type FlowMapRunFilter = { lane?: string | null; at?: string | null; stand?: FlowMapStand | "running" | "live" | null };

/** The lane keys a filter's `lane` names: one flow of the family by slug, "live" for every one of them, "off" for the
 *  runs outside them; none names all. */
function stepsOfLane(map: Pick<FlowMap, "lanes" | "off">, lane: string | null | undefined): FlowMapStep[] {
  if (lane === "off") return map.off.steps;
  if (lane === "live") return map.lanes.flatMap((l) => l.steps);
  if (lane) return map.lanes.find((l) => l.key === lane)?.steps ?? [];
  return [...map.lanes.flatMap((l) => l.steps), ...map.off.steps];
}

const standIn = (stand: FlowMapStand, want: FlowMapRunFilter["stand"]) => !want || want === "live" || (want === "running" ? stand !== "waiting" : stand === want);

/** The live runs a flow map counts under a filter, by id: every count a Flows page shows of its runs and the run list it
 *  opens read this one walk. Null when the map names no runs (a server from before `runs`). */
export function flowMapRuns(map: Pick<FlowMap, "lanes" | "off"> | null | undefined, f: FlowMapRunFilter = {}): Array<FlowMapStepRun & { lane: string; at: string }> | null {
  if (!map) return null;
  const all = [...map.lanes.flatMap((l) => l.steps), ...map.off.steps];
  if (all.some((s) => (s.running || s.waiting) && !s.runs)) return null;
  const laneOf = new Map<FlowMapStep, string>([...map.lanes.flatMap((l) => l.steps.map((s) => [s, l.key] as const)), ...map.off.steps.map((s) => [s, "off"] as const)]);
  return stepsOfLane(map, f.lane)
    .filter((s) => !f.at || s.id === f.at)
    .flatMap((s) => (s.runs ?? []).filter((r) => standIn(r.stand, f.stand)).map((r) => ({ ...r, lane: laneOf.get(s) ?? "", at: s.id })));
}

/** How many live runs a flow map counts under a filter, from its per-step counts: equal to flowMapRuns' length. */
export function flowMapCount(map: Pick<FlowMap, "lanes" | "off"> | null | undefined, f: FlowMapRunFilter = {}): number {
  if (!map) return 0;
  const n = (s: FlowMapStep) => (!f.stand || f.stand === "live" ? s.running + s.waiting : f.stand === "running" ? s.running : f.stand === "waiting" ? s.waiting : f.stand === "stalled" ? s.stalled : s.running - s.stalled);
  return stepsOfLane(map, f.lane).filter((s) => !f.at || s.id === f.at).reduce((t, s) => t + n(s), 0);
}

/** One source of a team's problems: a finding source, or an event source's kind that files none. */
export type FlowMapSource = {
  /** A signals.source ("judge:agent-review", "sdk:union-errors"), or "<provider>:<name>:<transition>" for an event
   *  source's kind its promote list leaves out ("sdk:union-errors:job_failed", "posthog:union-posthog:metric_alert"). */
  key: string;
  label: string;
  /** What notices the problem, in one line. */
  what: string;
  group: FlowMapGroup;
  state: FlowMapState;
  lastAt: number | null;
  /** The last 24 hours. */
  today: number;
  /** A normal day: the median of the days in the window that had any. */
  normal: number;
  /** FLOW_MAP_DAYS daily counts, oldest first; the last is today (UTC). */
  days: number[];
  /** A lane key, "off" (its problems run outside the live flow) or "unfiled" (it files no problems). */
  route: string;
  /** Problems from it that ran a flow outside the live flow's family in FLOW_MAP_ESCAPE_DAYS. */
  escapes: number;
  /** Problems it opened in FLOW_MAP_OUTCOME_DAYS, by where they stand now. */
  outcomes: FlowMapOutcomes;
  /** Open event groups (or watches in alert) that never became a problem. */
  unfiled: number;
  /** What the row opens. */
  opens: { eventSourceId?: string; judgeIds?: string[]; finderId?: string; metricWatchIds?: string[] };
};

export type FlowMap = {
  workspace: string;
  /** When the rollup behind the counts was written; null before its first pass. */
  rolledAt: number | null;
  liveFlow: {
    id: string;
    workflowId: string;
    label: string;
    on: boolean;
    hold: { why: string; until: number; by: string; at: number } | null;
    /** Hands per day; null for no cap. */
    cap: number | null;
    handsToday: number;
    running: number;
    stalled: number;
    queued: number;
    finishedToday: number;
  } | null;
  lanes: FlowMapLane[];
  /** The workspace's live problem runs on flows outside the family (a person's plain line), by the station they stand at. */
  off: { running: number; stalled: number; steps: FlowMapStep[] };
  sources: FlowMapSource[];
  /** The fixes in production over FLOW_MAP_DAYS (shippedFixes), regressed first: header.watching and header.regressed count it. */
  shipped: FlowMapShipped[];
  /** How far the problems opened in each window got through the live flow (lineFunnel.ts); null before a rollup wrote one. */
  funnel?: FlowFunnel | null;
  /** Every open problem by where it stands, and the window's days (lineVolume.ts); null before a rollup wrote one. */
  backlog?: FlowBacklog | null;
  /** The backlog's projects by id: their names, and whether a lead owns them. */
  backlogProjects?: Record<string, { title: string; ref: string | null }>;
  /** Per event source and kind, arrived against read (lineVolume.ts), named by its source. */
  coverage?: Array<SourceCoverage & { label: string; provider: string }> | null;
  header: {
    problemsOpen: number;
    problemsScored: number;
    /** Blocking decisions on the team's runs: the viewer's, and everyone else's. */
    decisionsForYou: number;
    decisionsForTeam: number;
    /** Of `shipped`: under watch now, and come back. */
    watching: number;
    regressed: number;
  };
};

/** A fix in production: under watch, verified (its watch ended quiet), or regressed (its problem came back after the fix,
 *  during its watch or after a dissolve's fix; the finding that reopened it is `reopenedBy`). */
export type FlowMapShippedState = "regressed" | "watching" | "verified";
export type FlowMapShipped = {
  taskId: string;
  ref: string | null;
  title: string;
  state: FlowMapShippedState;
  /** When it closed as shipped, where the task still says. */
  shippedAt: number | null;
  /** When its watch ends or ended. */
  until: number | null;
  reopenedAt: number | null;
  reopenedBy: { source: string; title: string; ref: string | null } | null;
};

type ShipTask = { _id: string; short_id?: string | null; title: string; status: string; closed_at?: number | null; watch_until?: number | null; cause?: { named?: { name: string } | null } | null };

/**
 * The shipped list from a workspace's tasks with a watch ending in the window (`watched`) and the problems a finding
 * reopened in it (`reopened`, each with its task and the finding). A reopen clears the watch (convex signals
 * endWatch), so a task holding a watch_until now was shipped after its last reopen: under watch, or verified when the
 * watch is past (a quiet end). A reopened problem holding none is regressed.
 */
export function shippedFixes(o: {
  watched: ReadonlyArray<ShipTask>;
  reopened: ReadonlyArray<{ task: ShipTask; at: number; by: { source: string; title: string; ref: string | null } | null }>;
  now: number;
}): FlowMapShipped[] {
  const name = (t: ShipTask) => t.cause?.named?.name ?? t.title;
  const rows = new Map<string, FlowMapShipped>();
  for (const t of o.watched) {
    if (typeof t.watch_until !== "number") continue;
    const watching = t.watch_until > o.now;
    if (!watching && t.status !== "done") continue;
    rows.set(t._id, { taskId: t._id, ref: t.short_id ?? null, title: name(t), state: watching ? "watching" : "verified", shippedAt: t.closed_at ?? null, until: t.watch_until, reopenedAt: null, reopenedBy: null });
  }
  for (const r of o.reopened) {
    // Shipped again after it came back: its new watch is what stands now.
    if (rows.has(r.task._id)) continue;
    rows.set(r.task._id, { taskId: r.task._id, ref: r.task.short_id ?? null, title: name(r.task), state: "regressed", shippedAt: r.task.closed_at ?? null, until: null, reopenedAt: r.at, reopenedBy: r.by });
  }
  const rank: Record<FlowMapShippedState, number> = { regressed: 0, watching: 1, verified: 2 };
  return [...rows.values()].sort((a, b) => rank[a.state] - rank[b.state]
    || (a.state === "regressed" ? (b.reopenedAt ?? 0) - (a.reopenedAt ?? 0) : a.state === "watching" ? (a.until ?? 0) - (b.until ?? 0) : (b.until ?? 0) - (a.until ?? 0)));
}

type WatchedTask = { status: string; watch_until?: number | null; resolved_at?: number | null; closed_at?: number | null };

/** When a closed cause's watch ended quiet (LE12), or null: swept, it carries resolved_at (stamped at the quiet end,
 *  its watch_until cleared; a close after it is a later ship of a reopened cause); not swept yet, it still holds its
 *  past watch_until. The one rule /line, the map, a trace and the Volume chart read "held" by. */
export function quietWatchEnd(t: WatchedTask, now: number): number | null {
  if ((t.status !== "done" && t.status !== "dropped") || (typeof t.watch_until === "number" && t.watch_until > now)) return null;
  if (typeof t.resolved_at === "number" && t.resolved_at >= (t.closed_at ?? 0)) return t.resolved_at;
  return typeof t.watch_until === "number" ? t.watch_until : null;
}

/** A station as a person reads it when its graph names no label: "plan_gate" is "Plan gate", and a segment's station
 *  ("decide__decide") is named by its own part. */
export function stationWords(id: string): string {
  const own = id.split("__").pop() || id;
  const words = own.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : id;
}

export const emptyOutcomes = (): FlowMapOutcomes => ({ queued: 0, notReady: 0, running: 0, waiting: 0, shipped: 0, closed: 0, failed: 0, parked: 0, total: 0 });

// ── a problem's outcome ─────────────────────────────────────────────────────

export type OutcomeTask = { status: string; readiness?: string | null; goal_ref?: string | null; workflow_run_id?: string | null; waiting_since?: number | null; cause?: { merged_into?: unknown } | null };
export type OutcomeRun = ({ status: string } & LineRunStations & AnsweredGate) | null | undefined;

/** The end a run reached (lineRunEnd.runEnd), as an outcome. */
function runEndKind(run: OutcomeRun): "shipped" | "closed" | "parked" | null {
  const end = run ? runEnd(run) : null;
  return !end ? null : end.kind === "shipped" ? "shipped" : end.kind === "parked" ? "parked" : "closed";
}

const failedAt = (run: OutcomeRun) => (run?.node_statuses ?? []).some((n) => n.node_id.startsWith("failed_at_") && n.status === "completed");

/** Where a problem stands, from its task and its newest run; null for one merged into another problem (it counts there). */
export function problemOutcome(task: OutcomeTask, run: OutcomeRun): FlowMapOutcome | null {
  if (task.cause?.merged_into) return null;
  if (run && (run.status === "running" || run.status === "pending")) return "running";
  if ((run && run.status === "paused") || task.waiting_since) return "waiting";
  const end = runEndKind(run);
  if (end === "shipped") return "shipped";
  if (task.status === "dropped" || task.status === "done") return "closed";
  if (run && (run.status === "failed" || failedAt(run))) return "failed";
  if (end) return end;
  if (task.status === "in_review") return "waiting";
  if (task.status === "in_progress") return "running";
  if (!task.workflow_run_id) return readyWithGoal(task) ? "queued" : "notReady";
  return "failed";
}

// ── a source's day and state ────────────────────────────────────────────────

export const utcDayKey = (at: number) => new Date(at).toISOString().slice(0, 10);

/** The FLOW_MAP_DAYS day keys ending today, oldest first. */
export function windowDays(now: number, n = FLOW_MAP_DAYS): string[] {
  return Array.from({ length: n }, (_, i) => utcDayKey(now - (n - 1 - i) * DAY_MS));
}

/** A normal day: the median of the days that had any, so a source that reports in batches is measured by its batches. */
export function normalDay(days: ReadonlyArray<number>): number {
  const active = days.filter((d) => d > 0).sort((a, b) => a - b);
  if (!active.length) return 0;
  const mid = active.length >> 1;
  return active.length % 2 ? active[mid] : Math.round((active[mid - 1] + active[mid]) / 2);
}

/**
 * Flowing, quiet or stopped. Quiet: nothing for longer than twice its usual
 * gap between active days, and at least a day. Stopped: nothing in the whole
 * window, or its event source says it is erroring or paused.
 */
export function sourceState(o: { lastAt: number | null; days: ReadonlyArray<number>; now: number; broken?: boolean }): FlowMapState {
  if (o.broken || !o.lastAt || o.now - o.lastAt > o.days.length * DAY_MS) return "stopped";
  const active = o.days.flatMap((d, i) => (d > 0 ? [i] : []));
  const gaps = active.slice(1).map((d, i) => d - active[i]).sort((a, b) => a - b);
  // The lower median: a source that came daily and then in one long gap is judged by its daily rhythm.
  const usual = gaps.length ? gaps[(gaps.length - 1) >> 1] : 1;
  return o.now - o.lastAt > Math.max(1, 2 * usual) * DAY_MS ? "quiet" : "flowing";
}
