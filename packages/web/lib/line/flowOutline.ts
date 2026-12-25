// A flow as one page a person reads top to bottom (docs/architecture/flows.md FL6): each stage on the way to the end
// with who does it, what it does and where it can send the work; a segment's steps inside it, a driver session's
// procedure as its prompt's sections; every way the run can end short of it in one list; and the rules its own words
// set. Everything is derived from the flow: the passing path and routes from flowDiagram, the words from each station's
// prompt, script and options, and a segment's purpose from its graph's description. Authors write nothing extra. Pure.
import { edgeWhen, foldFlow, segmentTopOf, SEGMENT_SEP, type FlowEdgeIn, type FlowNodeIn, type FlowStation } from "@codecast/shared/contracts/flowPool";
import { flowDiagram, hubOf, SESSION_WORDS, type DiagramStep } from "./flowDiagram";
import { edgeWords } from "./lineModel";
import { roundsOnOwnResults } from "../ship/ownRound";
import type { FlowStations, StationDetail } from "./flowStations";

/** Who does a stage: `builder` is the session the change came from (backend=subject). */
export type OutlineWho = "agent" | "builder" | "script" | "person" | "call" | "together" | "segment";
/** A way the stage sends the work on other than the next stage: back to an earlier one, or out to one off the path. */
export type OutlineRoute = { when: string; to: string; toId: string; back: boolean };
/** One section of a session's prompt: its heading and its first plain sentence. */
export type OutlineSection = { title: string; gist: string | null;
  /** The section's whole text as prose, for a reader who opens the step. */
  more: string | null };

export type OutlineStage = {
  /** The station a press opens (for a one-step segment, its step: that is where the words are). */
  id: string;
  label: string;
  who: OutlineWho;
  /** The step's kind as the diagram drew it: what its station panel opens as. */
  kind: DiagramStep["kind"];
  /** What it does, in the flow's own words; null when the flow says nothing a person could read. */
  does: string | null;
  /** A person card's options, each with what it does when its label says (`[S] Ship it :: Merge the change`). */
  options: { name: string; does: string | null }[];
  /** For a stage off the passing path: the stages whose routes reach it. */
  from: string[];
  /** A session's prompt, section by section, when it has more than one. */
  procedure: OutlineSection[];
  /** Subagents its session may start, by what each is for. */
  helpers: string[];
  routes: OutlineRoute[];
  /** Its limits in a few words each: how many rounds, how long. */
  limits: string[];
  /** A segment's steps, or a fan-out's branches. */
  inner: OutlineStage[];
};

/** A way the run ends: `stop` when it ends short (a machine stop marked so), with the stages that end it there and when. */
export type OutlineEnd = { label: string; stop: boolean; machine: boolean; from: string[]; when: string[] };
export type OutlineRule = { text: string; from: string };

export type FlowOutline = {
  stages: OutlineStage[];
  /** Stations off the passing path (a fix the builder makes, a conflict round): reached by the stages' routes. */
  aside: OutlineStage[];
  /** Another way through, when the start itself chooses (`change` run straight to main): what takes it, and its stages. */
  ways: { when: string; stages: OutlineStage[] }[];
  /** The end a passing run reaches. */
  end: string | null;
  /** Every other way the run ends. */
  ends: OutlineEnd[];
  rules: OutlineRule[];
};

type Graph = { nodes: ReadonlyArray<FlowNodeIn>; edges: ReadonlyArray<FlowEdgeIn>; own_results?: boolean; description?: string | null };

/** A flow of one stage: the flow's description is what that stage does, said whole on the stage. */
export const loneStage = (flow: Pick<Graph, "nodes" | "edges">): boolean => foldFlow(flow.nodes, flow.edges).stations.length === 1;
/** A segment's purpose by its flow's slug, from the pool: for a published flow, whose nodes carry no description. */
export type SegmentWords = (slug: string) => string | null;

/** Pure: the caller memoizes on all three inputs. */
export function flowOutline(flow: Graph, stations: FlowStations | undefined, segmentWords: SegmentWords = () => null): FlowOutline {
  return buildOutline(flow, stations ?? {}, segmentWords);
}

