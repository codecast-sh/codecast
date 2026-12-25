import { STRONG_MODEL } from '../../models';
import { surfaceSources, type SurfaceMeta } from '../../surface';

export const meta: SurfaceMeta = {
  id: 'session-overview',
  title: 'Session overview: the story and outcome beside a conversation',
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
  maxUsdPerRep: 0.05,
  criteria:
    "a teammate who was not there learns the person's original request, every material change they made to it, and where the work stands; every statement is supported by the session, nothing asked for is told as done, and nothing is called unanswered, untested or unfinished unless the session says so",
};
