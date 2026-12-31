// The inbox's "By plan" lens, split out of inboxStore. Pure grouping over the
// store's rows; inboxStore re-exports what the surfaces use.
import { derivePlanState, PLAN_MOVING_MS, PLAN_STATE_RANK, type PlanMember, type PlanStanding } from "@codecast/shared/tasks";
import { inboxEpoch, inboxSortTimeOfRow, isOrphanOrSubagent, personWorkState, type InboxBucket, type WorkState } from "@codecast/shared/contracts";
import type { InboxSession, PlanItem, SessionRoleSnapshot } from "./inboxStore";
import { byPinThenActivity, groupSessionsBy, orchestrationGroupLabelOf, sessionPlacement } from "./inboxStore";

// "By plan" lens: the sibling of groupSessionsForLabelView, keyed on the
// session's plan instead of a manual label. EVERY plan gets its own section,
// even a plan of one, because this view's whole job is to show a plan's
// sessions together. This lens is the ONLY place the inbox groups by plan; the
// status view keeps every session in its status bucket. Sessions with no plan
// fall to project groups, exactly as unlabeled sessions do in the label view.
//
// Each plan carries where it stands (shared derivePlanState), read over EVERY
// cached session bound to it, not only the ones the inbox lists: a plan's lead
// is often a role's standing session (hidden until it needs a person) or a
// thread someone stashed. A dismissed or killed session is off the plan. An
// ask counts only from a row the inbox would surface; a stashed row or a role's
// own machine turn has asked nobody, so it reads as a settled turn.
//
// A plan gets a group when the inbox lists one of its sessions, or when it is
// waiting on a person, moving or parked without one; the group opens with the
// plan's longest thread that no other thread spawned, fetched from the cache when the inbox sets it aside
// (the reports lens does the same for a role's standing session). Groups sort
// by state: waiting on a person first, the oldest wait leading, then moving,
// then parked. Plans the store holds with open work and no group come back as
// `restingPlans`, stalled or finished. The panel, keyboard order and mobile
// all call this, so they agree.
export type PlanGroup = {
  key: string;
  label: string;
  /** The plan's title alone, for a header that draws its id apart. */
  title: string;
  items: InboxSession[];
  standing: PlanStanding;
  plan: PlanItem | null;
  /** The role the lead thread works under, as the row carries it (any workspace). */
  role: SessionRoleSnapshot | null;
};
export type RestingPlan = { plan: PlanItem; state: "stalled" | "finished" };

// The bands the lens draws its groups under, in order: a plan waiting on a
// person, one with work running, one parked on a wake, and the rest.
export const PLAN_TIERS = ["needs_you", "moving", "parked", "quiet"] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];
export function planTierOf(state: PlanStanding["state"]): PlanTier {
  return state === "needs_you" || state === "moving" || state === "parked" ? state : "quiet";
}
// Waiting and moving plans start open; parked and quiet ones start folded to a
// line each, so the tiers a person acts on lead without scrolling past cards
// that need nothing. The fold is one collapsedSections key per tier: a
// "_closed" mark for the open-by-default tiers, an "_open" mark for the others.
const TIER_OPEN_BY_DEFAULT: Record<PlanTier, boolean> = { needs_you: true, moving: true, parked: false, quiet: false };
export const planTierKey = (tier: PlanTier) => `plan_tier_${tier}_${TIER_OPEN_BY_DEFAULT[tier] ? "closed" : "open"}`;
export function planTierFolded(tier: PlanTier, collapsed: Record<string, boolean>): boolean {
  return TIER_OPEN_BY_DEFAULT[tier] ? !!collapsed[planTierKey(tier)] : !collapsed[planTierKey(tier)];
}

// Placements that keep a row out of the person's view: what such a row
// "needs" asks nobody.
const QUIET_BUCKETS: ReadonlySet<InboxBucket> = new Set<InboxBucket>(["hidden", "stashed", "snoozed", "dismissed"]);
const SURFACED_PLAN_STATES: ReadonlySet<PlanStanding["state"]> = new Set(["needs_you", "moving", "parked"]);

