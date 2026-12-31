// A run's stations as one strip: the shape every surface born from a flow draws
// around itself (a station's session, a gate's decision, a task, a run card),
// so a person always sees which flow, every station in order, where the run
// stands, where they are, and can step to any station in one click. Pure, so
// web and phone order, name and link the stations the same way.

import { nodeWords, runNodeRows, type RunNodeRow } from "./workflowRun";

export type StationState = "done" | "failed" | "live" | "waiting" | "next";

export type FlowStation = {
  id: string;
  /** The station's name: its label, else its id read as words (`review__review` → "Review"). */
  label: string;
  /** The segment it belongs to, when the flow imports one (`review__review` → "Review"). */
  segment?: string;
  state: StationState;
  /** Where the run stands now, while it is alive. */
  current: boolean;
  /** Where a station opens: its session, else the decision it asked. */
  href?: string;
  /** The conversation that ran it, when one did. */
  sessionId?: string;
  started_at?: number;
  completed_at?: number;
  /** What the station said it did: its result as written (a command's output, an agent's reply), else what it was doing. */
  output?: string;
  /** The verdict it routed on, when one differs from plain success. */
  outcome?: string;
  /** How many times the run passed through it, when more than once (a loop back after a fix). */
  visits?: number;
  /** How many times this stay asked it, when the run asked it again in place (a wait that ran out); its time counts from the first. */
  asks?: number;
  /** Where the run stands in its repository's lease line, on the station running now. */
  lease?: RunNodeRow["lease"];
  /** A fan-out's shared name and this station's part of it, when its label reads `group:member` (`extract:chunk-1`). */
  group?: string;
  member?: string;
};

/** What the strip draws in order: one station, or a fan-out's run of stations folded into one chip. */
export type StationItem = { kind: "one"; index: number } | { kind: "group"; name: string; from: number; to: number; state: StationState; done: number };

/** Where the run's work came from, read before its first station: the session the task was filed from, then the task. */
export type FlowOrigin = { key: "session" | "change" | "task"; label: string; ref?: string; href: string };

export type FlowFocus = { conversationId?: string | null; decisionId?: string | null; nodeId?: string | null };

export type FlowContext = {
  /** The stations the run reached, and the one it stands at, in order. */
  stations: FlowStation[];
  /** Stations of the flow still ahead of where the run stands, in graph order; branches it passed by are left out. */
  ahead: FlowStation[];
  /** The station the run stands at (index), while it is alive. */
  at: number;
  /** The station the viewer is looking at (index): their session, their decision, else where the run stands. */
  focus: number;
  /** The run ran a version of the flow the published graph no longer matches: its order is the run's own history. */
  lineChanged: boolean;
};

const STRUCTURAL = new Set(["start", "exit", "conditional", "parallel_fanout", "parallel_fanin"]);
const WORK = new Set(["agent", "prompt", "call", "command", "human"]);

const words = (id: string) => {
  const w = id.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return w ? w[0].toUpperCase() + w.slice(1) : id;
};

// A label written like an id (`synthesize`, `extract:chunk-1`): lowercase, no spaces. A person's own label keeps its case.
const ID_LIKE = /^[a-z0-9_:.\-]+$/;

/** A node id read as a name: the part after an imported segment's prefix (`ship__rebase` → "Rebase"). */
export function stationName(id: string, label?: string | null): string {
  const l = label?.trim();
  if (l) return ID_LIKE.test(l) ? words(l.replace(/:/g, " ")) : l;
  const at = id.lastIndexOf("__");
  return words(at >= 0 ? id.slice(at + 2) : id);
}

/** A fan-out member's two halves (`extract:chunk-1` → Extract, Chunk 1), read from its label, else its id. */
export function stationGroup(id: string, label?: string | null): { group: string; member: string } | null {
  const raw = (label?.trim() || id).replace(/^.*__/, "");
  const at = raw.indexOf(":");
  if (at <= 0 || at === raw.length - 1) return null;
  const name = (t: string) => (ID_LIKE.test(t) ? words(t) : t.trim());
  return { group: name(raw.slice(0, at)), member: name(raw.slice(at + 1)) };
}

const FOLD: StationState[] = ["failed", "waiting", "live", "next", "done"];

