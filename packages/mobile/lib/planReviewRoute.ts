// A plan's review card (convex lib/planReview*, `cast plan review`) on the phone. Approve and Request changes are
// answered on the plan's page, where its text and notes are, and the phone has no review screen yet: its card shows
// one option, Open plan, which goes to the native plan screen. Pure: no React Native, so it is tested directly.

/** The one option a plan review card offers on the phone. */
export const PLAN_OPEN_OPTIONS = [{ label: 'Open plan', description: 'Read the plan' }];

type PlanRow = { short_id?: string } | undefined;

/** The native plan screen for a plan review card's plan: its short id when the store holds the plan, else its id. */
export function planScreenRoute(planId: string, plans: Record<string, PlanRow>): string {
  const short = plans[planId]?.short_id;
  return `/plan/${short || planId}`;
}

/** The plan a decision row asks about, or null for any other decision. */
export const planOfDecision = (row: { plan_review?: { plan_id: string } | null } | undefined): string | null => (row?.plan_review?.plan_id ? String(row.plan_review.plan_id) : null);
