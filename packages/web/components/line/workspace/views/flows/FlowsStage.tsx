"use client";
// The Flows stage (doc "Signals to shipped: one pipeline"): the team's live
// flows, one switch over a family of library flows (the main flow, its
// variants, the judge flow), each source routed to one of them. Its head holds
// the switch, the load against its capacity, what is stalled and queued, and
// its hold. Under it three columns: the flows (each with its counts and the
// stations holding work), the drawn flow's map (or its steps table), and what
// the runs just did. Full view gives the map the whole stage. The queue sits
// below. A team with no live flow lands on the library; an address that names
// the steps (their view, a flow, a step or a run) draws them.
import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { BookOpen, Maximize, Minimize } from "lucide-react";
import { useFlowMapRow } from "../../../../../hooks/useFlowMap";
import { useWatchEffect } from "../../../../../hooks/useWatchEffect";
import { useMountEffect } from "../../../../../hooks/useMountEffect";
import type { LineSelectionPatch } from "../../../../../lib/line/lineWorkspaceUrl";
import { processKeyOf } from "../../../../../lib/line/lineGraphs";
import { segmentTopOf } from "@codecast/shared/contracts/flowPool";
import { LIVE_ENTRY, type LiveAtStep } from "../graph/GraphCanvas";
import { hasOpenModal } from "../../../../../shortcuts";
import { keyBelongsElsewhere } from "../../../../../shortcuts/keyOwnership";
import { KeyCap } from "../../../../KeyCap";
import { ProcessView } from "../ProcessView";
import { StepPage } from "../../step/StepPage";
import { StationDrawer } from "../../stages/LineDrawer";
import { FlowsView, LiveFlowHead, LiveFlowWork } from "./FlowsView";
import { FlowList } from "./FlowList";
import { FlowLoop } from "./FlowLoop";
import { VolumePage } from "./VolumePage";
import { useFlowLoop } from "../../../../../hooks/useFlowLoop";
import { runsAtChecks, runsLanding, runsNamed, runsOfLane, runsOfPeople } from "../../../../../lib/line/flowLoop";
import { FlowActivity, type ActivityFilter } from "./FlowActivity";
import { spineOf } from "../../../../../lib/line/flowLibrary";
import { libraryFlowNamed } from "../../../../../lib/line/flowPool";
import { useFlowLibrary, type FlowRun } from "../../../../../hooks/useFlowLibrary";
import type { LineViewProps } from "../types";
import "./flowsStage.css";

const STAGE_VIEWS = ["loop", "volume", "flows"] as const;
type StageView = (typeof STAGE_VIEWS)[number];
const STAGE_VIEW_WORDS: Record<StageView, string> = { loop: "Loop", volume: "Volume", flows: "Flows" };
const STAGE_VIEW_KEY = "codecast.flows.stageView";
/** The view this device last chose between Loop and Flows. Volume has its own address (view=volume), so it is never the kept choice. */
const readStageView = (): StageView => { try { const v = localStorage.getItem(STAGE_VIEW_KEY); return STAGE_VIEWS.find((x) => x === v && x !== "volume") ?? "loop"; } catch { return "loop"; } };

/** The whole loop, its data read only while it shows. */
function LoopPane({ space, workspace, href, select, liveKey, onRuns }: { space: string | null; workspace: LineViewProps["workspace"]; href: LineViewProps["href"]; select: LineViewProps["select"]; liveKey: string | null; onRuns: (f: ActivityFilter, lane?: string | null) => void }) {
  const { loop, rates } = useFlowLoop(space, workspace);
  return <FlowLoop loop={loop} rates={rates} href={href} select={select} liveKey={liveKey} onRuns={onRuns} />;
}

