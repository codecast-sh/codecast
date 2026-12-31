import { NARRATIVE_MODEL } from '../../models';
import { surfaceSources, type SurfaceMeta } from '../../surface';

export const meta: SurfaceMeta = {
  id: 'session-narrative',
  title: 'The overview beside a conversation: what it is about, what happened and where it stands',
  route: 'call',
  model: NARRATIVE_MODEL,
  sources: surfaceSources('session-narrative', 'packages/convex/convex/lib/sessionNarrative.ts', 'packages/convex/convex/lib/sessionNarrativeModel.ts', 'packages/convex/convex/lib/userSend.ts', 'packages/convex/convex/lib/anthropic.ts'),
  reps: { check: 5 },
  maxUsdPerRep: 0.6,
  // A rep reads a whole session on the strongest model.
  standingRuns: false,
  criteria: 'someone who has forgotten this session could carry on from the overview alone: it says what the session is about, each thing a person asked for and how that changed, what was found and decided on the way and why, what came of it, and where it stands with what is left, and every statement is true of the session (take off heavily for a false or misleading one)',
};
