// A flow as its own stations (docs/architecture/flows.md FL2, FL6): the
// parsed graph, segments expanded, folded back so each segment reads as one
// station, in the order work first reaches each from the start, with the path
// a change takes when every station passes. The CLI's pool (`cast flow ls`,
// `cast flow show`) and the web's (the Flows view, the flow widgets) read
// flows through this one function. Pure.
import { LIBRARY_FLOW_GRAPHS } from "./libraryFlowGraphs.generated";

/** The id prefix a segment's stations take inside the graph that uses it (parser.ts SEGMENT_SEP). */
export const SEGMENT_SEP = "__";

/** The subagent that writes a station's decision: it reads the base presenter (presenter.md) before its own prompt. */
export const PRESENTER_SUBAGENT = "presenter";

/** The name a session calls a subagent node by: its id inside its segment, in Claude's agent-name form. */
export function subagentName(id: string): string {
  const at = id.lastIndexOf(SEGMENT_SEP);
  return (at < 0 ? id : id.slice(at + SEGMENT_SEP.length)).replace(/_/g, "-");
}

export type FlowNodeIn = {
  id: string;
  label: string;
  type: string;
  shape?: string;
  backend?: string;
  agent?: string;
  segment?: string;
  segment_label?: string;
  /** On a segment's entry: its own graph's description, what the segment does. */
  segment_description?: string;
  segment_flow?: string;
  segment_entry?: boolean;
  segment_exit?: "done" | "stop";
  /** A slot: what the segment here must do. Empty until a flow that extends this one fills it. */
  slot?: string;
  /** Steps the flow wrote in place for this segment (a filled slot), not a flow of the pool. */
  segment_generated?: boolean;
  /** An exit that ends the run on purpose, in these words. */
  stop?: string;
  /** How many times a run may enter the node (a way back to the session, usually); the next visit ends the run. */
  max_visits?: number;
  /** Seconds the node may run: a run card's deadline for its wait. */
  timeout?: number;
  /** An exit the machine caused, not the change (a check it could not run): running again can help. */
  machine?: boolean;
  /** Bookkeeping that finishes the stage before it (`fold=true`): drawn as part of that stage. */
  fold?: boolean;
  /** A side-route person's step: what makes a run ask, finishing "Asks you if …" (`asks_if="it edits CI"`). */
  asks_if?: string;
  /** A subagent: the station whose session may start it (drawn on that step, never as a step). */
  subagent_of?: string;
};
export type FlowEdgeIn = { from: string; to: string; label?: string; condition?: string };

/** `parallel`: a fan-out whose branches run side by side until they join (`join`). */
export type FlowStationKind = "agent" | "script" | "person" | "segment" | "call" | "parallel" | "join";

export type FlowStation = {
  id: string;
  label: string;
  kind: FlowStationKind;
  /** For a segment, the flow it runs and how many stations that is. */
  flow?: string;
  steps?: number;
  /** A slot: what it must do, and how it is filled (empty until a flow extending this one fills it). */
  slot?: { does: string; filled: "empty" | "default" | "generated" };
  /** Where it sends work: the station (or end) by label, and the words for when. */
  next: Array<{ to: string; toId: string; when: string | null }>;
  /** On the path a change takes when every station passes. */
  main: boolean;
  /** Done by the session the change came from (`backend=subject`, flows.md FL4), not by a hand of the run's. */
  subject?: true;
};

export type FoldedFlow = {
  stations: FlowStation[];
  /** How the flow can end, by label. */
  ends: string[];
  /** The segments it uses, by slug. */
  uses: string[];
  /** The main path's stations in the order a passing run reaches them, a fan-out's branches right after it. Absent on a
   *  pool snapshot folded before it existed. */
  path?: string[];
};

/** A flow in the pool: what a picker lists and what a graph draws. */
export type PoolFlowSummary = FoldedFlow & {
  slug: string;
  kind: "line" | "segment";
  label: string;
  description: string | null;
  takes: string[];
};

