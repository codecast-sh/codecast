import { PROD_DEFAULT_MODEL } from '../../models';
import { surfaceSources, type SurfaceMeta } from '../../surface';

/** A production reader is a session on the default model. Here it reads the same brief in one call, with everything it would open given as text. */
export const meta: SurfaceMeta = {
  id: 'card-reader',
  title: 'An independent reader checks a decision card before a person sees it',
  route: 'call',
  model: PROD_DEFAULT_MODEL,
  sources: surfaceSources('card-reader', 'packages/shared/contracts/cardReaderBrief.ts'),
  reps: { check: 8 },
  maxUsdPerRep: 0.2,
  standingRuns: false,
  criteria: null,
};
