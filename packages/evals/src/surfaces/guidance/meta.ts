import { PROD_DEFAULT_MODEL } from '../../models';
import { surfaceSources, type SurfaceMeta } from '../../surface';

export const meta: SurfaceMeta = {
  id: 'guidance',
  title: 'The codecast guidance an install writes into CLAUDE.md',
  route: 'agent',
  // People's sessions run on their Claude Code default, which is what reads this file.
  model: PROD_DEFAULT_MODEL,
  sources: surfaceSources('guidance', 'packages/shared/contracts/snippets.ts', 'packages/shared/contracts/messagingPolicy.ts', 'packages/shared/contracts/orgWhere.ts', 'packages/convex/convex/lib/prioritiesContextText.ts', 'packages/shared/contracts/prioritySessionBrief.ts', 'packages/shared/contracts/cleanChat.ts'),
  reps: { check: 8, smoke: 3 },
  maxUsdPerRep: 1.5,
  // No judge: the checks read the agent's first decisive tool call, and that is the whole signal.
  criteria: null,
  // The writes are the behavior under test: the guard refuses and records each, and the checks read them.
  allowedRefusals: ['.*'],
  // A read a fixture's served world does not hold is refused rather than sent to the real workspace.
  allowedUnserved: ['.*'],
  // Most of a rep's cost was writing its seeded transcript into the prompt cache; reps after the first now read it.
  sharePromptCache: true,
};