function buildOutline(flow: Graph, stations: FlowStations, segmentWords: SegmentWords): FlowOutline {
  const model = flowDiagram(flow);
  const folded = foldFlow(flow.nodes, flow.edges);
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const shared = sharedSentences(flow.nodes.map((n) => ({ label: n.label ?? n.id, prompt: (stations[n.id] ?? (n as StationDetail)).prompt })));
  const stationById = new Map(folded.stations.map((s) => [s.id, s]));
  const ends = new Map<string, OutlineEnd>();
  const endStations = new Set<string>();
  const detail = (id: string): StationDetail => stations[id] ?? (byId.get(id) as StationDetail | undefined) ?? {};
  const inStep = (step: string, id: string) => id === step || id.startsWith(`${step}${SEGMENT_SEP}`);
  // The diagram's steps at any depth, by id: where a segment's steps and a fan-out's branches come from.
  const stepById = new Map<string, DiagramStep>();
  const index = (ss: DiagramStep[]) => { for (const x of ss) { stepById.set(x.id, x); index(x.inner); } };
  index(model.steps);

  // The passing path at the top: a fan-out stands for its branches, and its join is where its routes leave from.
  const branchOf = new Set(folded.stations.filter((s) => s.kind === "parallel").flatMap((s) => s.next.map((n) => n.toId)));
  const joinOf = (s: FlowStation) => s.next.flatMap((n) => stationById.get(n.toId)?.next ?? []).find((x) => stationById.get(x.toId)?.kind === "join")?.toId;
  const onPath = (id: string) => stationById.has(id) && !branchOf.has(id) && stationById.get(id)!.kind !== "join";
  const passing = goesOn((folded.path ?? folded.stations.filter((s) => s.main).map((s) => s.id)).filter(onPath), flow, byId);
  // A flow run around one station (flowDiagram's hub: Union fix's Build sends the work to each stage by its outcome and
  // gets it back) reads as the path up to it, then its stages in the order it names them. When most of those stages are
  // the builder's own fixes (a landing that hands findings back), they are ways back, read under the stages.
  const joins = new Map(folded.stations.filter((s) => s.kind === "parallel").map((s) => [s.id, joinOf(s)] as const).filter((x): x is readonly [string, string] => !!x[1]));
  // A passing path that reaches a good end on its own (line's Verify, Green, Eval, Review, Ship, Watch) is the path, even
  // when its stages all route back to one station; the hub reading is for a path that stops at the hub.
  const goodEnd = (id: string) => { const n = byId.get(id); return n?.type === "exit" && !n.stop && n.segment_exit !== "stop"; };
  const lastPassing = passing[passing.length - 1];
  const leavesLast = lastPassing ? joins.get(lastPassing) ?? lastPassing : null;
  const reachesEnd = !!leavesLast && flow.edges.some((e) => segmentTopOf(e.from) === leavesLast && goodEnd(segmentTopOf(e.to)));
  const personal = roundsOnOwnResults(flow);
  const hub = reachesEnd && !personal ? null : hubOf(passing.map((id) => stationById.get(id)!), flow.edges, byId, stationById, joins, personal);
  const hubStages = hub ? hub.path.slice(hub.path.findIndex((x) => x.id === hub.id) + 1).map((x) => x.id).filter(onPath) : [];
  const builders = hubStages.filter((id) => byId.get(id)?.backend === "subject").length;
  // Of the hub's stages, one whose every way on (past the run's ends) goes back to the hub is work the hub hands out and
  // gets back (Union fix's Editor, Card asked, Deploy): it is read off the path, in the order the hub names it.
  const exitTo = (id: string) => byId.get(id)?.type === "exit";
  const handedBack = (id: string) => {
    const on = flow.edges.filter((e) => segmentTopOf(e.from) === id && !exitTo(segmentTopOf(e.to))).map((e) => segmentTopOf(e.to));
    return on.length > 0 && on.every((x) => x === hub?.id);
  };
  // Past the hub, only a stage that ends the run as it should (Union fix's Watch, then Exit) is on the path; every other
  // stage is one the hub sends work to by its outcome, read off the path in the order the hub names it.
  const endsWell = (id: string) => flow.edges.some((e) => segmentTopOf(e.from) === id && exitTo(segmentTopOf(e.to)) && !byId.get(segmentTopOf(e.to))?.stop && byId.get(segmentTopOf(e.to))?.segment_exit !== "stop");
  const hubPath = hub ? hub.path.map((x) => x.id) : [];
  const upToHub = hub ? hubPath.slice(0, hubPath.indexOf(hub.id) + 1) : [];
  const mainIds: string[] = hub && hubStages.length && builders * 2 < hubStages.length ? [...upToHub, ...hubStages.filter((id) => !handedBack(id) && endsWell(id))].filter(onPath) : [...passing];
  // As the graph does: a last step that is bookkeeping (fold), run on one way to an end the step before reaches straight
  // (the personal Ship's Left for you), is a way off that step, not the path.
  {
    const [before, lastId] = mainIds.slice(-2);
    const endsStraight = (from: string, to: string) => flow.edges.some((e) => e.from === from && e.to === to);
    if (personal && lastId && before && byId.get(lastId)?.fold && flow.edges.some((e) => e.from === before && goodEnd(e.to) && endsStraight(lastId, e.to))) mainIds.pop();
  }
  const mainAt = new Map(mainIds.map((id, i) => [id, i]));

  // A person card's edge with no option on it is only where the run goes when no option names the answer.
  const fallback = (e: FlowEdgeIn | undefined) => !!e && !e.label && byId.get(e.from)?.type === "human";
  // A segment left by its good exit with nothing to test ("Approved", out of Decide) is taken by what that exit says.
  const leftBy = (e: FlowEdgeIn) => { const at = byId.get(e.from); return !e.label && !e.condition && at?.segment_exit === "done" ? at.label?.toLowerCase() : undefined; };
  const takes = (e: FlowEdgeIn) => (fallback(e) ? "otherwise" : leftBy(e) ?? routeWords(e));
  const optionGoes = (e: FlowEdgeIn | undefined) => fallback(e) && flow.edges.some((x) => x.from === e!.from && !!x.label && segmentTopOf(x.to) === segmentTopOf(e!.to));

  /** The words for an edge between two stations of the top: its option or condition, read as a person says it. */
  const words = (from: string, to: string, raw: string | null) => {
    const e = flow.edges.find((x) => segmentTopOf(x.from) === from && segmentTopOf(x.to) === to && edgeWhen(x) === raw);
    return e ? takes(e) : raw;
  };

  // The end a passing run reaches: where the last stage goes on success, else its first end that is no stop.
  const last = mainIds.length ? stationById.get(mainIds[mainIds.length - 1])! : null;
  const leaveFrom = last ? (last.kind === "parallel" ? joinOf(last) ?? last.id : last.id) : null;
  const toEnd = leaveFrom ? flow.edges.filter((e) => segmentTopOf(e.from) === leaveFrom && byId.get(segmentTopOf(e.to))?.type === "exit" && !byId.get(segmentTopOf(e.to))?.stop) : [];
  const endEdge = toEnd.find((e) => /\boutcome\s*=\s*success\b/.test(e.condition ?? "")) ?? toEnd[0];
  const endLabel = model.end ?? (endEdge ? byId.get(segmentTopOf(endEdge.to))?.label ?? null : null);

  /** What brings a run to an end, when the end's name does not say it: the edge's own label, or its one plain test. */
  const endWhen = (e: FlowEdgeIn | undefined): string | null => {
    if (!e) return null;
    if (e.label) return plainWhen(edgeWords(e) ?? "") || null;
    const alts = (e.condition ?? "").split(/\s+or\s+/i).map((alt) => alt.split(/\s+and\s+/i).filter((c) => !/^\(?\s*outcome\s*=/.test(c)));
    // A test of several values ("failure and verify.exit_code != 2 and a check command") reads as none of them.
    if (alts.some((a) => a.length !== 1)) return null;
    const said = plainWhen(/[<>]/.test(e.condition ?? "") ? alts.map((a) => a[0]).join(" or ") : edgeWords(e) ?? "");
    // What the end's own name holds already ("Rejected" on "review rejected") is not said again.
    const name = (byId.get(segmentTopOf(e.to))?.label ?? "").toLowerCase().split(/\s+/);
    return said && !RAW.test(said) && !/\bnot check\b/.test(said) && !name.every((w) => said.toLowerCase().includes(w)) ? said : null;
  };

  const endsAt = (id: string) => {
    const outs = flow.edges.filter((e) => segmentTopOf(e.from) === id);
    return !mainAt.has(id) && outs.length > 0 && outs.every((e) => byId.get(segmentTopOf(e.to))?.type === "exit");
  };
  // Whether an exit's edge is taken every time the run stands at that exit: with what the exit itself settles (its
  // outcome, and its own name in `<exit>.json.exit`) true, nothing is left to test. An exit no such edge leaves ends
  // the run in every other case (Land's Not merged goes on only for a red CI), so it is an end as well.
  const alwaysTaken = (e: FlowEdgeIn) => {
    const at = byId.get(e.from);
    if (at?.segment_exit !== "stop" || !e.condition) return true;
    const name = e.from.slice(e.from.lastIndexOf(SEGMENT_SEP) + SEGMENT_SEP.length);
    const settled = (clause: string) => {
      const m = clause.trim().match(/^([\w.]+)\s*(!=|=)\s*(\w+)$/);
      const is = m?.[1] === "outcome" ? "failure" : m?.[1] === `${e.from}.json.exit` ? name : null;
      return !!m && is !== null && (m[3] === is) === (m[2] === "=");
    };
    return e.condition.split(/\s+or\s+/i).some((alt) => alt.split(/\s+and\s+/i).every(settled));
  };
  // An end records its stages by id: a stage's name on the page is settled last (a one-step segment's, or one two stages
  // share), and is put in then.
  const noteEnd = (toId: string, fromId: string, when: string | null, station = false) => {
    const n = byId.get(toId);
    if (station) endStations.add(toId);
    // A segment's exit its flow routes on is said by where it goes, on the segment's stage; only a final one is an end.
    // So is a step whose only way on is such an exit (Land's Does not fit main, inside Change).
    const routesOn = (id: string) => !!byId.get(id)?.segment_exit && flow.edges.some((e) => e.from === id && alwaysTaken(e));
    if (routesOn(toId) || (n?.type !== "exit" && flow.edges.some((e) => e.from === toId && alwaysTaken(e) && routesOn(e.to)))) return;
    const label = n?.label ?? toId;
    const stops = (id: string) => !!byId.get(id)?.stop || byId.get(id)?.segment_exit === "stop";
    const stop = station ? flow.edges.some((e) => segmentTopOf(e.from) === toId && stops(segmentTopOf(e.to))) || !flow.edges.some((e) => segmentTopOf(e.from) === toId && byId.get(segmentTopOf(e.to))?.label === endLabel) : stops(toId);
    const e = ends.get(label) ?? { label, stop, machine: !!n?.machine, from: [], when: [] };
    if (!e.from.includes(fromId)) e.from.push(fromId);
    if (when && when !== "otherwise" && !label.toLowerCase().includes(when.toLowerCase()) && !e.when.includes(when)) e.when.push(when);
    ends.set(label, e);
  };

  // A failure sent to the end a passing run reaches (the line's Ship, "pull request still open", into Exit) is an end of its own.
  const failsInto = (e: FlowEdgeIn | undefined) => !!e && byId.get(segmentTopOf(e.to))?.label === endLabel && /\boutcome\s*=\s*failure\b/.test(e.condition ?? "");
  const noteFailures = (id: string, fromId: string) => {
    for (const e of flow.edges) {
      if (segmentTopOf(e.from) !== id || !failsInto(e)) continue;
      const said = endWhen(e) ?? "failed";
      const label = said.charAt(0).toUpperCase() + said.slice(1);
      const end = ends.get(label) ?? { label, stop: true, machine: false, from: [], when: [] };
      if (!end.from.includes(fromId)) end.from.push(fromId);
      ends.set(label, end);
    }
  };

  /** Routes grouped by where they lead: one line per target, its conditions joined. */
  const addRoute = (into: OutlineRoute[], r: OutlineRoute) => {
    const same = into.find((x) => x.toId === r.toId || x.to === r.to);
    if (!same) into.push(r);
    else {
      // One condition inside another ("changes asked" in "changes asked, nothing changed") is said once, the shorter.
      const whens = same.when.split(" or ");
      if (whens.some((w) => w.includes(r.when) || r.when.includes(w))) same.when = whens.map((w) => (w.includes(r.when) ? r.when : w)).join(" or ");
      else same.when = `${same.when} or ${r.when}`;
    }
  };

  /** A station's routes at the top of the flow, but its way on along the passing path. */
  const topRoutes = (s: FlowStation, into: OutlineRoute[], stageId: string) => {
    // A station said as an end has no routes of its own to say.
    if (endStations.has(s.id)) return;
    const from = s.kind === "parallel" ? joinOf(s) ?? s.id : s.id;
    const at = mainAt.get(s.id);
    const nextMain = at === undefined ? undefined : mainIds[at + 1];
    for (const n of stationById.get(from)?.next ?? []) {
      if (n.toId === nextMain) continue;
      const target = byId.get(n.toId);
      const when = words(from, n.toId, n.when);
      const edge = flow.edges.find((x) => segmentTopOf(x.from) === from && segmentTopOf(x.to) === n.toId && edgeWhen(x) === n.when);
      if (target?.type === "exit") {
        if (!failsInto(edge)) noteEnd(n.toId, stageId, n.when ? endWhen(edge) : "otherwise");
        continue;
      }
      if (stationById.get(n.toId)?.kind === "join" || optionGoes(edge)) continue;
      // A station whose every way on ends the run (Land's Does not fit main) is that end, said by its name.
      if (endsAt(n.toId)) {
        const exits = [...new Set(flow.edges.filter((e) => segmentTopOf(e.from) === n.toId).map((e) => segmentTopOf(e.to)))];
        endStations.add(n.toId);
        // Said by the end it leads to, unless that is the flow's own end: then the station is an outcome of its own.
        const one = exits.length === 1 && byId.get(exits[0])?.label !== endLabel;
        noteEnd(one ? exits[0] : n.toId, stageId, n.when ? endWhen(edge) : "otherwise", !one);
        continue;
      }
      const back = target?.backend === "subject" || (mainAt.has(n.toId) && (at === undefined || mainAt.get(n.toId)! <= at));
      addRoute(into, { when: when ?? "otherwise", to: n.to, toId: n.toId, back });
    }
  };

  /** A step inside a segment or a fan-out, as the diagram drew it; `top` leaves its own routes to topRoutes. */
  const stageOf = (step: DiagramStep, top = false): OutlineStage => {
    const node = byId.get(step.id);
    // A segment of one step is that step, said by the segment's purpose: Union's drive is one session, named by what
    // it does there ("Drive the landing"); a segment of one command keeps the segment's own name.
    if (step.kind === "segment" && step.inner.length === 1 && !step.slot) {
      const one = stageOf(step.inner[0]);
      const label = one.kind === "agent" ? one.label : step.label;
      if (!top) sideRoutes(step, one.id, one.routes);
      // At the top its routes are the flow's (topRoutes): its step's own leave the segment by the same exits.
      return { ...one, label, does: segmentPurpose(node, segmentWords) ?? one.does, ...(top ? { routes: [] } : {}) };
    }
    const s = plainStage(step.id, step.label, step.kind, node, step.slot?.does ?? null);
    s.inner = step.inner.map((x) => stageOf(x));
    if (!top) sideRoutes(step, s.id, s.routes);
    return s;
  };

  const plainStage = (id: string, label: string, kind: DiagramStep["kind"], node: FlowNodeIn | undefined, slot: string | null): OutlineStage => ({
    id, label, kind,
    who: whoOf(kind, node),
    does: kind === "segment" ? segmentPurpose(node, segmentWords) ?? slot : kind === "parallel" ? null : describe(node, detail(id), shared),
    options: node?.type === "human" ? optionsOf(node.id, flow) : [],
    from: [],
    procedure: kind === "agent" || kind === "call" ? sections(detail(id).prompt) : [],
    // By the step's id in the whole graph: a segment's inner steps carry its prefix, and so do their subagents.
    helpers: flow.nodes.filter((n) => n.subagent_of === id).map((n) => n.label),
    routes: [],
    limits: limitsOf(node, detail(id)),
    inner: [],
  });

  /** Whether an edge's target is that place, or the fan-out's join on its only way there. */
  const leadsOnlyTo = (id: string, place: string) => segmentTopOf(id) === segmentTopOf(place)
    || (stationById.get(id)?.kind === "join" && flow.edges.filter((e) => e.from === id).every((e) => segmentTopOf(e.to) === segmentTopOf(place)));

  /** A drawn step's side routes: ends into the one list, the rest onto the stage. */
  function sideRoutes(step: DiagramStep, fromId: string, into: OutlineRoute[]) {
    for (const r of step.side) {
      const edge = flow.edges.find((e) => e.to === r.toId && inStep(step.id, e.from)) ?? flow.edges.find((e) => inStep(step.id, e.from) && segmentTopOf(e.to) === segmentTopOf(r.toId));
      if (!r.leadsTo) { if (!failsInto(edge)) noteEnd(r.toId, fromId, edge?.condition || edge?.label ? endWhen(edge) : "otherwise"); continue; }
      // A fan-out's branch goes on to the same place whether it passes or fails: that is the fan-out's way on, no choice.
      if (branchOf.has(step.id) && flow.edges.filter((e) => inStep(step.id, e.from) && !inStep(step.id, e.to)).every((e) => leadsOnlyTo(e.to, r.toId))) continue;
      addRoute(into, { when: edge && r.outcome === (edgeWords(edge) ?? "otherwise") ? takes(edge) : r.outcome, to: r.leadsTo, toId: r.toId, back: r.tone === "back" });
    }
  }

  /** A segment's stops the flow sends on only in some cases (Land's Not merged, for a red CI alone): in every other the
   *  run ends there, so each is an end as well. The diagram draws the way on; these are said here. */
  const noteStops = (id: string, stage: OutlineStage) => {
    const drawn = (at: string, ss: OutlineStage[]): boolean => ss.some((x) => x.id === at || drawn(at, x.inner));
    for (const n of flow.nodes) {
      if (n.segment_exit !== "stop" || segmentTopOf(n.id) !== id || n.id === id) continue;
      const outs = flow.edges.filter((e) => e.from === n.id);
      if (!outs.length || outs.some(alwaysTaken)) continue;
      for (const e of flow.edges) if (e.to === n.id) noteEnd(n.id, drawn(e.from, [stage]) ? e.from : stage.id, endWhen(e));
    }
  };

  const topStage = (s: FlowStation): OutlineStage => {
    const step = stepById.get(s.id);
    const stage = step ? stageOf(step, true) : plainStage(s.id, s.label, s.kind, byId.get(s.id), s.slot?.does ?? null);
    // A fan-out the diagram did not draw as a step (one a hub sends work to) still reads as its branches.
    if (!step && s.kind === "parallel") stage.inner = s.next.map((n) => { const b = stationById.get(n.toId); return plainStage(n.toId, b?.label ?? n.to, b?.kind ?? "agent", byId.get(n.toId), null); });
    topRoutes(s, stage.routes, stage.id);
    noteFailures(s.kind === "parallel" ? joinOf(s) ?? s.id : s.id, stage.id);
    noteStops(s.id, stage);
    return stage;
  };

  const stages = mainIds.map((id) => topStage(stationById.get(id)!));
  if (flow.description && stages.length === 1 && folded.stations.length === 1) stages[0].does = flow.description;
  const drawn = new Set<string>();
  const mark = (ss: OutlineStage[]) => { for (const x of ss) { drawn.add(segmentTopOf(x.id)); drawn.add(x.id); mark(x.inner); } };
  mark(stages);
  for (const id of mainIds) drawn.add(id);
  for (const id of branchOf) drawn.add(id);

  // The stations a passing run never reaches, in the order work first reaches them.
  const asideAll = folded.stations.filter((s) => s.kind !== "join" && !drawn.has(s.id)).map((s) => [s, topStage(s)] as const);
  const aside = asideAll.filter(([s]) => !endStations.has(s.id)).map(([, x]) => x);

  // A step inside a stage that shares its name with another stage of the page ("CI" in CI and reviews, and the CI a push
  // waits on) is said with the stage it sits in, so a route to either names one.
  const named = new Map<string, number>();
  const countNames = (ss: OutlineStage[]) => { for (const x of ss) { named.set(x.label, (named.get(x.label) ?? 0) + 1); countNames(x.inner); } };
  countNames([...stages, ...aside]);
  const qualify = (ss: OutlineStage[]) => { for (const x of ss) { for (const y of x.inner) if ((named.get(y.label) ?? 0) > 1) y.label = `${y.label} (in ${x.label})`; qualify(x.inner); } };
  qualify([...stages, ...aside]);

  // Off the path, in the order work first reaches them from the stages above, each said with where it comes from.
  const asideById = new Map(aside.map((x) => [x.id, x]));
  const ordered: OutlineStage[] = [];
  // What the start itself chooses between: a way in no stage of the path leads to.
  const starts = new Set(flow.nodes.filter((n) => n.type === "start").map((n) => n.id));
  const waysIn = flow.edges.filter((e) => starts.has(e.from) && (e.condition || e.label) && asideById.has(segmentTopOf(e.to)));
  const queue = [...stages];
  const flat = (ss: OutlineStage[]): OutlineStage[] => ss.flatMap((x) => [x, ...flat(x.inner)]);
  const order = new Map<string, number>();
  flat(stages).forEach((x, i) => { if (!order.has(x.id)) order.set(x.id, i); if (!order.has(segmentTopOf(x.id))) order.set(segmentTopOf(x.id), i); });
  // Where on the main path work stands when it reaches a stage off the path: the main stage it first leaves from.
  const reachedAt = new Map<string, number>();
  while (queue.length) {
    const at = queue.shift()!;
    for (const x of flat([at])) {
      const here = order.get(x.id) ?? reachedAt.get(at.id) ?? Infinity;
      for (const r of x.routes) {
        const to = asideById.get(r.toId);
        if (!to) continue;
        if (!to.from.includes(x.label)) to.from.push(x.label);
        if (!ordered.includes(to)) { ordered.push(to); queue.push(to); reachedAt.set(to.id, here); }
      }
    }
  }
  const ways: FlowOutline["ways"] = [];
  for (const e of waysIn) {
    const first = asideById.get(segmentTopOf(e.to))!;
    if (ordered.includes(first)) continue;
    const way = [first];
    for (let i = 0; i < way.length; i++) for (const x of flat([way[i]])) for (const r of x.routes) {
      const to = asideById.get(r.toId);
      if (!to || ordered.includes(to)) continue;
      if (!to.from.includes(x.label)) to.from.push(x.label);
      if (!way.includes(to)) way.push(to);
    }
    // Its first stage is where it starts, so nothing leads there but its own ways back.
    first.from = [];
    way.forEach((x, i) => flat([x]).forEach((y) => { order.set(y.id, order.get(y.id) ?? stages.length * 100 + i); }));
    ways.push({ when: plainWhen(edgeWords(e) ?? ""), stages: way });
  }
  const inWay = new Set(ways.flatMap((w) => w.stages));
  for (const x of aside) if (!ordered.includes(x) && !inWay.has(x)) ordered.push(x);
  const all = [...stages, ...ordered, ...inWay];

  // A route goes back when it leads to a stage of the main path at or before where work stands as it leaves (for a stage
  // off the path, the main stage that led to it), or to the builder. A detour into another stage off the path is no way back.
  for (const top of all) for (const x of flat([top])) {
    const here = order.get(x.id) ?? reachedAt.get(top.id) ?? Infinity;
    for (const r of x.routes) {
      const there = order.get(r.toId) ?? order.get(segmentTopOf(r.toId));
      r.back = r.to === SESSION_WORDS || byId.get(r.toId)?.backend === "subject" || (there !== undefined && there <= here);
      r.when = plainWhen(r.when) || "otherwise";
    }
  }
  // A stage off the path with one way on just goes there. On the path the stage goes on to the next one, so a single
  // route is a choice, and says it is taken otherwise.
  for (const x of [...ordered, ...inWay]) if (x.routes.length === 1 && /^(otherwise|anything else)$/.test(x.routes[0].when)) x.routes[0].when = "";
  // Another way in reads as the main path does: its own passing stages first, in order, then the stages that hand work
  // back to them. The one route on from a stage of it is said by the next stage's "from".
  for (const w of ways) {
    const path = [w.stages[0]];
    for (;;) {
      const at = path[path.length - 1];
      const on = at.routes.filter((r) => !r.back);
      const next = on.length === 1 ? w.stages.find((x) => x.id === on[0].toId) : undefined;
      if (!next || path.includes(next)) break;
      at.routes = at.routes.filter((r) => r !== on[0]);
      path.push(next);
    }
    w.stages = [...path, ...w.stages.filter((x) => !path.includes(x))];
  }
  dropSharedSections(flat(all));

  if (endLabel) ends.delete(endLabel);
  for (const e of ends.values()) e.when = e.when.filter((w) => !OUTCOME_KEYS.has(w.toLowerCase()));
  // The ends in the order a reader meets the stages that reach them.
  const seenAt = new Map<string, number>();
  flat(all).forEach((x, i) => { if (!seenAt.has(x.label)) seenAt.set(x.label, i); });
  const nameOf = new Map(flat(all).map((x) => [x.id, x.label]));
  for (const e of ends.values()) e.from = [...new Set(e.from.map((id) => nameOf.get(id) ?? byId.get(id)?.label ?? id))];
  const firstFrom = (e: OutlineEnd) => Math.min(...e.from.map((f) => seenAt.get(f) ?? Infinity));
  for (const e of ends.values()) e.from.sort((a, b) => (seenAt.get(a) ?? Infinity) - (seenAt.get(b) ?? Infinity));
  return { stages, aside: ordered, ways, end: endLabel, ends: [...ends.values()].sort((a, b) => firstFrom(a) - firstFrom(b)), rules: rulesOf(all, detail) };
}

/**
 * The passing path, gone on past a station that only ends the run. The shared fold can step from a station into one
 * whose every way on is an end (Union fix's Queue into Stopped, which records why and exits) when the way on is a
 * labelled success edge. A reader follows the success: from there the path takes each station's `outcome = success`
 * edge (the narrowest condition last), else its edge with no condition, until it reaches an end or a station it has.
 */
function goesOn(path: string[], flow: Graph, byId: Map<string, FlowNodeIn>): string[] {
  const top = (id: string) => segmentTopOf(id);
  const outs = (id: string) => flow.edges.filter((e) => top(e.from) === id && top(e.to) !== id);
  const exit = (id: string) => byId.get(id)?.type === "exit";
  const goodExit = (id: string) => exit(id) && !byId.get(id)?.stop && byId.get(id)?.segment_exit !== "stop";
  const endsOnly = (id: string) => !exit(id) && outs(id).length > 0 && outs(id).every((e) => exit(top(e.to)));
  const success = (e: FlowEdgeIn) => /\boutcome\s*=\s*success\b/.test(e.condition ?? "");
  // A way on said in passing words (a verdict that approves, a card that ships), and nothing that says it failed.
  const passes = (e: FlowEdgeIn) => /\b(approve|pass(ed)?|ship|done|landed|merged)\b/i.test(e.condition ?? "") && !failing(e);
  const failing = (e: FlowEdgeIn) => /\boutcome\s*=\s*failure\b|\b\w*verdict\s*=\s*(changes|reject)/i.test(e.condition ?? "") || /\b(fail|red|refused|back|could not|moved|reject)/i.test(e.label ?? "");
  const walkOn = (out: string[]): string[] => {
    for (let at = out[out.length - 1]; ; ) {
      const ways = outs(at).filter((e) => !exit(top(e.to)) && !out.includes(top(e.to)) && byId.get(top(e.to))?.backend !== "subject");
      const clauses = (e: FlowEdgeIn) => (e.condition ?? "").split(/\s+and\s+/i).length;
      // A success may lead to a last step (Watch, then the end); a fallback into a station that only ends the run never.
      const next = ways.filter((e) => success(e) && !failing(e)).sort((a, b) => clauses(a) - clauses(b))[0]
        ?? ways.find(passes)
        ?? ways.find((e) => !e.condition && !e.label && !endsOnly(top(e.to)));
      if (!next) return out;
      at = top(next.to);
      out.push(at);
    }
  };
  const cut = path.findIndex((id, i) => i > 0 && endsOnly(id) && outs(path[i - 1]).some((e) => success(e) && !exit(top(e.to)) && !endsOnly(top(e.to))));
  if (cut >= 0) return walkOn(path.slice(0, cut));
  // A path the fold stopped short of any good end (a success edge that also names a category) is walked on by the
  // edges that pass, so the outline reaches the end every passing run does.
  const last = path[path.length - 1];
  if (last && !outs(last).some((e) => goodExit(top(e.to)))) return walkOn([...path]);
  return path;
}

function whoOf(kind: DiagramStep["kind"], node: FlowNodeIn | undefined): OutlineWho {
  if (kind === "agent") return node?.backend === "subject" ? "builder" : "agent";
  if (kind === "parallel" || kind === "join") return "together";
  return kind;
}

function segmentPurpose(node: FlowNodeIn | undefined, segmentWords: SegmentWords): string | null {
  return node?.segment_description || (node?.segment_flow ? segmentWords(node.segment_flow) : null) || null;
}

/** What a station does, from its own words: a person's options, a script's first comment, a prompt's first plain sentence. */
function describe(node: FlowNodeIn | undefined, d: StationDetail, shared: ReadonlySet<string>): string | null {
  if (!node) return null;
  if (node.type === "human") return node.asks_if ? `Asks a person when ${tidy(String(node.asks_if))}` : null;
  if (node.type === "command") return scriptComment(d.script);
  return jobSentence(d.prompt ?? null, shared);
}

/** A person card's options from its labelled edges (`[S] Ship it :: Merge the change into main`). */
function optionsOf(id: string, flow: Graph): { name: string; does: string | null }[] {
  return flow.edges.filter((e) => e.from === id && e.label && /^\[\w+\]/.test(e.label)).map((e) => {
    const [name, does] = e.label!.replace(/^\[\w+\]\s*/, "").split("::").map((x) => x.trim());
    return { name, does: does ? tidy(does) : null };
  });
}

/** What takes a route, in words: its label, or its condition when that reads as one. "otherwise" when the condition only
 *  has a reader who knows its fields ("mode != line", four of them at once). */
function routeWords(e: FlowEdgeIn): string {
  const said = edgeWords(e);
  if (e.label) return said ?? "otherwise";
  if (/^\s*outcome\s*=\s*success\s*$/.test(e.condition ?? "")) return "done";
  if (!said || said.split(" or ").some((alt) => { const tests = alt.split(" and "); return tests.length > 2 || tests.some((t) => /\w not \w/.test(t)); })) return "otherwise";
  return said;
}

/** Outcome keys a route or end says nothing with on a page: they only name the edge. */
const OUTCOME_KEYS = new Set(["done", "otherwise", "failed", "stopped", "success", "failure", "then"]);

/** A route's conditions as a person reads them: each said once (the shorter of two that hold each other), and a list
 *  that holds "otherwise" is whatever else happens. */
function plainWhen(when: string): string {
  // What reaches here raw from a condition ("outcome = success and category != prompt", "round.json.round") is said
  // in words: no operators, no file paths, no outcome a passing route always has.
  when = when
    .replace(/\b\w+\.json\.(\w+)/g, "$1")
    .replace(/\boutcome\s*=\s*success\s+and\s+/gi, "")
    .replace(/\boutcome\s*=\s*failure\b/gi, "it fails")
    .replace(/\s*(>=|<=|>|<)\s*/g, (_, op: string) => ` ${{ ">=": "at least", "<=": "at most", ">": "above", "<": "below" }[op]} `)
    .replace(/([\w.]+)\s*!=\s*([\w.]+)/g, (_, a: string, b: string) => `${a.split(".").pop()!.replace(/_/g, " ")} is not ${b}`)
    .replace(/([\w.]+)\s*=\s*([\w.]+)/g, (_, a: string, b: string) => `${a.split(".").pop()!.replace(/_/g, " ")} is ${b}`)
    .replace(/\b(\w+) \1\b/g, "$1");
  const parts = when.split(/\s+or\s+/).map((x) => x.trim()).filter(Boolean);
  if (parts.includes("otherwise")) return parts.length > 1 ? "anything else" : "";
  if (parts.length === 1 && parts[0] === "then") return "";
  const kept: string[] = [];
  for (const p of parts) {
    const low = p.toLowerCase();
    if (kept.some((k) => low.includes(k.toLowerCase()))) continue;
    for (let i = kept.length - 1; i >= 0; i--) if (kept[i].toLowerCase().includes(low)) kept.splice(i, 1);
    kept.push(p);
  }
  return kept.join(" or ");
}

/** Sections several stages' prompts share (a line's house rules every agent gets) say nothing about one stage. */
function dropSharedSections(all: OutlineStage[]) {
  const count = new Map<string, number>();
  for (const s of all) for (const t of new Set(s.procedure.map((p) => p.title))) count.set(t, (count.get(t) ?? 0) + 1);
  for (const s of all) {
    // A section with no sentence a person can read (only a list or a command) is no step of the procedure either.
    const own = s.procedure.filter((p) => (count.get(p.title) ?? 0) < 2 && p.gist);
    s.procedure = own.length >= 2 ? own : [];
  }
}

/** What a script's opening comment says it does: its first sentence, joined across wrapped lines, without the references
 *  and the "The ship station:" that only name it. Null when that sentence is about files and values, not words. */
export function scriptComment(script: string | undefined): string | null {
  const block: string[] = [];
  for (const line of (script ?? "").split("\n")) {
    const m = line.match(/^\s*#(?!!)(\s*)(.*)$/);
    // A list under the sentence (indented, or bulleted) is no part of it.
    if (m && m[2].trim() && !(block.length && (m[1].length > 2 || /^[-*]\s/.test(m[2])))) { block.push(m[2].trim()); continue; }
    if (block.length) break;
  }
  const text = tidy(block.join(" ").replace(/\s*\((?:[^()]*(?:\$|\.(?:md|cast|ts|sh|json)\b)[^()]*|[A-Z]{1,4}\d+[a-z]?)\)/g, ""));
  const first = (text.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? text).replace(/^The [\w' -]{2,30}? (?:station|step)(?:'s check)?(?:, [^:]{0,60})?: /, "");
  if (first.length < 12 || RAW.test(first) || CODE.test(first)) return null;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

/** Prose of a prompt, without code fences: what a reader's sentences come from. */
function prose(text: string): string {
  return text.replace(/```[\s\S]*?```/g, "\n").replace(/^\s*[-*]\s+/gm, "").replace(/^#+\s.*$/gm, "\n");
}

function sentences(text: string): string[] {
  return prose(text).split(/\n\s*\n|\n(?=[-*]\s)/).flatMap((p) => p.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+(?=[A-Z`"(])/)).map((s) => s.trim()).filter(Boolean);
}

// A run's values read as a person says them: the branch a change lands on is main, and a parenthesis that only names
// a run's value ("($task_id)") says nothing on a page about the flow.
const tidy = (s: string) => s.replace(/\*\*|__/g, "").replace(/`([^`]*)`/g, "$1").replace(/\s*\(\$\w+\)/g, "").replace(/\$(default_branch|into)\b/g, "main").replace(/\s+/g, " ").trim();
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).replace(/[\s,;:]+\S*$/, "")}…` : s);

const NONE: ReadonlySet<string> = new Set();

/** Text that is code, not words: a shell line, a JSON shape, a run's value, a file path. */
const CODE = /&&|\|\||[{}]|\$\w+\.\w|\bjson\s*\{|(?:^|\s)\.?\.?\/[\w.-]+|\b[\w-]+\/[\w.-]+\/[\w./-]+|\b\w+\.(?:md|ts|sh|json|cast)\b|(?:^|[\s(])--[a-z]/;
/** What no sentence on the page holds: a run's variable, a result file, an operator, a name from the code. */
const RAW = /\$\w|\.json\b|[<>={}]|\b[a-z]+_\w+/;
const YOU = /\b(you|your|yours|yourself)\b/i;
/** Verbs a prompt opens with ("You decide", "You own") that keep their meaning said of the stage. */
const IRREGULAR: Record<string, string> = { are: "", have: "has", do: "does", can: "can", may: "may", must: "must", will: "will", should: "should", go: "goes" };

/** A sentence a prompt says to its session, said of the stage: "You decide whether X" reads "Decides whether X", "You
 *  are the last reader" reads "The last reader", and "your" becomes "its". Others are kept as they are. */
export function thirdPerson(s: string): string {
  // "You never fix the code" reads "Never fixes the code": an adverb before the verb stays where it is.
  const m = s.match(/^You\s+((?:never|always|only|also|still|just|first|then)\s+)?(\w+)\s+(.*)$/);
  if (!m) return s;
  const [, adverb = "", verb, rest] = m;
  const v = verb.toLowerCase();
  if (adverb && v === "are") return s;
  let out: string;
  if (v === "are") {
    if (!/^(the|a|an)\s/i.test(rest)) return s;
    out = rest;
  } else if (v in IRREGULAR) out = `${IRREGULAR[v]} ${rest}`;
  else if (/^[a-z]+$/.test(v) && !v.endsWith("ed") && !v.endsWith("ing")) out = `${/(s|sh|ch|x|z)$/.test(v) ? `${v}es` : /[^aeiou]y$/.test(v) ? `${v.slice(0, -1)}ies` : `${v}s`} ${rest}`;
  else return s;
  // A second verb the same subject takes ("and never argue") follows the first.
  if (adverb) out = out.replace(new RegExp(`\\b(and|or) ${adverb.trim()} ([a-z]+)\\b`, "g"), (_, j: string, w: string) => `${j} ${adverb.trim()} ${IRREGULAR[w] ?? (/(s|sh|ch|x|z)$/.test(w) ? `${w}es` : /[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : `${w}s`)}`);
  out = `${adverb}${out}`.replace(/\byour\b/g, "its").replace(/\byourself\b/g, "itself").trim();
  return out.charAt(0).toUpperCase() + out.slice(1);
}

/** The sentences stations of different names both hold: boilerplate the flow repeats, never what one station does. A
 *  stage the flow has twice ("Review" on each way through) says the same because it is the same. */
function sharedSentences(prompts: ReadonlyArray<{ label: string; prompt: string | undefined }>): Set<string> {
  const seen = new Map<string, Set<string>>();
  for (const { label, prompt } of prompts) {
    if (!prompt || prompt.startsWith("@")) continue;
    for (const x of sentences(prompt.split(/^##\s/m)[0]).slice(0, 6)) seen.set(x, (seen.get(x) ?? new Set()).add(label));
  }
  return new Set([...seen].filter(([, by]) => by.size > 1).map(([x]) => x));
}

/** The first sentence of a text a person can read cold: one with no `$variable` in it, else the first. */
export function firstPlainSentence(text: string | null | undefined, shared: ReadonlySet<string> = NONE, ofStage = true): string | null {
  if (!text || text.startsWith("@")) return null;
  const head = text.split(/^##\s/m)[0];
  const all = sentences(head).slice(0, 4);
  // A line that only leads into a list ("What the review found:") says nothing on its own.
  // A param left empty leaves an empty `` where its value went ("reads ``: empty"): that sentence reads broken.
  // A sentence several stations open with ("The run is waiting on you") says nothing about any one of them.
  const said = all.filter((s) => !s.endsWith(":") && !s.includes("``") && !shared.has(s) && !CODE.test(s));
  // Said of the stage, a sentence to the session reads in the third person; a section of its procedure keeps the prompt's own words.
  const read = said.map((s) => (ofStage ? thirdPerson(tidy(s)) : tidy(s)));
  // A sentence that still talks to the session ("The run is waiting on you") reads wrong on a page about the flow.
  const pick = read.find((s) => s.length >= 24 && !YOU.test(s) && !/\$\w/.test(s)) ?? read.find((s) => !/\$\w/.test(s) && s.length >= 24);
  return pick ? clip(pick, 600) : null;
}

/** An order a prompt opens a sentence with ("Bring this checkout up to date"): what the stage does, said as it is. */
const ORDER = /^(add|answer|ask|bring|build|check|compare|confirm|decide|deploy|draft|find|fix|judge|land|make|merge|post|publish|push|rebase|record|resolve|review|run|send|show|take|test|turn|update|verify|watch|write)\s/i;
/** What a session is given or shown is not what it does. */
const GIVEN = /^You\s+(?:only\s+)?(?:receive|see|get|have|know|can|may|must|should|will|need|are given)\b/i;

/**
 * The sentence of a prompt's opening that says what its stage does, said of the stage: what "you" do, "Your job is to",
 * or what "Your verdict decides"; else an order, or the question it answers; else who it is. Null when none does: a
 * sentence about the inputs or the reader would read as the stage's job.
 */
export function jobSentence(text: string | null | undefined, shared: ReadonlySet<string> = NONE): string | null {
  if (!text || text.startsWith("@")) return null;
  const said = sentences(text.split(/^##\s/m)[0]).slice(0, 8)
    .filter((s) => !shared.has(s) && !s.endsWith(":") && !s.includes("``"))
    // The run's own task is "the task"; a title or an id beside words that already name it goes.
    .map((s) => tidy(s.replace(/\btask \$task_id(?::\s*\$task_title)?/g, "the task").replace(/\s*\(\$[\w.]+\)/g, "")))
    .filter((s) => !RAW.test(s) && !CODE.test(s));
  const whole = (s: string) => /[.!?]$/.test(s);
  const up = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const own = (s: string) => s.replace(/\byour\b/g, "its").replace(/\byourself\b/g, "itself");
  const does = (s: string): string | null => {
    if (!whole(s) || GIVEN.test(s)) return null;
    const job = s.match(/^Your job is to (.+)$/);
    if (job) return up(own(job[1]));
    const doing = s.match(/^You are (?:now )?(\w+ing\b.+)$/);
    if (doing) return up(own(doing[1]));
    if (/^Your \w+ (?!is\b|was\b|has\b)\w+s\b/.test(s)) return own(s.replace(/^Your/, "Its"));
    return /^You\s+(?!are\b)/.test(s) ? thirdPerson(s) : null;
  };
  // The question itself, without what leads into it ("before it starts, check one thing: has anything settled it?").
  const asks = (s: string): string | null => {
    const q = s.match(/(?:^|: )((?:are|did|does|has|have|how|is|what|which|would) [^:]+\?)$/i)?.[1];
    return q && (s.startsWith(q) || !/\bit\b/.test(q)) ? up(q) : null;
  };
  const role = (s: string) => (/^You are (the|a|an) /i.test(s) && !/ station of /.test(s) ? thirdPerson(s) : null);
  const plain = (s: string | null): s is string => !!s && s.length >= 24 && !YOU.test(s);
  const pick = said.map(does).find(plain)
    ?? said.filter((s) => whole(s) && ORDER.test(s)).map(own).find(plain)
    ?? said.map(asks).find(plain)
    ?? said.map(role).find(plain);
  return pick ? clip(pick, 600) : null;
}

/** A section's text as a reader opens it: its prose paragraphs, code left to the station's own panel. */
function sectionProse(text: string | undefined): string | null {
  if (!text) return null;
  const paras = prose(text).split(/\n\s*\n/).map((p) => tidy(p)).filter((p) => p && !/^\$\w+$/.test(p));
  const out = paras.join("\n\n");
  return out ? clip(out, 2400) : null;
}

/** A prompt's sections (`## Heading`), each with its first plain sentence, when it has two or more. */
export function sections(prompt: string | undefined): OutlineSection[] {
  if (!prompt) return [];
  const parts = prompt.split(/^##\s+(.+)$/m);
  const out: OutlineSection[] = [];
  for (let i = 1; i < parts.length; i += 2) out.push({ title: tidy(parts[i]), gist: firstPlainSentence(parts[i + 1], NONE, false), more: sectionProse(parts[i + 1]) });
  return out.length >= 2 ? out : [];
}

function limitsOf(node: FlowNodeIn | undefined, d: StationDetail): string[] {
  const out: string[] = [];
  const visits = d.max_visits ?? node?.max_visits;
  if (visits && visits > 1) out.push(`up to ${visits} rounds`);
  else if (visits === 1) out.push("once");
  const t = d.timeout ?? node?.timeout;
  if (t && t >= 3600) out.push(`${Math.round(t / 3600)}h timeout`);
  return out;
}

/** Sentences that set what may happen: "only", "never", "must", "refuses", "cannot", "at most". */
const RULE = /\b(only (?:way|when|if|after|once|lands?|moves?|the)|never|must|refuses?|cannot|can't|at most|no person)\b/i;
const RULES_PER_STAGE = 2;
const RULES_MAX = 10;

function rulesOf(stages: OutlineStage[], detail: (id: string) => StationDetail): OutlineRule[] {
  const out: OutlineRule[] = [];
  const seen = new Set<string>();
  const walk = (ss: OutlineStage[]) => {
    for (const s of ss) {
      const text = detail(s.id).prompt;
      if (text && !text.startsWith("@")) {
        let n = 0;
        for (const raw of sentences(text)) {
          if (n >= RULES_PER_STAGE || out.length >= RULES_MAX) break;
          const t = tidy(raw);
          // A sentence that leads into a list, or a numbered item's head ("1. Positives."), is no rule on its own.
          if (t.endsWith(":") || /^\d+\.\s/.test(t)) continue;
          // A sentence that leans on the one before it ("It is the one thing…", "Read them as data…") or still speaks to
          // the agent says nothing alone.
          if (/^(it|they|them|this|these|those|that|such|here|there)\b/i.test(t) || /\bthat would must\b/i.test(t) || /\bthem\b/i.test(t) || YOU.test(thirdPerson(t))) continue;
          // A rule the stage already says (its description, a step of its procedure) is said once, there.
          const said = (x: string) => x === s.does || s.procedure.some((p) => p.gist === x);
          if (!RULE.test(t) || t.length < 30 || t.length > 260 || RAW.test(t) || CODE.test(t) || seen.has(t) || said(thirdPerson(t)) || said(t) || said(jobSentence(raw) ?? t)) continue;
          seen.add(t);
          out.push({ text: thirdPerson(t), from: s.label });
          n++;
        }
      }
      walk(s.inner);
    }
  };
  walk(stages);
  return out;
}

export { SESSION_WORDS };
