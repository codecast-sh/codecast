// The flows app as one pipeline (doc "Signals to shipped: one pipeline"):
// Signals, Problems, Flows, Decisions, Shipped. The left nav carries it:
// Decisions (the decisions waiting on the viewer, opening the Decisions page) first, Volume (the whole line at
// a glance: arrived against read, the backlog, the days), then the stages work moves
// through, each one number and one state, and the way into its view. Every
// view of the app sits under one stage, so the nav marks where a person is
// whatever address they came by. Pure, so a test reads it.
import type { FlowMap, FlowMapGroup, FlowMapSource, FlowMapState } from "@codecast/shared/contracts/flowMap";
import { lineViewHome, type LineSelection, type LineSelectionPatch } from "./lineWorkspaceUrl";

export const PIPELINE_STAGES = ["signals", "problems", "flows", "decisions", "shipped", "volume"] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export const PIPELINE_LABELS: Record<PipelineStage, string> = { signals: "Signals", problems: "Problems", flows: "Runs", decisions: "Decisions", shipped: "Shipped", volume: "Volume" };

/** The stages the nav's rail joins, in the order work moves through them; Decisions sits above them, since a decision
 *  can wait at any of them. */
export const PIPELINE_RAIL: ReadonlyArray<PipelineStage> = ["signals", "problems", "flows", "shipped"];

/** The second key of the go chord (G, then this). No digit: an open decision answers on bare 1 to 9. */
export const PIPELINE_KEYS: Record<PipelineStage, string> = { signals: "s", problems: "p", flows: "f", decisions: "d", shipped: "h", volume: "v" };

export const pipelineStageForGoKey = (key: string): PipelineStage | null => PIPELINE_STAGES.find((s) => PIPELINE_KEYS[s] === key.toLowerCase()) ?? null;

/** The stage a selection sits under: a finder and the timeline are Signals' own pages, the library and the steps table
 *  the Flows stage's, Deploys Shipped's. */
export function pipelineStageOf(s: Pick<LineSelection, "view" | "source">): PipelineStage {
  switch (s.view) {
    case "signals": case "timeline": return "signals";
    case "problems": return "problems";
    case "foryou": return "decisions";
    case "shipped": case "deploys": return "shipped";
    case "flows": return "flows";
    case "volume": return "volume";
    case "line": return s.source ? "signals" : "flows";
  }
}

/** A stage's home: its view with nothing open. Flows opens the live flow's map, or the library when the team has no
 *  live flow. */
export function pipelineHome(stage: PipelineStage, live = true): LineSelectionPatch {
  switch (stage) {
    case "signals": return lineViewHome("signals");
    case "problems": return lineViewHome("problems");
    case "flows": return live ? { ...lineViewHome("line"), mode: "map" } : lineViewHome("flows");
    case "decisions": return lineViewHome("foryou");
    case "shipped": return lineViewHome("shipped");
    case "volume": return lineViewHome("volume");
  }
}

export type StageTone = "ok" | "live" | "ask" | "warn" | "bad" | "calm";
/** One stage in the nav: its number with its unit, and its state in a few words, toned. */
/** `bad`: what of the stage is wrong (runs stalled, deploys regressed), when any is: the one count the sidebar shows, in red.
 *  `to`: the list the number counts, when it is not the stage's home; a state's `to`, the list its words count. */
export type StageFigure = { n: number | null; unit: string; to?: LineSelectionPatch; state: Array<{ words: string; tone: StageTone; to?: LineSelectionPatch }>; bad?: number };

/** The nav's five figures. `decisions`: the flows' decisions on the Decisions page's Mine and Team tabs, so each number
 *  and the list it opens agree. A stage the map has not answered for reads null. */
export function pipelineFigures(map: FlowMap | null, decisions: { mine: number; team: number }): Record<PipelineStage, StageFigure> {
  const src = map?.sources ?? [];
  const sc = signalCounts(src);
  const signals = (show: SignalShow): LineSelectionPatch => ({ view: "signals", show, sig: null, stage: null, item: null, source: null });
  const signalState: StageFigure["state"] = [
    // "Silent", not "stopped" or "down": a signal kind that went quiet, never the Ops home's Source down (an event source that cannot deliver).
    ...(sc.silent ? [{ words: `${sc.silent} silent`, tone: "bad" as const, to: signals("silent") }] : []),
    ...(sc.unfiled ? [{ words: `${sc.unfiled} not filed`, tone: "bad" as const, to: signals("unfiled") }] : []),
    ...(sc.off ? [{ words: `${sc.off} off the flow`, tone: "warn" as const, to: signals("off") }] : []),
  ];
  const live = map?.liveFlow ?? null;
  const stalled = (live?.stalled ?? 0) + (map?.off.stalled ?? 0);
  const runList = (activity: string): LineSelectionPatch => ({ view: "line", mode: "map", activity, lane: null, at: null });
  const flowState: StageFigure["state"] = !map ? [] : !live ? [{ words: "no live flow", tone: "calm" }]
    : [
      live.hold ? { words: `${live.label} held`, tone: "warn" as const } : { words: `${live.label} ${live.on ? "on" : "off"}`, tone: live.on ? ("live" as const) : ("calm" as const) },
      ...(stalled ? [{ words: `${stalled} stalled`, tone: "bad" as const, to: runList("stalled") }] : []),
    ];
  const h = map?.header;
  return {
    signals: { n: map ? sc.total : null, unit: src.length === 1 ? "feed" : "feeds", state: map && src.length ? (signalState.length ? signalState : [{ words: "all flowing", tone: "ok" }]) : [] },
    problems: { n: h ? h.problemsOpen : null, unit: "open", state: [] },
    flows: { n: map ? (live?.running ?? 0) + (map.off.running ?? 0) : null, unit: "running", to: runList("running"), state: flowState, ...(stalled ? { bad: stalled } : {}) },
    decisions: { n: decisions.mine, unit: "for you", to: { view: "foryou", who: "me" }, state: [{ words: `${decisions.team.toLocaleString()} for the team`, tone: decisions.team ? "ask" : "calm", to: { view: "foryou", who: null } }] },
    volume: volumeFigure(map),
    // Both count the Shipped list (the header's watching and regressed are its rows), each opening it at that state.
    shipped: { n: h ? h.watching : null, unit: "watching", to: { view: "shipped", show: "watching" }, state: h ? [h.regressed ? { words: `${h.regressed.toLocaleString()} regressed`, tone: "bad", to: { view: "shipped", show: "regressed" } } : { words: "none regressed", tone: "ok" }] : [], ...(h?.regressed ? { bad: h.regressed } : {}) },
  };
}

