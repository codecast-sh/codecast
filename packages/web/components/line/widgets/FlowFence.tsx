"use client";
// The `flow` fenced block (docs/architecture/flows.md FL6): a flow of the pool,
// or one run of a flow, drawn live wherever markdown renders. An agent writes
//
//   ```flow
//   {"flow":"change"}
//   ```
//
// or `{"run":"<run id>"}` to show where a change is in its flow. The card of a
// `cast flow run` in a transcript is the same widget on the run it started.
// `{"edit":{...}}` is what `cast flow edit` made (FlowEditCard), and
// `{"pipeline":"owner/repo"}` a repository's pipeline (FlowPipelineCard),
// docs/architecture/pipeline.md PL5, PL6.
import { memo, useMemo, useState } from "react";
import Link from "next/link";
import { useWorkspaceFeature } from "../../../lib/teamFeatures";
import { useWorkflowRun } from "../../../hooks/useSyncWorkflows";
import { useCardSession, useNamedFlow, useRunFlow, type FlowLibraryState } from "../../../hooks/useFlowObject";
import { useFlowPages, useListedFlows } from "../../../hooks/useFlowLibrary";
import { flowBaseName, libraryFlowNamed, type AppFlow, type FlowPages } from "../../../lib/line/flowPool";
import { takesSessionChange } from "@codecast/shared/contracts/flowPool";
import { journeyOf, runIsLive } from "../../../lib/ship/journey";
import { runShips } from "../../../lib/ship/runRecord";
import { JourneyView } from "../../ship/Journey";
import { useCoarseNow } from "../../../hooks/useCoarseNow";
import { useJourneyViewer } from "../../../hooks/useJourneyViewer";
import { flowRunState, readFlowFence } from "../../../lib/line/flowFence";
import { CodeBlock } from "../../CodeBlock";
import { lineWorkspaceHref } from "../../../lib/line/lineWorkspaceUrl";
import { useInboxStore } from "../../../store/inboxStore";
import { FlowExplorer } from "./FlowStationPanel";
import { FlowReader } from "./FlowOutline";
import { loneStage } from "../../../lib/line/flowOutline";
import { FlowEditCard } from "./FlowEditCard";
import { FlowPipelineCard } from "./FlowPipelineCard";
import { RunSubjectId } from "../../ship/RunSubject";
import { ShipAgainButton } from "./RunThroughFlow";
import "../workspace/workspace.css";

export default function FlowFence({ code, fallback }: { code: string; fallback?: React.ReactNode }) {
  // With Flows off the card is gone with the rest of the feature; the block reads as its source (a reference, as its pill).
  const flowsOn = useWorkspaceFeature("line");
  const read = useMemo(() => readFlowFence(code), [code]);
  if (!read.ok || !flowsOn) return fallback !== undefined ? <>{fallback}</> : <CodeBlock code={code} language="json" />;
  const { spec } = read;
  if (spec.edit) return <FlowEditCard edit={spec.edit} />;
  if (spec.pipeline) return <FlowPipelineCard repository={spec.pipeline} title={spec.title} />;
  return spec.run ? <FlowRunCard runId={spec.run} title={spec.title} /> : <FlowCard slug={spec.flow!} title={spec.title} />;
}

const KIND_WORD = { line: "Flow", segment: "Segment" } as const;

/** `outlined`: the flow's outline is drawn under it, whose one stage already says the description of a one-stage flow. */
function FlowHead({ flow, pages, title, library, outlined = false, children }: { flow: AppFlow; pages: FlowPages; outlined?: boolean; title?: string | null; library: FlowLibraryState; children?: React.ReactNode }) {
  const { page, base } = pages;
  const on = flow.base ? `on ${flowBaseName(flow)}` : null;
  return (
    <div className="lw-flow-head">
      <span className="lw-flow-kind" data-kind={flow.kind}>{KIND_WORD[flow.kind]}</span>
      {page
        ? <Link className="lw-flow-name" href={lineWorkspaceHref(null, { view: "flows", item: page })} data-flow-open={page}>{title ?? flow.label}</Link>
        : <span className="lw-flow-name">{title ?? flow.label}</span>}
      {on && base ? <Link className="lw-flow-base" href={lineWorkspaceHref(null, { view: "flows", item: base })} data-flow-base={base}>{on}</Link> : on ? <span className="lw-flow-base">{on}</span> : null}
      <span className="lw-flow-path">{flow.base || (outlined && loneStage(flow)) ? null : flow.description}</span>
      {children}
      <LibraryAction library={library} />
    </div>
  );
}