export function groupSessionsByPlan(
  items: InboxSession[],
  opts: {
    plans?: Record<string, PlanItem>;
    placements?: ReadonlyMap<string, { bucket: InboxBucket; work_state: WorkState }>;
    /** The whole session cache, for bound sessions the inbox does not list. */
    sessions?: Record<string, InboxSession>;
    /** The plans the resting list draws from (the active workspace's); every plan by default. */
    restingFrom?: readonly PlanItem[];
    now?: number;
  } = {},
): {
  planGroups: PlanGroup[];
  projectGroups: Array<{ name: string; items: InboxSession[] }>;
  restingPlans: RestingPlan[];
} {
  const now = opts.now ?? Date.now();
  const plans = opts.plans ?? {};
  const memberOf = (sess: InboxSession): PlanMember => {
    const placed = opts.placements?.get(sess._id);
    // An open `cast decide` files the row under questions: that waits on a person too.
    let work_state: WorkState = placed?.bucket === "questions" ? "needs_input" : personWorkState(sess, placed ?? sessionPlacement(sess, now));
    const quiet = placed ? QUIET_BUCKETS.has(placed.bucket) : !!(sess.inbox_stashed_at || sess.is_anchor || sess.standing_role_id);
    if (work_state === "needs_input" && quiet) work_state = "done";
    return { id: sess._id, work_state, at: inboxSortTimeOfRow(sess, work_state, inboxEpoch(now)).at };
  };
  const { primaryGroups: listed, projectGroups } = groupSessionsBy(
    items,
    (sess) => sess.active_plan?.short_id ?? null,
    (byPlan) => Array.from(byPlan.entries()),
  );
  const listedByPlan = new Map(listed);
  const boundByPlan = new Map<string, InboxSession[]>();
  for (const sess of Object.values(opts.sessions ?? {})) {
    const key = sess.active_plan?.short_id;
    if (!key || sess.inbox_dismissed_at || sess.inbox_killed_at) continue;
    if (!boundByPlan.has(key)) boundByPlan.set(key, []);
    boundByPlan.get(key)!.push(sess);
  }
  const planGroups: PlanGroup[] = [];
  for (const key of new Set([...listedByPlan.keys(), ...boundByPlan.keys()])) {
    const shown = listedByPlan.get(key) ?? [];
    const members = new Map([...(boundByPlan.get(key) ?? []), ...shown].map((x) => [x._id, x]));
    const any = shown[0] ?? members.values().next().value!;
    const plan = plans[any.active_plan!._id] ?? null;
    const standing = derivePlanState(plan, [...members.values()].map(memberOf), now);
    if (!shown.length && !SURFACED_PLAN_STATES.has(standing.state)) continue;
    const sorted = [...members.values()].sort(byPinThenActivity);
    // The lead is the longest thread nobody else started: a worker a thread
    // spawned (or its subagent) is that thread's, however long it ran.
    const roots = sorted.filter((x) => !x.spawned_by_conversation_id && !isOrphanOrSubagent(x));
    const lead = (roots.length ? roots : sorted).reduce((a, b) => ((b.message_count ?? 0) > (a.message_count ?? 0) ? b : a));
    planGroups.push({
      key,
      label: orchestrationGroupLabelOf(any)!,
      title: plan?.title ?? any.active_plan!.title,
      items: [lead, ...shown.filter((x) => x !== lead).sort(byPinThenActivity)],
      standing,
      plan,
      role: lead.role ?? null,
    });
  }
  // Waiting plans: the oldest wait first. The rest: the latest move first.
  planGroups.sort((a, b) =>
    PLAN_STATE_RANK[a.standing.state] - PLAN_STATE_RANK[b.standing.state]
    || (a.standing.askedAt ?? 0) - (b.standing.askedAt ?? 0)
    || (b.standing.movedAt ?? 0) - (a.standing.movedAt ?? 0)
    || b.items.length - a.items.length
    || a.label.localeCompare(b.label));
  const grouped = new Set(planGroups.map((g) => g.items[0].active_plan!._id));
  const restingPlans: RestingPlan[] = [];
  for (const plan of opts.restingFrom ?? Object.values(plans)) {
    if (grouped.has(plan._id) || !plan.progress?.total) continue;
    // A plan someone touched today may have sessions this inbox does not show.
    if (now - (plan.updated_at ?? 0) < PLAN_MOVING_MS) continue;
    const { state } = derivePlanState(plan, [], now);
    if (state === "stalled" || state === "finished") restingPlans.push({ plan, state });
  }
  restingPlans.sort((a, b) => (b.plan.updated_at ?? 0) - (a.plan.updated_at ?? 0));
  return { planGroups, projectGroups, restingPlans };
}