export const segmentTopOf = (id: string) => id.split(SEGMENT_SEP)[0];

/** A graph with its start sent one way only: that edge, and what it reaches. A run whose facts decide the start carries
 *  this (cli workflow/startFacts.ts), and so does a repository's report of its flow. */
export function sentOneWay<N extends { id: string }, E extends { from: string; to: string }>(graph: { nodes: ReadonlyArray<N>; edges: ReadonlyArray<E> }, edge: E): { nodes: N[]; edges: E[] } {
  const edges = graph.edges.filter((e) => e.from !== edge.from || e === edge);
  const kept = new Set([edge.from]);
  for (let frontier = [edge.from]; frontier.length; ) {
    frontier = edges.filter((e) => frontier.includes(e.from) && !kept.has(e.to)).map((e) => e.to);
    frontier.forEach((id) => kept.add(id));
  }
  return { nodes: graph.nodes.filter((n) => kept.has(n.id)), edges: edges.filter((e) => kept.has(e.from) && kept.has(e.to)) };
}

/** One attribute of a DOT source's `graph [...]` line, quoted or bare, for the few a pool reads without parsing. */
export function flowGraphAttr(source: string | null | undefined, key: string): string | null {
  const m = source?.match(new RegExp(`graph\\s*\\[[^\\]]*\\b${key}\\s*=\\s*(?:"([^"]*)"|([\\w.-]+))`));
  return m ? (m[1] ?? m[2] ?? null) : null;
}

/**
 * One graph attribute as the flow runs with it, for a reader holding no parser: the source's own, else, for a variant
 * that leaves it unset, the library flow its `extends` names (cli parser.ts inherit: a variant's graph attributes
 * override its base's one by one). Codecast's own Change is only `graph [extends="change"]` plus its stations, and it
 * takes a branch and is a line because the library's Change is. Only a bare name reads the library (the parser reads a
 * name with `.cast` or a path as a file beside the variant), and a repository file of that name beside it, or a flow
 * only the team's pool holds, is not known here: then the source's own attributes are all that reads. `extends` and
 * `serves` are a file's own.
 */
export function flowRunAttr(source: string | null | undefined, key: string): string | null {
  const own = flowGraphAttr(source, key);
  if (own !== null || key === "extends" || key === "serves") return own;
  const base = flowGraphAttr(source, "extends");
  return base && /^[\w-]+$/.test(base) && Object.prototype.hasOwnProperty.call(LIBRARY_FLOW_GRAPHS, base) ? LIBRARY_FLOW_GRAPHS[base][key] ?? null : null;
}

/** The flows a DOT source composes as segments (`flow="<slug>"` on a node), by slug, each once, for a reader holding no parser. */
export function flowSegmentSlugs(source: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const m of (source ?? "").matchAll(/(?:^|[\s,;[])flow\s*=\s*(?:"([\w.-]+)"|([\w.-]+))/g)) out.add((m[1] ?? m[2]!).replace(/\.cast$/, ""));
  return [...out];
}

/**
 * Whether a flow's source takes a session's change, for a reader holding no parser: it takes a branch and is either a
 * whole flow (`kind="line"`) or lands the branch itself (a station runs the ship segment), as a flow a session writes
 * for its own change does.
 */
export function sourceTakesSessionChange(source: string | null | undefined): boolean {
  if (!/\bbranch\b/.test(flowRunAttr(source, "takes") ?? "")) return false;
  return flowRunAttr(source, "kind") === "line" || /\bflow\s*=\s*"?ship(?:"|[\s,;\]])/.test(source ?? "");
}

/**
 * Whether a flow's runs may start in any repository, so a save ties it to none (convex workflows.repository): its graph
 * says so (`graph [repository="any"]`), or it takes a branch, which is already in the repository it belongs to (the
 * library's Change, a team's variants of it, and segments such as Review that run on one alone).
 */
