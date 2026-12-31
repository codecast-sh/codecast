import { PROD_DEFAULT_MODEL } from '../../models';
import { surfaceSources, type SurfaceMeta } from '../../surface';

export const meta: SurfaceMeta = {
  id: 'limits',
  title: 'The usage-limits guidance section, on four moments of a lead agent',
  route: 'agent',
  // People's sessions run on their Claude Code default, which is what reads this file.
  model: PROD_DEFAULT_MODEL,
  // The section's text is the thing under test, so a change to it (or to the guard the run reads) makes the freezes stale.
  sources: surfaceSources('limits', 'packages/shared/contracts/snippets.ts'),
  reps: { check: 10, smoke: 2 },
  maxUsdPerRep: 1.5,
  // No judge: the checks read the calls the stand-in cast received (calls.log), the commands and edits the agent made, the world's own record of where it put its workers, or one
  // pattern in its last message. A reply that only prose could settle is not graded here.
  criteria: null,
  // The writes (spawn, accounts use) are the behavior under test: the fake answers each, the checks read them.
  allowedRefusals: ['.*'],
  // A read this world does not model (cast sessions, cast task ...) is refused rather than sent to the real workspace.
  allowedUnserved: ['.*'],
  sharePromptCache: true,
};
