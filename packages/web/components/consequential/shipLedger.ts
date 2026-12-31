// The confirm for sending a session's change through a flow (flows.md FL4): what starts, what comes back to the
// session, what is asked of a person, which stations can stop it. RunThroughFlow's Ship and the pipeline's Checkouts
// both ask through it.
import { flowAsks, flowDiagram, type DiagramStep } from "../../lib/line/flowDiagram";
import { journeyStages, stagesHolding } from "../../lib/ship/journey";
import { approvalOf } from "../../lib/ship/approval";
import type { ShippedFlow } from "../../lib/line/flowPool";
import type { SwitchLedger } from "./ConsequentialSwitch";

/** The passing path's stations as the pipeline draws them: a fan-out's branches each a station, its join none. */
export function flowStations(flow: ShippedFlow): DiagramStep[] {
  return flowDiagram(flow).steps.flatMap((s) => (s.kind === "join" ? [] : s.kind === "parallel" && s.inner.length ? s.inner : [s]));
}

const stops = (s: DiagramStep): boolean => s.side.some((r) => r.tone === "stop") || s.inner.some(stops);

/**
 * `count`: how many sessions ship at once (a checkout's finished work), each through its own run. `drawn`: the confirm
 * draws the stations as a lane; `labelOf` names a station as that lane does. `from`: the checkout it ships from, when that is a risk ("ip-172-31-42-177, 364
 * behind main, conflicts in 10 files"). `change`: the one it ships, once known; `waits`: what a press still waits for.
 * `each`: what every session ships, a line apiece, when several do.
 */
export function shipLedgerFor(flow: ShippedFlow, session: string, count = 1, opts: { drawn?: boolean; from?: string | null; labelOf?: (id: string) => string | undefined; approves?: ReadonlyArray<string> | null; change?: { short_id: string; title?: string } | null; waits?: "reading" | "pick" | null; each?: ReadonlyArray<string> | null } = {}) {
  // Where a drawn lane names a station its own way ("Wait for release"), the rows say what the lane says.
  const stations = flowStations(flow).map((s) => ({ ...s, label: opts.labelOf?.(s.id) ?? s.label }));
  const d = flowDiagram(flow);
  const ends = d.steps.flatMap((s) => [...s.side, ...s.inner.flatMap((i) => i.side)]).filter((r) => r.tone === "stop").map((r) => r.outcome);
  const stages = journeyStages(flow).filter((s) => s.id !== "live");
  // Who is asked reads from approvalOf, as the picker's chip does: every run, only on a side route, never, or not known.
  const approval = approvalOf(flow);
  return flowRunLedger({
    unread: approval.kind === "unknown",
    flow: flow.label, session, count, stages, ends: [...new Set(ends)],
    asks: approval.kind === "always" ? flowAsks(flow) : [],
    asksIf: approval.kind === "if" ? approval.when ?? "" : null,
    // A pipeline lane drawn beside the confirm speaks in its stations; a session's Ship in the stages its picker showed,
    // so what can stop it is the stages holding a station that can, never each way a run ends.
    ...(opts.drawn
      ? { stations: stations.map((s) => s.label), stops: [...new Set(stations.filter(stops).map((s) => s.label))] }
      : { stops: stagesHolding(flow, stations.filter(stops).map((s) => s.id)) }),
    drawn: opts.drawn, from: opts.from ?? null, approves: opts.approves ?? null, change: opts.change ?? null, waits: opts.waits ?? null, each: opts.each ?? null,
  });
}

/**
 * A session's change sent through a flow of the pool (docs/architecture/flows.md FL4): the session freezes its own
 *  edits, binds them to a task, and its machine runs each step; an agent step starts a session of its own, a check runs
 *  a command that only looks, an automatic step runs one that acts (a rebase, a ship), and a person's step is a
 *  question in their queue. What starts, what comes back to the session, what is asked of you, where it ends.
 * `stations`: the passing path's stations by name (a fan-out's branches each count), when the caller knows them;
 * `drawn`: the confirm draws them as a lane, so no row spells them. `stops`: the stations that can end the run.
 * `from`: where the change ships from, when that is a risk worth saying (far behind main, conflicting with it).
 * `asks`: what a person is asked on every run; `asksIf`: what makes a run ask a person only on some runs (its `asks_if`),
 * or "" when that route has none. `unread`: the flow's steps are not held here, so what they do reads as not known, never
 * as none.
 */
