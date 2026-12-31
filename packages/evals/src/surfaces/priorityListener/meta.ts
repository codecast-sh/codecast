import { LISTENER_MODEL } from '../../../../convex/convex/lib/priorityListener';
import { surfaceSources, type SurfaceMeta } from '../../surface';

export const meta: SurfaceMeta = {
  id: 'priority-listener',
  title: 'What a call says about each of a person\'s priorities',
  route: 'call',
  model: LISTENER_MODEL,
  sources: surfaceSources('priority-listener', 'packages/convex/convex/lib/priorityListener.ts', 'packages/convex/convex/lib/anthropic.ts'),
  reps: { check: 5 },
  maxUsdPerRep: 0.05,
  // No judge: what the reply routes, wakes and starts is read from it by code.
  criteria: null,
};
