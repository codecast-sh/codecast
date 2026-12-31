import { PRIORITY_PASS_MODEL } from '../../../../convex/convex/lib/priorityPass';
import { surfaceSources, type SurfaceMeta } from '../../surface';

export const meta: SurfaceMeta = {
  id: 'priority-pass',
  title: "The daily pass that keeps a person's list of priorities",
  route: 'call',
  model: PRIORITY_PASS_MODEL,
  sources: surfaceSources('priority-pass', 'packages/convex/convex/lib/priorityPass.ts', 'packages/convex/convex/lib/priorityPassHeld.ts', 'packages/convex/convex/lib/priorityPassText.ts', 'packages/convex/convex/lib/priorityPassParse.ts', 'packages/convex/convex/lib/anthropic.ts'),
  reps: { check: 5 },
  maxUsdPerRep: 0.15,
  // Code reads what the reply may start, touch and file. Only a freeze with a heard call has a judge (index.ts).
  criteria: null,
};