/** The strip's chips: back-to-back stations of one fan-out fold into a single chip whose state is its worst member's. */
export function stationItems(stations: FlowStation[]): StationItem[] {
  const out: StationItem[] = [];
  for (let i = 0; i < stations.length; ) {
    const g = stations[i].group;
    let j = i;
    while (g && j + 1 < stations.length && stations[j + 1].group === g) j++;
    if (j === i) { out.push({ kind: "one", index: i }); i++; continue; }
    const members = stations.slice(i, j + 1);
    const state = FOLD.find((st) => members.some((m) => m.state === st)) ?? "done";
    out.push({ kind: "group", name: g!, from: i, to: j, state, done: members.filter((m) => m.state === "done").length });
    i = j + 1;
  }
  return out;
}

const segmentOf = (id: string): string | undefined => {
  const at = id.indexOf("__");
  return at > 0 ? words(id.slice(0, at)) : undefined;
};

const ALIVE = new Set(["pending", "running", "paused"]);

/**
 * Whether a session's page carries the strip for a run it is tied to. A station's session and the run's own log
 * always do: the flow is where they sit. A session that only started the run (a Workflow tool call mid-conversation)
 * carries it while it runs; once it ends, the run's card in that session's transcript is the record.
 */
export function sessionCarriesRun(run: { status?: string; node_statuses?: any[] }, conversationId: string, isRunLog?: boolean): boolean {
  if (isRunLog || ALIVE.has(run.status ?? "")) return true;
  return (run.node_statuses ?? []).some((n: any) => String(n.session?._id ?? "") === conversationId);
}

/**
 * Whether a row is a station a person would name: work that ran (a session, a decision, a command that took time),
 * anything that failed or is where the run stands, and work not reached yet. A routing node the runner passed
 * through in an instant (a segment's entry, a branch, a pass mark) is plumbing, not a station.
 */
function isStation(r: RunNodeRow, graphType: string | undefined, gateNodeId: string | undefined): boolean {
  const type = graphType ?? r.type;
  // Where the run stands is always a station, even a fan-out waiting on its branches.
  if (r.current) return true;
  if (STRUCTURAL.has(r.id) || (graphType && STRUCTURAL.has(graphType))) return false;
  if (r.status === "failed" || r.id === gateNodeId || r.session || r.session_id) return true;
  if (graphType) return WORK.has(type) && (graphType !== "command" || r.status !== "completed" || took(r) >= 1000 || !!r.outcome && r.outcome !== "success");
  // No graph to say what a node is: it ran as something only if it took time.
  return r.status === "pending" ? false : took(r) >= 1000;
}

const took = (r: RunNodeRow) => (r.started_at != null && r.completed_at != null ? r.completed_at - r.started_at : 0);

/**
 * The run's stations in order. The order is the line's graph while the run stands somewhere that graph still has;
 * once the line was republished without it, the run's own history is the only true order.
 */
