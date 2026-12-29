import { PROD_DEFAULT_MODEL } from '../../models';
import { surfaceSources, type SurfaceMeta } from '../../surface';

/** A deadline wake is a new message in an agent's session, not a standing run. */
export const meta: SurfaceMeta = {
  id: 'card-until',
  title: 'An agent receives a decision-card deadline wake',
  route: 'agent',
  model: PROD_DEFAULT_MODEL,
  sources: surfaceSources('card-until', 'packages/convex/convex/tellPassed.ts', 'packages/cli/src/decideCommand.ts'),
  reps: { check: 8 },
  maxUsdPerRep: 0.6,
  standingRuns: false,
  criteria: null,
  // The recording guard captures these commands without sending them. The surface grades their arguments below.
  allowedRefusals: ['^decide( |$)', '^state( |$)'],
};
