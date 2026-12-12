// Priorities v2 (design doc s97cb1f047f6b8b6fyay8yxytx8jyd91): what is derived
// on read, never stored. How a priority's items sort (orderItems). Which plan
// a milestone belonged to (attributePlans) is read only by the
// priorityStepsToRefs backfill, and goes with it. Pure, so the server's list
// and every client agree.
import type { PriorityItem, PriorityItemState, PrioritySessionState } from "./priorities";

// ── Items ───────────────────────────────────────────────────────────────

const ITEM_RANK: Record<PriorityItemState, number> = { needs_you: 0, working: 1, idle: 2, delivered: 3, unstarted: 4, done: 5 };

/** A session's state as its item sorts: dormant reads idle, killed reads done. */
export function itemStateOfSession(state: PrioritySessionState): PriorityItemState {
  if (state === "killed" || state === "done") return "done";
  if (state === "dormant") return "idle";
  return state;
}

type Orderable = Pick<PriorityItem, "state" | "last_active_at"> & { kind?: PriorityItem["kind"]; created_at?: number };

/** The time an item's row shows its age from: a task's making, anything else's last activity. */
const shownAt = (i: Orderable): number => (i.kind === "task" ? i.created_at ?? i.last_active_at : i.last_active_at);

/** A priority's items in the order they show: needs you, working, idle, unstarted tasks, done; within each, the newest by the age its row shows first (shownAt). */
export function orderItems<T extends Orderable>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => ITEM_RANK[a.state] - ITEM_RANK[b.state] || shownAt(b) - shownAt(a));
}

// ── Plan attribution ─────────────────────────────────────────────────────

/** A plan this big is a program, not a milestone's plan: it shows only inside an open milestone, as "Part of". A priority's plan has no size cap: coverage alone decides it. */
export const SMALL_PLAN_MAX = 40;
const DEAD_PLAN = new Set(["abandoned", "cancelled", "canceled"]);

export type PlanFacts = { id: string; short_id: string; title: string; done: number; total: number; size: number; status?: string };

export type PlanAttribution = {
  /** Holds tasks from at least half the priority's task-bearing milestones, whatever its size: shown once, on the priority. */
  priority: PlanFacts | null;
  /** Per milestone key: its own plan (≥ half its tasks, ≤ SMALL_PLAN_MAX, not the priority's), and the big plans it is part of. */
  steps: Map<string, { plan: PlanFacts | null; part_of: PlanFacts[] }>;
};

/**
 * The design doc's rules: ignore abandoned and cancelled plans; a plan holding
 * tasks from at least half the task-bearing milestones is the priority's,
 * whatever its size (a program that touches one milestone in four is not);
 * otherwise a plan holding at least half a milestone's tasks with at most
 * SMALL_PLAN_MAX tasks is that milestone's; bigger plans are only "part of".
 * `taskPlans` is each of a milestone's tasks' plan id (null with none).
 */
export function attributePlans(
  steps: ReadonlyArray<{ key: string; taskPlans: ReadonlyArray<string | null> }>,
  planOf: (id: string) => PlanFacts | undefined,
): PlanAttribution {
  const live = (id: string | null) => {
    const p = id ? planOf(id) : undefined;
    return p && !DEAD_PLAN.has(p.status ?? "") ? p : undefined;
  };
  const small = (p: PlanFacts) => p.size <= SMALL_PLAN_MAX;
  const best = (counts: Map<string, number>, ok: (p: PlanFacts, n: number) => boolean) =>
    [...counts.entries()]
      .filter(([id, n]) => ok(planOf(id)!, n))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];

  const perStep = steps.map((s) => {
    const counts = new Map<string, number>();
    for (const id of s.taskPlans) {
      const p = live(id);
      if (p) counts.set(p.id, (counts.get(p.id) ?? 0) + 1);
    }
    return { key: s.key, tasks: s.taskPlans.length, counts };
  });
  const bearing = perStep.filter((x) => x.tasks > 0);
  const coverage = new Map<string, number>();
  for (const x of bearing) for (const id of x.counts.keys()) coverage.set(id, (coverage.get(id) ?? 0) + 1);
  const priorityId = bearing.length ? best(coverage, (_p, n) => n * 2 >= bearing.length) : undefined;

  const out = new Map<string, { plan: PlanFacts | null; part_of: PlanFacts[] }>();
  for (const x of perStep) {
    const own = best(x.counts, (p, n) => p.id !== priorityId && small(p) && n * 2 >= x.tasks);
    const part_of = [...x.counts.keys()].filter((id) => id !== priorityId).map((id) => planOf(id)!).filter((p) => !small(p));
    out.set(x.key, { plan: own ? planOf(own)! : null, part_of });
  }
  return { priority: priorityId ? planOf(priorityId)! : null, steps: out };
}
