import { STRONG_MODEL } from '../../models';
import { surfaceSources, type SurfaceMeta } from '../../surface';

export const meta: SurfaceMeta = {
  id: 'session-overview',
  title: 'Session overview: the story beside a conversation',
  route: 'call',
  model: STRONG_MODEL,
  // sessionOverview.ts picks the excerpts and builds and parses the request; userMessagesFilter.ts decides which rows are a person's.
  sources: surfaceSources(
    'session-overview',
    'packages/convex/convex/lib/sessionOverview.ts',
    'packages/convex/convex/lib/recordFence.ts',
    'packages/convex/convex/userMessagesFilter.ts',
    'packages/convex/convex/lib/anthropic.ts',
  ),
  reps: { check: 5 },
  // One call for the steps, then a grader that reads the whole session.
  maxUsdPerRep: 0.15,
  criteria:
    "a teammate who was not there learns the person's original request, every material change they made to it, and what the work found and changed; nothing asked for is told as done, and no step reports where the work stands or what is still open",
};