/** Volume's figure: what came in over the last 24 hours, then what was left unread today and how old the counts are. */
function volumeFigure(map: FlowMap | null): StageFigure {
  if (!map) return { n: null, unit: "in today", state: [] };
  const today = map.sources.reduce((n, s) => n + s.today, 0);
  const key = new Date().toISOString().slice(0, 10);
  const unread = (map.coverage ?? []).reduce((n, c) => { const d = c.days.find((x) => x.day === key); return n + (d ? (c.kind === "recording" ? d.arrived - d.read : d.waiting + d.failed) : 0); }, 0);
  const stale = map.rolledAt != null && Date.now() - map.rolledAt > 3 * 3_600_000;
  return {
    n: today, unit: "in today",
    state: [
      ...(unread > 0 ? [{ words: `${unread.toLocaleString()} unread`, tone: "warn" as const }] : []),
      ...(stale ? [{ words: "counts stale", tone: "bad" as const }] : []),
    ],
  };
}

// ── Signals ────────────────────────────────────────────────────────────────

export const SIGNAL_GROUPS: ReadonlyArray<{ key: FlowMapGroup; label: string }> = [
  { key: "conversations", label: "Conversations" },
  { key: "people", label: "People" },
  { key: "product", label: "Product health" },
  { key: "pipeline", label: "AgentWatch itself" },
];

/** A source's state as its row shows it: an event kind that files nothing reads "not filed" whatever its pace. */
export type SignalRowState = FlowMapState | "unfiled";
export const signalRowState = (s: Pick<FlowMapSource, "state" | "route">): SignalRowState => (s.route === "unfiled" ? "unfiled" : s.state);

/** The states a source can be read in, each one of Signals' filters (`show=` in the address). A source that files no
 *  problems is "unfiled" whatever its pace; "off" is a filed source whose problems leave the live flow, and also counts
 *  under its pace. */
export const SIGNAL_SHOWS = ["flowing", "quiet", "silent", "off", "unfiled"] as const;
export type SignalShow = (typeof SIGNAL_SHOWS)[number];
export const isSignalShow = (v: string | null | undefined): v is SignalShow => (SIGNAL_SHOWS as readonly string[]).includes(v ?? "");

/** Whether a source is in a state: the one reading every count of sources and every filtered list of them uses. */
export function signalIn(s: Pick<FlowMapSource, "state" | "route">, show: SignalShow): boolean {
  if (show === "unfiled") return s.route === "unfiled";
  if (s.route === "unfiled") return false;
  if (show === "off") return s.route === "off";
  return (show === "silent" ? "stopped" : show) === s.state;
}

/** The sources in a state, or every one when none is named. */
export const signalsIn = <S extends Pick<FlowMapSource, "state" | "route">>(sources: ReadonlyArray<S>, show: SignalShow | null): S[] => (show ? sources.filter((s) => signalIn(s, show)) : [...sources]);

/** Every source, and how many are in each state: what the Signals bar, the nav's figure and the Loop's rule count. */
export function signalCounts(sources: ReadonlyArray<Pick<FlowMapSource, "state" | "route">>): Record<SignalShow, number> & { total: number } {
  const c = { total: sources.length } as Record<SignalShow, number> & { total: number };
  for (const k of SIGNAL_SHOWS) c[k] = signalsIn(sources, k).length;
  return c;
}

/** Where a source's problems go, in the row's words: a lane's label, off the flow, or nowhere. */
export function routeWords(route: string, lanes: ReadonlyArray<{ key: string; label: string }>): { label: string; tone: "lane" | "off" | "unfiled" } {
  if (route === "unfiled") return { label: "Not filed", tone: "unfiled" };
  if (route === "off") return { label: "Off the flow", tone: "off" };
  return { label: lanes.find((l) => l.key === route)?.label ?? route, tone: "lane" };
}

/** The order of a source's outcomes in its bar, the order a problem moves through them. */
export const OUTCOME_ORDER = ["queued", "notReady", "running", "waiting", "shipped", "closed", "parked", "failed"] as const;
export const OUTCOME_LABELS: Record<(typeof OUTCOME_ORDER)[number], string> = { queued: "queued", notReady: "not ready", running: "running", waiting: "waiting on a person", shipped: "shipped", closed: "closed", parked: "parked", failed: "failed" };

/** "now", "40m", "4h", "6d": how long since a source's last signal. */
export function sinceWords(at: number | null, now: number): string {
  if (at == null) return "never";
  const m = Math.max(0, Math.round((now - at) / 60_000));
  if (m < 5) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 72 ? `${h}h` : `${Math.round(h / 24)}d`;
}