export const sourceRunsAnywhere = (source: string | null | undefined): boolean =>
  flowRunAttr(source, "repository") === "any" || /\bbranch\b/.test(flowRunAttr(source, "takes") ?? "");

/** The nodes a source fills with steps it writes in place (`subgraph <node> { ... }`), for a reader holding no parser. */
export function flowFills(source: string | null | undefined): string[] {
  return [...new Set([...(source ?? "").matchAll(/(?:^|[\s{;])subgraph\s+(?:"([^"]+)"|([\w-]+))\s*\{/g)].map((m) => m[1] ?? m[2]))];
}

/** One attribute of every node a source declares (`<node> [key="value"]`), by node id, for a reader holding no parser. */
export function flowNodeAttrOf(source: string | null | undefined, key: string): Record<string, string> {
  const out: Record<string, string> = {};
  const attr = new RegExp(`\\b${key}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([\\w.-]+))`);
  for (const m of (source ?? "").matchAll(/(?:^|[\s{;])(?:"([^"]+)"|([\w-]+))\s*\[((?:[^\]"]|"(?:[^"\\]|\\.)*")*)\]/g)) {
    const hit = m[3].match(attr);
    if (hit) out[m[1] ?? m[2]] = (hit[1] ?? hit[2]).replace(/\\"/g, '"');
  }
  return out;
}

/** The slots a source declares (`<node> [slot="what it must do"]`), by node id. */
export const flowSlotsOf = (source: string | null | undefined): Record<string, string> => flowNodeAttrOf(source, "slot");

/** A graph the team's pool may hold (FL2, FL5): it says what kind of flow it is, and it is no session's draft. */
export function publishableFlowSource(source: string | null | undefined): boolean {
  const kind = flowGraphAttr(source, "kind");
  return (kind === "line" || kind === "segment") && !flowGraphAttr(source, "draft");
}

function kindOf(n: FlowNodeIn): FlowStationKind {
  if (n.segment_entry || n.slot) return "segment";
  if (n.type === "parallel_fanout") return "parallel";
  if (n.type === "parallel_fanin") return "join";
  if (n.type === "human") return "person";
  if (n.type === "command") return "script";
  if (n.type === "call") return "call";
  return "agent";
}

/** Words for when an edge is taken: its option label, else its condition, else nothing (always). */
export function edgeWhen(e: Pick<FlowEdgeIn, "label" | "condition">): string | null {
  if (e.label) return e.label.replace(/^\[\w+\]\s*/, "").split("::")[0].trim();
  if (!e.condition) return null;
  return e.condition.replace(/\s+/g, " ").trim();
}

const PASS = /\boutcome\s*=\s*success\b|=\s*approve\b|=\s*true\b|=\s*done\b|=\s*ready\b/g;
const FAIL = /failure|!=\s*true\b|!=\s*ready\b|reject|changes|blocked|needs_context|\bnone\b|\bnot\s/g;

/** How much an edge reads as the way a passing station goes on: its condition's pass words less its fail words; a side route's own label counts against it, a gate's first option for it. */
export function passScore(e: Pick<FlowEdgeIn, "label" | "condition">): number {
  const c = e.condition ?? "";
  let score = (c.match(PASS)?.length ?? 0) - (c.match(FAIL)?.length ?? 0);
  if (e.label && /^\[\w+\]/.test(e.label)) score += /^\[(s|a|y)\]/i.test(e.label) ? 2 : -1;
  else if (e.label) score -= 2;
  return score;
}

/** The graph as its own stations: a segment's stations fold into the node that named it. */
export function foldFlow(nodes: ReadonlyArray<FlowNodeIn>, edges: ReadonlyArray<FlowEdgeIn>): FoldedFlow {
  const top = new Map<string, FlowNodeIn>();
  const steps = new Map<string, number>();
  for (const n of nodes) {
    // A subagent is a helper of its station's session, never a station (flowDiagram draws it on that step).
    if (n.subagent_of) continue;
    const t = segmentTopOf(n.id);
    if (t === n.id) top.set(t, n);
    else if (!n.segment_exit && n.type !== "exit") steps.set(t, (steps.get(t) ?? 0) + 1);
  }
  const outOf = new Map<string, Array<{ to: string; when: string | null; score: number; success: boolean }>>();
  for (const e of edges) {
    const from = segmentTopOf(e.from);
    const to = segmentTopOf(e.to);
    if (from === to) continue;
    const list = outOf.get(from) ?? [];
    const when = edgeWhen(e);
    if (!list.some((x) => x.to === to && x.when === when)) list.push({ to, when, score: passScore(e), success: /\boutcome\s*=\s*success\b/.test(e.condition ?? "") });
    outOf.set(from, list);
  }
  const start = [...top.values()].find((n) => n.type === "start");
  const order: string[] = [];
  const seen = new Set<string>();
  const queue = start ? [start.id] : [];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    for (const { to } of outOf.get(id) ?? []) if (!seen.has(to)) queue.push(to);
  }
  for (const id of top.keys()) if (!seen.has(id)) order.push(id);
  // The main path: from the start, the edge a passing station takes; an end only when nothing else is left.
  const main = new Set<string>();
  const path: string[] = [];
  // The subject's own stations (backend=subject: the session the change came from fixes what a stage found) are a way back, never the way on.
  // An end comes after any station, unless its edge is the station's only `outcome = success`: a station only another
  // outcome reaches never outranks where a success goes.
  const exit = (id: string) => top.get(id)?.type === "exit";
  const best = (list: ReadonlyArray<{ to: string; score: number; success: boolean }>) => {
    const ends = !list.some((x) => x.success && !exit(x.to));
    const rank = (x: (typeof list)[number]) => x.score - (exit(x.to) && !(ends && x.success) ? 10 : 0) - (top.get(x.to)?.backend === "subject" ? 20 : 0);
    return [...list].sort((a, b) => rank(b) - rank(a))[0]?.to;
  };
  for (let at = start?.id; at && !main.has(at); ) {
    main.add(at);
    path.push(at);
    // A fan-out runs every branch: each branch's stations are on the path up to the join, and the path goes on there.
    if (top.get(at)?.type === "parallel_fanout") {
      let join: string | undefined;
      for (const first of (outOf.get(at) ?? []).map((x) => x.to)) {
        for (let b: string | undefined = first; b && !main.has(b); ) {
          if (top.get(b)?.type === "parallel_fanin") { join ??= b; break; }
          main.add(b);
          path.push(b);
          b = best((outOf.get(b) ?? []).filter((x) => !main.has(x.to)));
        }
      }
      at = join;
      continue;
    }
    at = best((outOf.get(at) ?? []).filter((x) => !main.has(x.to)));
  }
  const label = (id: string) => top.get(id)?.label ?? id;
  const stations: FlowStation[] = [];
  const ends: string[] = [];
  const uses = new Set<string>();
  for (const id of order) {
    const n = top.get(id);
    if (!n || n.type === "start") continue;
    if (n.type === "exit") { ends.push(n.label); continue; }
    if (n.segment_flow) uses.add(n.segment_flow);
    stations.push({
      id,
      label: n.label,
      kind: kindOf(n),
      ...(n.segment_entry ? { flow: n.segment_flow, steps: steps.get(id) ?? 0 } : {}),
      // A segment written in place reads as a filled slot, its words those of the slot when the graph names them.
      ...(n.slot || (n.segment_entry && n.segment_generated) ? { slot: { does: n.slot ?? "", filled: !n.segment_entry ? "empty" as const : n.segment_generated ? "generated" as const : "default" as const } } : {}),
      next: (outOf.get(id) ?? []).map((x) => ({ to: label(x.to), toId: x.to, when: x.when })),
      main: main.has(id),
      ...(n.backend === "subject" ? { subject: true as const } : {}),
    });
  }
  // A stop inside a segment ends the run there: the flow's end too.
  for (const n of nodes) if (n.type === "exit" && n.segment && !ends.includes(n.label)) ends.push(n.label);
  return { stations, ends, uses: [...uses], path: path.filter((id) => top.get(id)?.type !== "start" && top.get(id)?.type !== "exit") };
}

/** A flow's main path in words: its passing stations joined by arrows, and how many sit on side routes. */
export function flowPathWords(f: Pick<FoldedFlow, "stations">): { path: string; side: number } {
  const main = f.stations.filter((s) => s.main && s.kind !== "join");
  // A fan-out reads as one step: its own name when the graph gives it one, else its branches joined by "+".
  const branchOf = new Set(f.stations.filter((s) => s.kind === "parallel").flatMap((s) => s.next.map((n) => n.toId)));
  const words: string[] = [];
  for (const s of main) {
    if (branchOf.has(s.id)) continue;
    words.push(s.kind === "parallel" && (!s.label || s.label === s.id) ? s.next.map((n) => n.to).join(" + ") : s.label);
  }
  const counted = f.stations.filter((s) => s.kind !== "join");
  return { path: words.join(" → "), side: counted.length - main.length };
}

/** The flow a workspace's sessions ship through when it has set none. */
export const CHANGE_FLOW_SLUG = "change";

/** Flows the library no longer ships, each with what replaced it: a run or a variant naming one is pointed there. */
const RETIRED_FLOWS: Readonly<Record<string, string>> = {
  "quick-change": `${CHANGE_FLOW_SLUG} (Ship), which asks a person only when the change edits CI`,
};

/** Why a flow name no longer resolves, in one line naming its replacement; null for a name the library never retired. */
export const retiredFlowLine = (slug: string): string | null =>
  Object.prototype.hasOwnProperty.call(RETIRED_FLOWS, slug) ? `${slug} is no longer in the library: use ${RETIRED_FLOWS[slug]}` : null;

/** A pool without the flows its team retired (teams.retired_flows, `cast flow retire`): what `cast flow ls`, session
 *  start's <flows> line and the Flows page list. A repository's own flow of that name stays, since its checkout names
 *  it; a run already on a retired flow is untouched. */
export function unretired<F extends { slug: string; where?: string; /** Its name where `slug` sets it apart (web flowPool AppFlow). */ runs_as?: string }>(pool: ReadonlyArray<F>, retired: ReadonlyArray<string> | null | undefined): F[] {
  const out = new Set(retired ?? []);
  return out.size ? pool.filter((f) => f.where === "repo" || !out.has(f.runs_as ?? f.slug)) : pool.slice();
}

/** Can a session's own change run through it? A flow that takes a branch can (the run freezes the session's edits onto one). */
export const takesSessionChange = (flow: { takes: ReadonlyArray<string> }) => flow.takes.includes("branch");

/** The Ship of a personal workspace: reviewed, landed on main and deployed the way the project's docs say, with no pull request. */
export const PERSONAL_FLOW_SLUG = "personal";

/**
 * A pool in its workspace's terms. A personal workspace (a directory no team shares, no --team) ships through
 * `personal` in place of the shipped `change`, unless the repository has its own `change`, which still wins; a team's
 * pool never offers the shipped `personal`.
 */
export function workspacePool<F extends { slug: string; where?: string }>(pool: ReadonlyArray<F>, personal: boolean): F[] {
  const shipped = (slug: string) => (f: F) => f.slug === slug && f.where === "shipped";
  // A repository's own `change` is its Ship in every workspace, so the shipped personal one is not offered beside it.
  if (!personal || pool.some((f) => f.slug === CHANGE_FLOW_SLUG && f.where === "repo")) return pool.filter((f) => !shipped(PERSONAL_FLOW_SLUG)(f));
  return pool.some(shipped(PERSONAL_FLOW_SLUG)) ? pool.filter((f) => !shipped(CHANGE_FLOW_SLUG)(f)) : pool.slice();
}

/** The flow a name runs in a pool: `change` is the personal Ship where the pool has no `change` (a personal workspace's, workspacePool). */
export function shipFlowSlug(pool: ReadonlyArray<{ slug: string }>, slug: string): string {
  return slug === CHANGE_FLOW_SLUG && !pool.some((f) => f.slug === CHANGE_FLOW_SLUG) && pool.some((f) => f.slug === PERSONAL_FLOW_SLUG) ? PERSONAL_FLOW_SLUG : slug;
}

/** The workspace's default flow out of a pool (flows.md FL4): the slug it set when that flow is in the pool and takes a
 *  session's change, else Change (the personal Ship in a personal workspace's pool), else the first that does. The
 *  web's pickers and a nameless `cast flow run` both read it. */
export function defaultFlowOf<F extends { slug: string; takes: ReadonlyArray<string> }>(pool: ReadonlyArray<F>, workspaceSlug: string | null | undefined): F | null {
  const ok = (slug: string | null | undefined) => {
    const f = slug ? pool.find((p) => p.slug === shipFlowSlug(pool, slug)) : undefined;
    return f && takesSessionChange(f) ? f : null;
  };
  return ok(workspaceSlug) ?? ok(CHANGE_FLOW_SLUG) ?? pool.find(takesSessionChange) ?? null;
}

/**
 * A flow as a person reads it: its label (the graph's `label`), else the name
 * it is keyed by. The name stays the key everywhere (run creation, line slugs,
 * each run's worktree), so only what is shown reads the label.
 */
export function flowName(f: { label?: string | null; name?: string | null; slug?: string | null }, fallback = "run"): string {
  return f.label?.trim() || f.name?.trim() || f.slug?.trim() || fallback;
}

/**
 * The library flow a flow is a variant of, by slug: the base a session save
 * named (`workflows.variant_of`), else the graph's `extends` file without its
 * `.cast`. Null for a flow that extends nothing.
 */
export function flowBase(f: { variant_of?: string | null; source?: string | null }): string | null {
  if (f.variant_of) return f.variant_of;
  const ext = flowGraphAttr(f.source, "extends");
  return ext ? ext.split("/").pop()!.replace(/\.cast$/, "") || null : null;
}

/** The span of a DOT source's first `graph [...]` list, quotes respected: [start of the list's contents, its closing bracket]. */
function graphAttrSpan(source: string): [number, number] | null {
  const m = /(^|[\s{;])graph\s*\[/m.exec(source);
  if (!m) return null;
  const open = m.index + m[0].length;
  let quoted = false;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (quoted) { if (ch === "\\") i++; else if (ch === '"') quoted = false; continue; }
    if (ch === '"') quoted = true;
    else if (ch === "]") return [open, i];
  }
  return null;
}

/** One `key=value` pair of an attribute list, as written. */
const ATTR_RE = /([A-Za-z_][\w.-]*)\s*=\s*("(?:[^"\\]|\\.)*"|[^\s,;\]]+)/g;

/**
 * The source with its graph attributes set (a string) or dropped (null),
 * every other byte as written. A source with no `graph [...]` gets one after
 * its opening brace. Used when a session's graph is saved to the library
 * (convex flowLibrary.save): its kind and label set, its draft mark dropped.
 */
export function withGraphAttrs(source: string, set: Record<string, string | null>): string {
  const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
  const span = graphAttrSpan(source);
  const pairs: Array<[string, string]> = [];
  if (span) for (const m of source.slice(span[0], span[1]).matchAll(ATTR_RE)) pairs.push([m[1], m[2]]);
  const out = pairs.filter(([k]) => !(k in set));
  for (const [k, v] of Object.entries(set)) if (v !== null) out.push([k, q(v)]);
  const list = out.map(([k, v]) => `${k}=${v}`).join(", ");
  if (span) return source.slice(0, span[0]) + list + source.slice(span[1]);
  if (!list) return source;
  const brace = source.indexOf("{");
  if (brace < 0) return source;
  return `${source.slice(0, brace + 1)}\n  graph [${list}]${source.slice(brace + 1)}`;
}
