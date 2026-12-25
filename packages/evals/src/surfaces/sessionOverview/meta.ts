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
    "a teammate who was not there learns what the person first asked, each change or question the person added, and where the work stands at the end; every statement is supported by the session, nothing only asked for is told as done, and nothing is called unanswered, untested or unfinished unless the session says so. The overview is at most seven short steps and one closing line, so a detail it leaves out counts against it only when the reader would misjudge the request or the outcome",
};