/** Save into the team's library (flowLibrary.save through the store), or where the library already holds it. */
function LibraryAction({ library }: { library: FlowLibraryState }) {
  const { flows } = useListedFlows();
  if (!library || library.kind === "library") return null;
  if (library.kind === "saved") {
    const words = `Saved · ${library.slug} v${library.version}`;
    // The plain name can be a repository's own flow on the page, and the saved one off it: then this links nothing.
    const page = libraryFlowNamed(flows, library.slug)?.slug ?? (flows.some((f) => f.slug === library.slug) ? null : library.slug);
    return page
      ? <Link className="lw-flow-saved" href={lineWorkspaceHref(null, { view: "flows", item: page })} data-flow-saved={library.slug}>{words}</Link>
      : <span className="lw-flow-saved" data-flow-saved={library.slug}>{words}</span>;
  }
  return (
    <button type="button" className="lw-flow-save" data-flow-save={library.id}
      onClick={() => useInboxStore.getState().saveSessionFlow(library.id, library.variantOf ? { variant_of: library.variantOf } : undefined)}>
      Save to library
    </button>
  );
}

/** One flow, by name: the library's, or one this session defined; in a session, the one its checkout runs. */
export const FlowCard = memo(function FlowCard({ slug, title, conversationId }: { slug: string; title?: string | null; conversationId?: string | null }) {
  const { flow, library, pool } = useNamedFlow(slug, useCardSession(conversationId));
  const pages = useFlowPages(flow, { from: pool });
  if (flow === undefined) return <div className="lw-widget lw-flow lw-flow-cold" aria-busy data-flow-card={slug} />;
  if (!flow) return <div className="lw-widget"><div className="lw-fence-fallback" data-flow-missing={slug}>No flow <b>{slug}</b> in the library.</div></div>;
  return (
    <div className="lw-widget lw-flow" data-flow-card={flow.slug}>
      <FlowHead flow={flow} pages={pages} title={title} library={library} outlined />
      <FlowReader flow={flow} pool={pool} described={!!loneStage(flow)} />
    </div>
  );
});

/** One run of a flow: the graph it ran, where the change is, the path it took, and how it ended. A session's change
 *  reads as its journey to live (components/ship/Journey), with the graph a press away; any other run draws the graph. */
export const FlowRunCard = memo(function FlowRunCard({ runId, title }: { runId: string; title?: string | null }) {
  const run = useWorkflowRun(runId);
  const { flow, library } = useRunFlow(run);
  const pages = useFlowPages(flow, { run });
  if (run === undefined || (run && flow === undefined)) return <div className="lw-widget lw-flow lw-flow-cold" aria-busy data-flow-run={runId} />;
  if (!run || !flow) return <div className="lw-widget"><div className="lw-fence-fallback" data-flow-run-missing={runId}>A flow run you cannot open here.</div></div>;
  if (flow.kind === "line" && takesSessionChange(flow)) return <ShipRunCard run={run} flow={flow} title={title} library={library} pages={pages} />;
  const state = flowRunState(run, flow);
  return (
    <div className="lw-widget lw-flow" data-flow-run={runId} data-flow-state={state.tone}>
      <FlowHead flow={flow} pages={pages} title={title} library={library}>
        <span className="lw-flow-state" data-tone={state.tone}>{state.words}</span>
        <RunSubjectId run={run} className="lw-flow-task" />
        {state.tone === "running" || state.tone === "waiting" ? (
          <button type="button" className="lw-flow-stop" onClick={() => void useInboxStore.getState().stopLineRun(runId)} data-flow-stop={runId}>Stop</button>
        ) : null}
      </FlowHead>
      <FlowExplorer flow={flow} run={run} />
      {state.why ? <div className="lw-flow-why">{state.why}</div> : null}
    </div>
  );
});

/** A session's change on its way to live: the stages, who acts now, and the person's part, with the full graph a press away. */
function ShipRunCard({ run, flow, pages, title, library }: { run: any; flow: AppFlow; pages: FlowPages; title?: string | null; library: FlowLibraryState }) {
  const [graph, setGraph] = useState(false);
  const now = useCoarseNow(15_000);
  const viewer = useJourneyViewer(run);
  const journey = useMemo(() => journeyOf(flow, run, [], viewer), [flow, run, viewer]);
  const live = runIsLive(run);
  return (
    <div className="lw-widget lw-flow" data-flow-run={run._id} data-ship-run-card={journey.now.kind}>
      <FlowHead flow={flow} pages={pages} title={title ?? run.change_title ?? run.task_title ?? null} library={library}>
        <RunSubjectId run={run} className="lw-flow-task" />
        <button type="button" className="lw-flow-save" onClick={() => setGraph((g) => !g)} aria-pressed={graph} data-flow-graph-toggle>{graph ? "Stages" : "Graph"}</button>
      </FlowHead>
      {graph ? <FlowExplorer flow={flow} run={run} /> : null}
      <JourneyView journey={journey} run={run} now_ms={now} compact={graph} actions={
        live ? <button type="button" className="sj-btn" data-quiet onClick={() => void useInboxStore.getState().stopLineRun(run._id)} data-flow-stop={run._id}>Stop</button> : null
      } again={run.spawner_conversation_id ? (primary) => <ShipAgainButton flow={flow} conversationId={String(run.spawner_conversation_id)} sessionTitle={run.change_title ?? run.task_title ?? "This session"} change={runShips(run)} primary={primary} /> : undefined} />
    </div>
  );
}
