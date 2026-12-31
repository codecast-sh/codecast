// A flow run as its change reads it, on a page that holds the run's graph (docs/architecture/changes.md CH5): the shared
// reading of the run row (packages/shared/changeLifecycle/runFacts.ts), given what only the journey and the viewer's
// store know: the station the graph's stop says to resume at, why it stopped in a person's words, who answers its card,
// and what the session it waits on asks. Pure, with relative imports only: the phone reads it too.
import { changeRunFacts, type ChangeRunFacts, type ChangeRunRow } from "@codecast/shared/changeLifecycle";
import type { Journey, JourneyViewer } from "../ship/journey";
import { journeyWhy } from "../ship/journeyWords";

/** `name`: the viewer's own, as a deploy's hold names who sends it. `ask_who`: who the session's question waits on. */
export type RunFactsViewer = JourneyViewer & { name?: string | null; ask_who?: string | null };

export function runFactsOf(journey: Journey, run: ChangeRunRow, viewer: RunFactsViewer | null = null): ChangeRunFacts | null {
  const n = journey.now;
  const stopped = n.kind === "stopped" || n.kind === "failed" ? n : null;
  const facts = changeRunFacts(run, {
    id: viewer?.id,
    name: viewer?.name,
    decision: viewer?.decision,
    holder: viewer?.holder_name,
    ask: viewer?.ask ? { mine: viewer.ask.mine, open: viewer.ask.open, who: viewer.ask_who ?? null } : null,
    resume: stopped?.resume ?? null,
    // The journey names no target only for a Deploy that is the run's own agent.
    ...(n.kind === "deploying" && !n.targets.length && journey.personal ? { deploys_itself: true } : {}),
    why: journeyWhy(journey),
  });
  // A stop that may have landed is never one to ship again from.
  return facts && stopped?.mayHaveLanded ? { ...facts, state: "landing_unknown", stage: "land" } : facts;
}