export function flowContext(
  run: { _id?: string; status?: string; current_node_id?: string; gate_node_id?: string; gate_decision_id?: string; gate_decision_short_id?: string; gate_decision_status?: string; fail_reason?: string; node_statuses?: any[] } | null | undefined,
  graph?: { nodes?: Array<{ id: string; label?: string; type?: string }> } | null,
  focus: FlowFocus = {},
): FlowContext {
  const empty = { stations: [], ahead: [], at: -1, focus: -1, lineChanged: false };
  if (!run) return empty;
  const alive = ALIVE.has(run.status ?? "");
  // The run stands at its gate only while paused there on an open question; the row keeps the gate (answered) once the
  // run moves on, and an empty gate id means no gate: it stands at its current node.
  const atGate = run.status === "paused" && !!run.gate_node_id && (run.gate_decision_status ?? "pending") === "pending";
  const standing = atGate ? run.gate_node_id : run.current_node_id;
  const graphNodes = graph?.nodes ?? [];
  // The run ran another version of the flow when a station it reached, or the one it stands at, is not in the graph
  // as published now; live or ended, its own history is then the only true order.
  const inGraph = new Set(graphNodes.map((n) => n.id));
  const reachedIds = (run.node_statuses ?? []).filter((n: any) => n.status !== "pending").map((n: any) => n.node_id as string);
  const lineChanged = graphNodes.length > 0 && [...reachedIds, ...(alive && standing ? [standing] : [])].some((id) => !STRUCTURAL.has(id) && !inGraph.has(id));
  const types = new Map(graphNodes.map((n) => [n.id, n.type]));
  const labels = new Map(graphNodes.map((n) => [n.id, n.label]));
  // The run's own history reads in the order its stations started, not the order their statuses were last written.
  const rows = lineChanged
    ? runNodeRows(run, null).sort((a, b) => (a.started_at ?? Infinity) - (b.started_at ?? Infinity))
    : runNodeRows(run, graph);
  const visitsOf = new Map<string, number>((run.node_statuses ?? []).map((n: any) => [n.node_id, n.visits ?? 1]));
  const stations: FlowStation[] = [];
  for (const r of rows) {
    if (!isStation(r, lineChanged ? undefined : types.get(r.id), run.gate_node_id)) continue;
    const isHuman = types.get(r.id) === "human" || r.id === run.gate_node_id;
    const current = alive && r.id === standing;
    const state: StationState = current && run.status === "paused" ? "waiting"
      : current || r.status === "running" ? "live"
      : r.status === "failed" ? "failed"
      : r.status === "completed" ? "done" : "next";
    const sessionId = r.session?._id ?? undefined;
    const handle = sessionId ?? r.session?.session_id ?? r.session_id;
    const decision = isHuman && r.id === run.gate_node_id ? (run.gate_decision_short_id ?? run.gate_decision_id) : undefined;
    const given = labels.get(r.id) ?? (r.label !== r.id && r.label !== nodeWords(r.id) ? r.label : undefined);
    const fan = stationGroup(r.id, given);
    stations.push({
      id: r.id,
      // A row no graph names carries its id as words (nodeWords); here it reads by its station, past the segment prefix.
      label: fan ? `${fan.group} · ${fan.member}` : stationName(r.id, given),
      ...(fan ?? {}),
      segment: segmentOf(r.id),
      state,
      current,
      ...(handle ? { href: `/conversation/${handle}`, sessionId } : decision ? { href: `/decisions/${decision}` } : {}),
      started_at: r.started_at,
      completed_at: r.completed_at,
      output: r.result_preview || r.activity || (r.status === "failed" && r.id === run.current_node_id ? run.fail_reason : undefined) || undefined,
      ...(r.outcome && r.outcome !== "success" && r.outcome !== "failure" ? { outcome: r.outcome } : {}),
      ...((visitsOf.get(r.id) ?? 1) > 1 ? { visits: visitsOf.get(r.id) } : {}),
      ...((r.asks ?? 0) > 1 ? { asks: r.asks } : {}),
      ...(r.lease ? { lease: r.lease } : {}),
    });
  }
  // What happened leads, in the order it ran; what has not happened folds: a station not reached that the graph lists
  // before the last one reached is a branch the run passed by, and the rest are still ahead.
  const graphAt = new Map(graphNodes.map((n, i) => [n.id, i]));
  const lastReached = stations.reduce((last, s) => (s.state !== "next" ? Math.max(last, graphAt.get(s.id) ?? -1) : last), -1);
  // An ended run has nothing ahead: what it never reached is simply not part of it.
  const ahead = alive ? stations.filter((s) => s.state === "next" && (graphAt.get(s.id) ?? Infinity) > lastReached) : [];
  const shown = stations.filter((s) => s.state !== "next");
  stations.length = 0;
  stations.push(...shown);
  const at = stations.findIndex((s) => s.current);
  const mine = stations.findIndex((s) =>
    (!!focus.conversationId && s.sessionId === focus.conversationId) ||
    (!!focus.nodeId && s.id === focus.nodeId) ||
    (!!focus.decisionId && s.id === run.gate_node_id && (focus.decisionId === run.gate_decision_id || focus.decisionId === run.gate_decision_short_id)));
  return { stations, ahead, at, focus: mine >= 0 ? mine : at >= 0 ? at : stations.length - 1, lineChanged };
}

/** The station before or after `from`: what the step arrows go to. One with a session or decision opens it; one
 *  without opens in place, so every station of the run can be read, back to the first. */
export function stepTarget(ctx: FlowContext, from: number, dir: -1 | 1): number {
  const i = from + dir;
  return i >= 0 && i < ctx.stations.length ? i : -1;
}

