// The run that speaks for a change, read as its own page reads it (docs/architecture/changes.md CH5, CH12): its whole
// row, its flow and who is looking, so /changes/chg-N and the run's page never say two things of one run. Until the run
// and its graph are read, and for a reader who may not have them, the change's own copy of the row speaks.
import { useMemo } from "react";
import { changeRunFacts, type ChangeRunFacts, type ChangeRunReader, type ChangeRunRow } from "@codecast/shared/changeLifecycle";
import type { CodeChangePull, CodeChangeRun } from "@codecast/shared/contracts/codeChange";
import { attemptsOf, seen } from "../lib/changes/page";
import type { CodeChangeView, SpokenRun } from "../lib/changes/record";
import { runFactsOf } from "../lib/changes/runFacts";
import { meantSteps } from "../lib/changes/steps";
import { runPath, type ReportPhase, type ReportRun } from "../lib/line/runReport";
import type { AppFlow } from "../lib/line/flowPool";
import { changeJourney, shipsChange } from "../lib/ship/changePage";
import { askStopWhy, stopWhy } from "../lib/ship/journeyWords";
import { resumeAtStop, type ResumeAt } from "../lib/ship/resumeAt";
import type { SessionAsk } from "../lib/ship/sessionAsk";
import { reachTargets } from "../lib/ship/sessionShip";
import { useChangeReader } from "./useCodeChanges";
import { useRunFlow } from "./useFlowObject";
import { useJourneyViewer } from "./useJourneyViewer";
import { useRunWorkflow, useWorkflowRun } from "./useSyncWorkflows";

export type ChangeRunRead = {
  run: CodeChangeRun | null;
  /** What the run's graph and this viewer's store say of it, for the change's lifecycle. */
  spoken: SpokenRun | null;
  /** What the change's own copy of the row leaves out: who the session it waits on asks, and why it stopped. */
  said: Pick<ChangeRunReader, "ask" | "why">;
  /** This reader started it. */
  mine: boolean;
  /** The flow it went through, once known: Ship again takes the same one. */
  flow: AppFlow | null;
  /** The station its stop names to go on from. */
  resume: ResumeAt | null;
  /** Its stations that mean something to a person (lib/changes/steps), in the order they ran. */
  steps: ReportPhase["steps"];
  /** What the session its run waits on asked a person (`cast decide`): a card no record of the change names. */
  ask: SessionAsk | null;
};

/** The ends whose reason is the run's own words, and nowhere else on the change. */
const SAYS_WHY: ReadonlySet<ChangeRunFacts["state"]> = new Set(["stopped", "landing_unknown", "handed", "deploy_failed"]);
/** Why a run ended, in words a person reads, where its facts do not say. */
function whyOf(row: ChangeRunRow | null): string | null {
  const facts = changeRunFacts(row);
  return facts && !facts.why && SAYS_WHY.has(facts.state) ? askStopWhy(row?.fail_reason) ?? stopWhy(row?.fail_reason) : null;
}

export function useChangeRun(change: CodeChangeView | undefined): ChangeRunRead {
  const run = useMemo(() => (change ? attemptsOf(change).speaks : null), [change]);
  const row = useWorkflowRun(run?._id) ?? null;
  const { flow } = useRunFlow(row);
  const workflow = useRunWorkflow(row);
  // The change's own copy says as much of a wait or a card, so an ask shows before the run's row is read.
  const viewer = useJourneyViewer(row ?? (run as Parameters<typeof useJourneyViewer>[0]));
  const reader = useChangeReader();
  const reach = change?.reach;
  const pr = change?.pr;
  const spoken = useMemo<SpokenRun | null>(() => {
    if (!row || !flow || !shipsChange(flow)) return null;
    const pull = seen<CodeChangePull>(pr);
    const journey = changeJourney(flow, row, reachTargets(reach), viewer, { pr: pull ? { merged: pull.state === "merged", merge_sha: pull.merge_commit_sha ?? null } : null });
    const facts = runFactsOf(journey, row as ChangeRunRow, { ...viewer, name: reader.name });
    return { run_id: String(row._id), facts: facts && { ...facts, why: facts.why ?? whyOf(row as ChangeRunRow) } };
  }, [row, flow, reach, pr, viewer, reader.name]);
  // The change's own copy of the row says what the round's CI and reviewer found; the run's row may not hold it.
  const askOpen = viewer.ask?.open;
  const steps = useMemo(() => (run ? meantSteps(runPath({ ci_verdict: run.ci_verdict, review_verdict: run.review_verdict, ...(row ?? run) } as ReportRun, workflow, null, { askOpen }).flatMap((p) => p.steps), workflow?.nodes) : []), [row, run, workflow, askOpen]);
  const resume = useMemo<ResumeAt | null>(() => (run ? resumeAtStop({ stop_station: run.stop_station, ...(row ?? run) }, flow?.nodes, flow?.slug) : null), [row, run, flow]);
  const ask = viewer.ask ?? null;
  const said = useMemo<ChangeRunRead["said"]>(() => {
    const why = whyOf((row ?? run) as ChangeRunRow | null);
    // Left out rather than null: the change's own open card says whose turn it is where the store does not.
    return { ...(ask ? { ask: { mine: ask.mine, open: ask.open } } : {}), ...(why ? { why } : {}) };
  }, [row, run, ask]);
  const mine = !!run && run.user_id === reader.id;
  return useMemo(() => ({ run, spoken, said, mine, flow: flow ?? null, resume, steps, ask }), [run, spoken, said, mine, flow, resume, steps, ask]);
}
