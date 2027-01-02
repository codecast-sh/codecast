import { CALL_MODEL } from '../../models';
import { surfaceSources, type SurfaceMeta } from '../../surface';

export const meta: SurfaceMeta = {
  id: 'message-gist',
  title: 'What a message from another session, or a trigger, says before it is opened',
  route: 'call',
  model: CALL_MODEL,
  // gistSource cuts the envelope and the trigger boilerplate, so the parsers behind it shape the prompt.
  sources: surfaceSources(
    'message-gist',
    'packages/convex/convex/lib/messageGist.ts',
    'packages/convex/convex/lib/anthropic.ts',
    'packages/shared/contracts/messageGist.ts',
    'packages/shared/contracts/triggerLifecycle.ts',
    'packages/shared/contracts/roleCard.ts',
    'packages/shared/contracts/machineMessages.ts',
  ),
  reps: { check: 5 },
  maxUsdPerRep: 0.01,
  criteria: 'a person who has not seen the message learns from its summary what it is about, what happened, and what the agent is asked to do, with nothing the message does not say',
};