/** Where the run's work came from: the session its task was filed from (with its title when known), then the change it is an attempt at, else the task. */
export function flowOrigin(
  run: { task_short_id?: string; task_title?: string; change_short_id?: string | null; change_title?: string | null; task_origin_conversation_id?: string } | null | undefined,
  originTitle?: string | null,
): FlowOrigin[] {
  const out: FlowOrigin[] = [];
  if (!run) return out;
  if (run.task_origin_conversation_id) out.push({ key: "session", label: originTitle?.trim() || "Where it started", href: `/conversation/${run.task_origin_conversation_id}` });
  if (run.change_short_id) out.push({ key: "change", label: run.change_title?.trim() || run.change_short_id, ref: run.change_short_id, href: `/changes/${run.change_short_id}` });
  else if (run.task_short_id) out.push({ key: "task", label: run.task_title?.trim() || run.task_short_id, ref: run.task_short_id, href: `/tasks/${run.task_short_id}` });
  return out;
}

const RUN_WORDS: Record<string, string> = { pending: "starting", running: "running", paused: "waiting", completed: "finished", failed: "stopped" };

/** Where the run stands, in a few words ("waiting at Decide"), and the state its tone follows. */
export function runStanding(run: { status?: string }, ctx: FlowContext): { words: string; state: StationState } {
  const where = ctx.at >= 0 ? ctx.stations[ctx.at] : null;
  const last = ctx.stations[ctx.stations.length - 1];
  const status = run.status ?? "";
  return {
    // A finished run says only that; a stopped one names where it stopped.
    words: `${RUN_WORDS[status] ?? status}${where ? ` at ${where.label}` : status === "failed" && last ? ` after ${last.label}` : ""}`,
    state: where?.state ?? (status === "failed" ? "failed" : status === "completed" ? "done" : "next"),
  };
}

/** Where a station sits in its run, for a person: the step number it is among the stations reached so far, its name,
 *  and what follows it: every branch while it is still open (a gate's answers read as alternatives, not a sequence),
 *  the one station the run went on to once it has moved past, nothing when the run ended there. */
export type FlowPlace = { step: number; reached: number; label: string; state: StationState; next: string[] };

type Edge = { from: string; to: string; label?: string };

/** The stations a node leads to, passing through structural nodes (a conditional, a fan-out): each branch once. */
export function nextStations(graph: { nodes?: Array<{ id: string; label?: string; type?: string }>; edges?: Edge[] } | null | undefined, nodeId: string): Array<{ id: string; name: string }> {
  if (!graph?.edges?.length) return [];
  const nodes = new Map((graph.nodes ?? []).map((n) => [n.id, n]));
  const out: Array<{ id: string; name: string }> = [];
  const seen = new Set<string>([nodeId]);
  const walk = (from: string, depth: number) => {
    for (const e of graph.edges!) {
      if (e.from !== from || seen.has(e.to)) continue;
      seen.add(e.to);
      const n = nodes.get(e.to);
      if (n && STRUCTURAL.has(n.type ?? "") && n.type !== "exit" && depth < 6) { walk(e.to, depth + 1); continue; }
      const name = n?.type === "exit" ? `ends: ${stationName(e.to, n?.label)}` : stationName(e.to, n?.label);
      if (!out.some((o) => o.name === name)) out.push({ id: e.to, name });
    }
  };
  walk(nodeId, 0);
  return out;
}

/** The station the run went to after leaving `s`: the first of its own branches to start since, else the first station
 *  of any kind to (a branch can lead through a node that is not a station). Read by time, since a run that looped back
 *  went to a station the graph lists earlier. */
function wentTo(ctx: FlowContext, s: FlowStation, branchIds: string[]): string | undefined {
  const left = s.completed_at ?? s.started_at;
  if (left == null) return undefined;
  const since = ctx.stations.filter((x) => x.id !== s.id && x.started_at != null && x.started_at >= left).sort((a, b) => a.started_at! - b.started_at!);
  return (since.find((x) => branchIds.includes(x.id)) ?? since[0])?.label;
}

/** The viewer's station (ctx.focus) as a numbered step of the run. `open`: the card still waits on its answer, so
 *  every branch is still possible; an answered one names only where the run went. */
export function flowPlace(ctx: FlowContext, graph: Parameters<typeof nextStations>[0], open: boolean): FlowPlace | null {
  const s = ctx.stations[ctx.focus];
  if (!s) return null;
  const branches = nextStations(graph, s.id);
  const went = s.current ? undefined : wentTo(ctx, s, branches.map((b) => b.id));
  const next = s.current ? (open ? (branches.length ? branches.map((b) => b.name) : ctx.ahead.slice(0, 1).map((x) => x.label)) : []) : went ? [went] : [];
  return { step: ctx.focus + 1, reached: ctx.stations.length, label: s.label, state: s.state, next };
}