export const FlowsStage = memo(function FlowsStage(props: LineViewProps) {
  const { space, select, href, workspace, model, selection } = props;
  const { lib, live, runsOf, flows, runs: allRuns } = useFlowLibrary(space);
  const map = useFlowMapRow(space);
  const [full, setFull] = useState(false);
  // The page opens on the whole loop; the flows one by one are a press away, and the choice is kept on this device.
  const [kept, setKept] = useState<StageView>(readStageView);
  // The run list lives in the address (activity, "all" included), so a count that opens it, a filter picked in it and
  // a shared link all land on the run list, whatever view this device keeps.
  const activity = (selection.activity ?? "all") as ActivityFilter;
  const view: StageView = selection.view === "volume" ? "volume" : selection.activity ? "flows" : kept;
  const pickView = (v: StageView, to: ActivityFilter = "all", lane: string | null = null) => {
    if (v === "volume") return select({ view: "volume" });
    setKept(v);
    try { localStorage.setItem(STAGE_VIEW_KEY, v); } catch { /* private mode */ }
    const next = v === "flows" ? to : null;
    if (selection.view === "volume") select({ view: "line", mode: "map", activity: next, lane, at: null });
    else if (next !== selection.activity || lane !== selection.lane || selection.at) select({ activity: next, lane, at: null });
  };
  const setActivity = (f: ActivityFilter) => select({ activity: f });
  // A count opens the run list narrowed to what it counted: a filter, a flow of the family (lane) and a station (at).
  const showRuns = (f: ActivityFilter, lane: string | null = null) => pickView("flows", f, lane);
  const laneLabel = useMemo(() => new Map((map?.lanes ?? []).map((l) => [l.key, l.label])), [map?.lanes]);
  const byId = useMemo(() => new Map((allRuns as FlowRun[]).map((r) => [r._id, r])), [allRuns]);
  // The runs the Loop counts (flows of the library), so its landing, checks and people counts and their lists read one set.
  const libRuns = useMemo(() => [...runsOf.values()].flat(), [runsOf]);
  const landingRuns = useMemo(() => runsLanding(libRuns), [libRuns]);
  const people = useMemo(() => runsOfPeople(libRuns, flows, map), [libRuns, flows, map]);
  const narrowed = useMemo(() => {
    const lane = selection.lane, at = selection.at;
    if (!lane && !at) return null;
    const steps = lane === "off" ? map?.off.steps : map?.lanes.find((l) => l.key === lane)?.steps ?? map?.lanes.flatMap((l) => l.steps);
    const laneWords = lane === "off" ? "Outside the live flows" : lane === "live" ? "Live flows" : lane === "people" ? "A person's session" : lane === "checks" ? "At the checks" : lane ? laneLabel.get(lane) ?? lane : null;
    const atWords = at ? steps?.find((x) => x.id === at)?.label ?? (libraryFlowNamed(flows, at) ?? flows.find((f) => f.slug === at))?.label ?? at : null;
    return [laneWords, atWords].filter(Boolean).join(" · ");
  }, [selection.lane, selection.at, map, laneLabel, flows]);
  // The runs of every flow in the live family, for the activity rail, each named by its flow when the family has more than one.
  const runs = useMemo(() => {
    const keys = map?.lanes.length ? map.lanes.map((l) => l.key) : live?.flow.slug ? [live.flow.slug] : [];
    return keys.flatMap((k) => runsNamed(runsOf, k));
  }, [map?.lanes, live, runsOf]);
  const laneRuns = useMemo(() => runsOfLane(selection.lane, runs, runsOf, libRuns), [selection.lane, runs, runsOf, libRuns]);
  const atCheck = useMemo(() => runsAtChecks(libRuns, flows), [libRuns, flows]);
  // The drawn flow's live runs by station, keyed by its graph's node ids (and by label, for a station the graph names
  // under another id), so the map badges each step that holds work.
  const drawnLane = map?.lanes.find((l) => processKeyOf(l.key) === model.graphKey) ?? null;
  const liveAt = useMemo(() => {
    if (!drawnLane) return undefined;
    const byLabel = new Map(model.graph.nodes.map((n) => [model.steps[n.id]?.label ?? n.id, n.id]));
    const out = new Map<string, LiveAtStep>();
    for (const s of drawnLane.steps) {
      if (!s.running && !s.waiting) continue;
      // Runs that have not reached a step yet stand at the entry, which the map draws apart from the steps.
      // A step inside a segment (deploy__wait) stands on the segment the map draws (deploy).
      const id = s.id === LIVE_ENTRY ? LIVE_ENTRY : model.steps[s.id] ? s.id : model.steps[segmentTopOf(s.id)] ? segmentTopOf(s.id) : byLabel.get(s.label);
      if (!id) continue;
      const had = out.get(id);
      out.set(id, had ? { running: had.running + s.running, stalled: had.stalled + s.stalled, waiting: had.waiting + s.waiting } : { running: s.running, stalled: s.stalled, waiting: s.waiting });
    }
    return out;
  }, [drawnLane, model.graph.nodes, model.steps]);
  // A run is tagged with its flow only when that is not the flow drawn beside it.
  const drawnSlug = drawnLane?.key ?? null;
  const flowLabel = useCallback((r: FlowRun) => (laneLabel.size > 1 && r.workflow_slug !== drawnSlug ? laneLabel.get(r.workflow_slug ?? "") ?? null : null), [laneLabel, drawnSlug]);
  // Esc leaves full view once nothing nearer (the step drawer, a lit run, a popover) takes it.
  const drawer = !!selection.step;
  useWatchEffect(() => {
    if (!full) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || drawer || selection.run || hasOpenModal() || keyBelongsElsewhere(e.target)) return;
      e.preventDefault();
      setFull(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [full, drawer, selection.run]);
  // With no live flow the landing is the library; an address that names the steps (their view, a flow, a step or a
  // run) draws them.
  const { landing, graph, step, run } = selection;
  if (!live && selection.view === "volume" && map) return <div className="fs"><VolumePage map={map} live={null} href={href} select={select} selection={selection} now={workspace.now} /></div>;
  if (!live) return landing && !graph && !step && !run ? <FlowsView {...props} /> : <div className="fs"><div className="fs-map" data-mode={selection.mode}><ProcessView {...props} /></div></div>;
  const library: LineSelectionPatch = { view: "flows", item: null, run: null };
  const stalled = (map?.liveFlow?.stalled ?? 0) + (map?.off.stalled ?? 0);
  const drawnFigs = drawnLane ? { running: drawnLane.steps.reduce((n, x) => n + x.running, 0), waiting: drawnLane.steps.reduce((n, x) => n + x.waiting, 0), stalled: drawnLane.steps.reduce((n, x) => n + x.stalled, 0) } : null;
  const expand = (
    <>
    {full && drawnLane && drawnFigs ? (
      <span className="fs-full-name" data-flows-full-name={drawnLane.key}>
        <b>{drawnLane.label}</b>
        {(["running", "you", "stalled"] as const).map((f) => {
          const n = drawnFigs[f === "you" ? "waiting" : f];
          const to = { activity: f, lane: drawnLane.key, at: null };
          // Each opens the run list at its filter, narrowed to this flow, leaving full view for it.
          return n ? <a key={f} data-tone={f === "you" ? "you" : f === "stalled" ? "bad" : "live"} href={href(to)} onClick={(e) => { if (e.metaKey || e.ctrlKey || e.button !== 0) return; e.preventDefault(); setFull(false); select(to); }} data-flows-full-fig={f}><b className="lw-num">{n}</b> {f === "you" ? "on a person" : f}</a> : null;
        })}
      </span>
    ) : null}
    <button type="button" className="lwg-btn fs-full-btn" data-ghost="" aria-pressed={full} onClick={() => setFull(!full)} title={full ? "Back to every flow (Esc)" : "Full view"} aria-label={full ? "Exit full view" : "Full view"} data-flows-full={full ? "on" : "off"}>
      {full ? <><Minimize className="w-3.5 h-3.5" aria-hidden />Exit <KeyCap size="xs">Esc</KeyCap></> : <><Maximize className="w-3.5 h-3.5" aria-hidden /><span className="fs-full-label">Full view</span></>}
    </button>
    </>
  );
  return (
    <div className="fs" data-flows-stage={live.flow.slug ?? undefined}>
      <section className="fll-live fs-live" data-live-flow={live._id} data-on={live.on ? "" : undefined}>
        <LiveFlowHead live={live} workspace={workspace} stalled={stalled} onStalled={() => showRuns("stalled")} flows={map?.lanes.length} onOpenFlow={(slug) => select({ view: "flows", item: spineOf(lib)?.slug ?? slug, run: null })}>
          {/* The whole loop a change moves through, what moved through the line over a window, or the live flows one by one. */}
          <div className="lw-seg fs-view" role="tablist" aria-label="Show">
            {STAGE_VIEWS.map((v) => (
              <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => pickView(v)} data-flows-view={v}>{STAGE_VIEW_WORDS[v]}</button>
            ))}
          </div>
          <a className="lw-chip fs-lib" href={href(library)} onClick={(e) => { if (e.metaKey || e.ctrlKey || e.button !== 0) return; e.preventDefault(); select(library); }} data-flows-library-link><BookOpen className="w-3.5 h-3.5" aria-hidden />Library</a>
        </LiveFlowHead>
      </section>
      {view === "loop" ? <LoopPane space={space ?? null} workspace={workspace} href={href} select={select} liveKey={drawnLane ? processKeyOf(drawnLane.key) : null} onRuns={showRuns} /> : null}
      {view === "volume" && map ? <VolumePage map={map} live={live} href={href} select={select} selection={selection} now={workspace.now} /> : null}
      {view !== "flows" ? null : <>
      <div className="fs-app">
        {map ? <FlowList map={map} drawn={model.graphKey} select={select} href={href} /> : null}
        {/* In full view the map moves to the window's own layer (FullView); its place here stays, so leaving puts it back. */}
        <div className="fs-map" data-mode={selection.mode}>{full ? null : <ProcessView {...props} expand={expand} live={liveAt} />}</div>
        <FlowActivity runs={laneRuns} byId={byId} map={map} lane={selection.lane} at={selection.at} narrowed={narrowed} onWiden={() => select({ lane: null, at: null })} atCheck={atCheck} landing={landingRuns} people={people} flowLabel={flowLabel} now={workspace.now} href={href} filter={activity} onFilter={setActivity} />
      </div>
      <section className="fll-live fs-work" id="fs-queue"><LiveFlowWork live={live} workspace={workspace} href={href} /></section>
      </>}
      {full ? (
        <FullView step={selection.step && model.steps[selection.step] ? selection.step : null} model={model} select={select}
          drawer={<StepPage model={model} workspace={workspace} selection={selection} select={select} href={href} pinned={!!props.pinned} />}>
          <div className="fs-map" data-mode={selection.mode}><ProcessView {...props} expand={expand} live={liveAt} /></div>
        </FullView>
      ) : null}
    </div>
  );
});

/** Full view: the map over the whole window, on a layer of its own (a portal, since the stage's containment would hold a
 *  fixed box inside it), with the station a person opens beside it. Esc, or Exit, puts it back. */
function FullView({ step, model, select, drawer, children }: { step: string | null; model: LineViewProps["model"]; select: LineViewProps["select"]; drawer: ReactNode; children: ReactNode }) {
  // The page's own station drawer sits under this layer while it is up: marked, so it draws nothing there.
  useMountEffect(() => {
    document.documentElement.toggleAttribute("data-flows-full", true);
    return () => document.documentElement.toggleAttribute("data-flows-full", false);
  });
  if (typeof document === "undefined") return null;
  return createPortal(
    <div className="lw-widget fs-full" data-drawer={step ? "" : undefined} data-flows-full-layer="">
      {children}
      {step ? <StationDrawer key={`step:${step}`} model={model} at={step} select={select}>{drawer}</StationDrawer> : null}
    </div>,
    document.body,
  );
}