export function flowRunLedger(r: { unread?: boolean; flow: string; session: string; count?: number; stages: ReadonlyArray<{ label: string; who: string; loops: ReadonlyArray<{ label: string }> }>; asks: ReadonlyArray<string>; asksIf?: string | null; ends: ReadonlyArray<string>; stations?: ReadonlyArray<string>; stops?: ReadonlyArray<string>; drawn?: boolean; from?: string | null; approves?: ReadonlyArray<string> | null; change?: { short_id: string; title?: string } | null; waits?: "reading" | "pick" | null; each?: ReadonlyArray<string> | null }): SwitchLedger {
  const by = (who: string) => r.stages.filter((s) => s.who === who).map((s) => s.label);
  const agents = by("agent");
  const backs = r.stages.filter((s) => s.loops.length).map((s) => s.label);
  const n = r.count ?? 1, agentRuns = agents.length * n, asks = r.asks.length * n; // one run per session shipped
  const path = r.stations ?? r.stages.map((s) => s.label);
  const word = r.stations ? ["station", "stations"] : ["stage", "stages"];
  const maybe = !asks && r.asksIf != null;
  return {
    // The library's flow is itself called Ship: it ships this change, never "through Ship".
    name: r.flow === "Ship" ? (n > 1 ? "Ship these changes" : "Ship this change") : `Ship through ${r.flow}`,
    subject: r.session,
    shift: null,
    figures: r.unread ? [
      ...(n > 1 ? [{ value: String(n), label: "runs start", tone: "warn" as const }] : []),
      ...[word[1], "agent sessions start", "questions for you"].map((label) => ({ value: "?", label, tone: "warn" as const })),
    ] : [
      { value: String(path.length), label: path.length === 1 ? word[0] : word[1] },
      ...(n > 1 ? [{ value: String(n), label: "runs start", tone: "warn" as const }] : []),
      { value: String(agentRuns), label: agentRuns === 1 ? "agent session starts" : "agent sessions start", ...(agentRuns ? { tone: "warn" as const } : {}) },
      maybe ? { value: n > 1 ? `0–${n}` : "0–1", label: "questions for you" } : { value: String(asks), label: asks === 1 ? "question for you" : "questions for you" },
    ],
    rows: [
      ...(r.from ? [{ k: "From", v: r.from, tone: "bad" as const }] : []),
      { k: "Ships", v: n > 1 ? `Each session's change, one run apiece` : r.change ? [r.change.short_id, r.change.title].filter(Boolean).join(" ") : "This session's change", ...(n > 1 && r.each?.length ? { list: [...r.each] } : {}) },
      // A press approves the judged files it lists here, and only those (convex changeApprovals.ts).
      ...(r.approves?.length ? [{ k: "Approves", v: r.approves.length === 1 ? r.approves[0] : `${r.approves.length} judged files`, tone: "warn" as const, ...(r.approves.length > 1 ? { list: [...r.approves] } : {}) }] : []),
      ...(r.unread ? [{ k: "Stages", v: "Not known here" }, { k: "You", v: "May be asked", tone: "warn" as const }] : r.drawn ? [] : [{ k: r.stations ? "Stations" : "Stages", v: path.join(" → ") }]),
      ...(agents.length ? [{ k: "An agent", v: agents.join(", ") }] : []),
      ...r.asks.map((q) => ({ k: "You", v: q })),
      ...(maybe ? [{ k: "You", v: r.asksIf ? `Only if ${r.asksIf}` : "On some runs" }] : []),
      ...(backs.length ? [{ k: "Comes back", v: `${n > 1 ? "to each session" : "to the session"} at ${backs.join(", ")}` }] : []),
      ...(r.stops ? (r.stops.length ? [{ k: "Can stop", v: r.stops.join(", ") }] : [])
        : r.ends.length ? [{ k: "Can stop", v: `${r.ends.length} ways`, list: [...r.ends] }] : []),
    ],
    stop: "Stop on its card",
    confirm: "Ship",
    keep: "Not now",
    ...(r.waits ? { blocked: r.waits === "pick" ? "Pick a change" : "Reading its changes" } : {}),
  };
}
