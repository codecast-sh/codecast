// The pool of flows as the app reads it (docs/architecture/flows.md FL2,
// FL6): the flows the CLI ships (a generated snapshot, shippedFlows.generated.ts)
// and the workflows pushed to the store (the viewer's own, and the flows
// teammates published to the workspace's pool, workflows.webPool). Each reads through the one fold
// (shared/contracts/flowPool.ts) the CLI's `cast flow ls` uses, so both say
// the same stations in the same order. Pure: no store, no React.
import { CHANGE_FLOW_SLUG, PERSONAL_FLOW_SLUG, defaultFlowOf, flowBase, flowFills, flowNodeAttrOf, flowRunAttr, flowPathWords, flowSlotsOf, foldFlow, publishableFlowSource, retiredFlowLine, segmentTopOf, sentOneWay, takesSessionChange, workspacePool, type FlowEdgeIn, type FlowNodeIn, type PoolFlowSummary } from "@codecast/shared/contracts/flowPool";
import type { RepoFlow } from "@codecast/shared/contracts/repoFlows";
import { SHIPPED_FLOWS } from "./shippedFlows.generated";
import { sourceSaysOwnResults } from "@codecast/shared/contracts/ownResults";
import { DEFAULT_LINE_SLUG, DEFAULT_STEPS_LABEL } from "@codecast/shared/contracts/lineSlug";
import { stationsOfNodes, type FlowStations, type StationDetail } from "./flowStations";

export type ShippedFlow = PoolFlowSummary & { name: string; nodes: FlowNodeIn[]; edges: FlowEdgeIn[]; /** The flow it extends, as the generator reads it (cli workflow/flowPool.ts PoolFlow). */ extends?: string | null; /** A personal Ship (ownRound.ts): its source says `own_results=true`. */ own_results?: boolean };

export type AppFlow = ShippedFlow & {
  /** `team`: published to a team's pool; `pushed`: the viewer's own; `repo`: the session's repository's own (`.codecast/flows`). */
  where: "shipped" | "pushed" | "team" | "repo";
  /** The pushed row, for a flow the team published. */
  workflowId: string | null;
  /** For a repository's own flow: the repository (`owner/name`), and the name `cast flow run` takes there when `slug`
   *  sets it apart from another repository's flow of that name (workspaceRepoFlows). */
  repository?: string;
  runs_as?: string;
  /** For a shipped flow listed beside a repository's own of its name: the repositories that still run it. */
  runs_in?: ReadonlyArray<string>;
  /** The library flow it extends, by slug. */
  base?: string | null;
  /** Each station's words and settings, from the row it was pushed as. A shipped flow's load on demand (flowStations). */
  stationDetails?: FlowStations | null;
  /** On a repository's own flow whose start it decided: the facts that sent it one way (shared repoFlows.ts). */
  facts?: Record<string, string>;
};

/** A pushed workflows row, as much of it as the pool reads. */
export type PushedFlowRow = {
  _id: string;
  slug: string;
  name: string;
  source?: string | null;
  workspace?: string | null;
  /** The graph's own label, for a row that carries no source to read it from. */
  label?: string | null;
  kind?: "line" | "segment" | null;
  /** The nodes the graph fills with steps it wrote in place, for a row that carries no source. */
  fills?: ReadonlyArray<string> | null;
  variant_of?: string | null;
  /** `library`: the person saved it there, and their library runs run it. */
  runs_from?: string | null;
  nodes: ReadonlyArray<{ id: string; label: string; type: string; shape?: string } & StationDetail>;
  edges: ReadonlyArray<{ from: string; to: string; label?: string; condition?: string }>;
};

const titleOf = (slug: string) => slug.replace(/[-_]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());

/** A pushed row in the pool's terms. Its stored nodes carry no segment fields, so its segments read from their ids. */
export function pushedFlow(row: PushedFlowRow): AppFlow {
  // A segment the graph wrote in place, and a slot it declares, read from its source (or the row's own list).
  const fills = new Set(row.fills ?? flowFills(row.source));
  const slots = flowSlotsOf(row.source);
  // A stored node carries no backend, visit limit or stop: the session's own stations, their limits and the run's
  // deliberate ends read from the source.
  const backends = flowNodeAttrOf(row.source, "backend");
  const maxVisits = flowNodeAttrOf(row.source, "max_visits");
  const machine = flowNodeAttrOf(row.source, "machine");
  const fold = flowNodeAttrOf(row.source, "fold");
  const asksIf = flowNodeAttrOf(row.source, "asks_if");
  const stops = flowNodeAttrOf(row.source, "stop");
  const subagentOf = flowNodeAttrOf(row.source, "subagent_of");
  const nodes: FlowNodeIn[] = row.nodes.map((n) => {
    const top = segmentTopOf(n.id);
    const entry = top === n.id && row.nodes.some((x) => x.id.startsWith(`${n.id}__`));
    const written = fills.has(top);
    // A segment's exit is the one step inside it whose every route leaves it (parser.ts expandFlows writes it so).
    const out = top !== n.id ? row.edges.filter((e) => e.from === n.id) : [];
    const exit = out.length > 0 && out.every((e) => segmentTopOf(e.to) !== top) ? (out.every((e) => /\boutcome\s*=\s*failure\b/.test(e.condition ?? "")) ? "stop" : "done") : null;
    return {
      id: n.id, label: n.label, type: n.type, shape: n.shape,
      // The source's word, else the stored node's own (a flow whose source names its station in a file it extends).
      ...(backends[n.id] ?? (n as { backend?: string }).backend ? { backend: backends[n.id] ?? (n as { backend?: string }).backend } : {}),
      ...(Number(maxVisits[n.id]) > 0 ? { max_visits: Number(maxVisits[n.id]) } : {}),
      ...(machine[n.id] === "true" ? { machine: true } : {}),
      ...(fold[n.id] === "true" ? { fold: true } : {}),
      ...(asksIf[n.id] ? { asks_if: asksIf[n.id] } : {}),
      ...(stops[n.id] ? { stop: stops[n.id] } : {}),
      ...(subagentOf[n.id] ? { subagent_of: subagentOf[n.id] } : {}),
      ...(top !== n.id ? { segment: top } : {}),
      ...(exit ? { segment_exit: exit } : {}),
      ...(entry ? { segment_entry: true, ...(written ? {} : { segment_flow: n.id }) } : {}),
      ...(written ? { segment_generated: true } : {}),
      ...(top === n.id && slots[n.id] ? { slot: slots[n.id] } : {}),
    };
  });
  const edges = row.edges.map((e) => ({ ...e }));
  // A variant's graph attributes are its base's where it sets none (Codecast's Change only extends the library's).
  const takes = flowRunAttr(row.source, "takes");
  return {
    slug: row.slug,
    name: row.name,
    kind: (row.kind ?? flowRunAttr(row.source, "kind")) === "segment" ? "segment" : "line",
    label: row.label ?? flowRunAttr(row.source, "label") ?? titleOf(row.name),
    description: flowRunAttr(row.source, "description"),
    takes: takes ? takes.split(/[\s,]+/).filter(Boolean) : ["task"],
    ...foldFlow(nodes, edges),
    nodes,
    edges,
    where: row.workspace?.startsWith("team:") ? "team" : "pushed",
    workflowId: row._id,
    base: flowBase(row),
    stationDetails: stationsOfNodes(row.nodes),
    ...(sourceSaysOwnResults(row.source) ? { own_results: true } : {}),
  };
}

/** A repository's own flow as a pool takes it: the report's, with the repository it came from. */
export type OwnFlow = RepoFlow & { repository?: string; runs_as?: string; /** A shipped flow, named beside a repository's own of its name (workspaceRepoFlows). */ shipped?: true; runs_in?: ReadonlyArray<string> };
/** One repository's report: a checkout's, or its default branch's in a workspace (`space`; convex repoFlows.ts). */
export type RepoFlowsRow = { _id: string; root: string; repository: string; flows: RepoFlow[]; updated_at: number; space?: string; /** A checkout's report, standing in for a default branch no machine has reported yet. */ stand_in?: boolean };

// Every pill and picker asks for the same rows' flows; the pool is memoized on their identity (appPool).
const ownMemo = new WeakMap<RepoFlow, { key: string; flow: OwnFlow }[]>();
function ownFlow(f: RepoFlow, repository: string | null, slug: string, uses?: ReadonlyMap<string, string>, runsIn: ReadonlyArray<string> = []): OwnFlow {
  const key = JSON.stringify([repository, slug, [...(uses ?? [])].sort(), runsIn]);
  const held = ownMemo.get(f)?.find((x) => x.key === key);
  if (held) return held.flow;
  // Its segments are its own repository's: named as the pool names them.
  const nodes = uses?.size ? f.nodes.map((n) => (n.segment_flow && uses.has(n.segment_flow) ? { ...n, segment_flow: uses.get(n.segment_flow)! } : n)) : f.nodes;
  const own: OwnFlow = { ...f, nodes, slug, ...(repository === null ? { shipped: true as const, runs_in: runsIn } : { repository }), ...(slug !== f.slug ? { runs_as: f.slug } : {}) };
  ownMemo.set(f, [...(ownMemo.get(f) ?? []), { key, flow: own }]);
  return own;
}

/** What stands for a repository in the name of a shipped flow listed beside a repository's own (`change@codecast`). */
const SHIPPED_BY = "codecast";

/** What stands for a repository in the name of a published flow listed beside a repository's own (`tidy@published`). */
const PUBLISHED_BY = "published";

/** Whether a published row holds the same graph as a listed flow of its name: an older copy under the name is not it. A
 *  report whose repository decided the start (`facts`) holds only that path, so the row is read along it. A station's words count where both hold them (the shipped snapshot has none). */
export const drawsSame = (whole: Pick<PushedFlowRow, "nodes" | "edges">, flow: Pick<AppFlow, "nodes" | "edges" | "facts">): boolean => {
  const start = flow.facts && flow.nodes.find((n) => n.type === "start")?.id;
  const way = start ? flow.edges.find((e) => e.from === start) : undefined;
  const same = way && whole.edges.find((e) => e.from === way.from && e.to === way.to && (e.condition ?? "") === (way.condition ?? ""));
  const row = same ? sentOneWay(whole, same) : whole;
  const drawn = (g: { nodes: ReadonlyArray<{ id: string; label?: string }>; edges: ReadonlyArray<{ from: string; to: string; condition?: string }> }) =>
    JSON.stringify([g.nodes.map((n) => [n.id, n.label ?? ""]), g.edges.map((e) => [e.from, e.to, e.condition ?? ""])]);
  if (drawn(row) !== drawn(flow)) return false;
  const words = (n: unknown, k: "prompt" | "script") => (n as Record<string, string | undefined>)[k];
  return row.nodes.every((n, i) => (["prompt", "script"] as const).every((k) => { const a = words(n, k), b = words(flow.nodes[i], k); return a === undefined || b === undefined || a === b; }));
};

/** A published flow as a workspace's pool lists it. A repository's own of its name takes the plain one, and the published
 *  one stays beside it as `<name>@published` while another of the workspace's `repositories` runs it, or any flow listed
 *  under the name is another graph: a line, a teammate's daemon and Make live run the published graph. A
 *  person's own row that a run of a file left (neither a team's nor saved to the library) stays only for such a repository.
 *  Null when they are all this one, whose rows then say it. A published row of a shipped flow's name is no flow of its own there, since those
 *  repositories run the shipped one, unless it is the `live` flow. `row`: its row,
 *  whose stations still hold their words. `runs_in`: the repositories whose runs it is. */
export function besideOwn(pool: ReadonlyArray<Pick<AppFlow, "slug" | "runs_as" | "repository" | "nodes" | "edges" | "facts">>, repositories: ReadonlyArray<string>, flow: AppFlow, row: Pick<PushedFlowRow, "nodes" | "edges" | "workspace" | "runs_from">, live = false): AppFlow | null {
  const named = pool.filter((f) => flowRunSlug(f) === flow.slug);
  const owners = new Set(named.flatMap((f) => (f.repository ? [f.repository] : [])));
  if (!owners.size) return flow;
  const shipped = SHIPPED_FLOWS.some((s) => s.slug === flow.slug);
  const runs_in = shipped ? [] : repositories.filter((r) => !owners.has(r));
  const kept = live || row.runs_from === "library" || !!row.workspace?.startsWith("team:");
  if ((shipped && !live) || (!runs_in.length && (!kept || named.every((f) => drawsSame(row, f))))) return null;
  return { ...flow, slug: `${flow.slug}@${PUBLISHED_BY}`, runs_as: flow.slug, runs_in };
}

/** A flow with the segments it runs under the pool's names for them: where a repository's own took a segment's plain name
 *  and this flow runs another, that one stands beside it (`check@codecast`, `check@published`). */
export function withSegmentNames(pool: ReadonlyArray<AppFlow>, flow: AppFlow): AppFlow {
  const named = (s: string) => {
    if (flow.repository && pool.some((f) => f.repository === flow.repository && flowRunSlug(f) === s)) return s;
    return pool.find((f) => !f.repository && f.runs_as === s)?.slug ?? s;
  };
  if (!flow.nodes.some((n) => n.segment_flow && named(n.segment_flow) !== n.segment_flow)) return flow;
  const nodes = flow.nodes.map((n) => (n.segment_flow ? { ...n, segment_flow: named(n.segment_flow) } : n));
  return { ...flow, nodes, ...foldFlow(nodes, flow.edges) };
}

/** One checkout's flows, each naming its repository. */
export const ownFlowsOf = (row: Pick<RepoFlowsRow, "repository" | "flows">): OwnFlow[] => row.flows.map((f) => ownFlow(f, row.repository, f.slug));

/**
 * The own flows of a workspace's repositories, for one pool. The first repository (by name) with a flow of a name keeps
 * the name; another's is `<name>@<owner/name>`, so each has its own row, page and address. A shipped flow a checkout
 * only cut is the library's. Where some of the repositories still run the shipped flow of a name another took, it stays
 * beside it as `<name>@codecast`; a personal workspace's `change` does not, since those ship through `personal`.
 */
export function workspaceRepoFlows(rows: ReadonlyArray<Pick<RepoFlowsRow, "repository" | "flows">>, personal = false): OwnFlow[] {
  const repos = [...rows].sort((a, b) => a.repository.localeCompare(b.repository)).map((r) => ({ repository: r.repository, flows: r.flows.filter((f) => !f.decided_from) }));
  const stockRuns = new Map(SHIPPED_FLOWS.filter((s) => !(personal && s.slug === CHANGE_FLOW_SLUG) && repos.some((r) => r.flows.some((f) => f.slug === s.slug)))
    .map((s) => [s.slug, repos.filter((r) => !r.flows.some((f) => f.slug === s.slug)).map((r) => r.repository)] as const).filter(([, runsIn]) => runsIn.length));
  const stockNames = new Map([...stockRuns.keys()].map((slug) => [slug, `${slug}@${SHIPPED_BY}`]));
  // A shipped flow whose steps are such a segment names the shipped one too.
  const stock = SHIPPED_FLOWS.filter((s) => stockRuns.has(s.slug) || (!repos.some((r) => r.flows.some((f) => f.slug === s.slug)) && s.nodes.some((n) => n.segment_flow && stockNames.has(n.segment_flow))))
    .map((s) => ownFlow(s as RepoFlow, null, stockNames.get(s.slug) ?? s.slug, stockNames, stockRuns.get(s.slug)));
  const taken = new Set<string>();
  const own = repos.flatMap((r) => {
    const flows = r.flows;
    const apart = new Map([...[...stockNames].filter(([slug]) => !flows.some((f) => f.slug === slug)), ...flows.filter((f) => taken.has(f.slug)).map((f) => [f.slug, `${f.slug}@${r.repository}`] as const)]);
    for (const f of flows) taken.add(f.slug);
    return flows.map((f) => ownFlow(f, r.repository, apart.get(f.slug) ?? f.slug, apart));
  });
  return [...own, ...stock];
}

/** The name `cast flow run` takes for a flow of the pool, whichever repository's it is. */
export const flowRunSlug = (f: Pick<AppFlow, "slug" | "runs_as">): string => f.runs_as ?? f.slug;

/** The library's own flow of a run name (shipped or published), never a repository's: what a line runs, and what a name
 *  says when no repository does. Null when only repositories have one. A plain slug of a workspace's pool is an address,
 *  and can be a repository's flow. */
export const libraryFlowNamed = <F extends Pick<AppFlow, "slug" | "runs_as" | "repository">>(pool: Iterable<F>, name: string | null | undefined): F | null => {
  if (name) for (const f of pool) if (!f.repository && flowRunSlug(f) === name) return f;
  return null;
};

/** A repository as a tag says it: its name without the owner. */
export const repoShortName = (repository: string): string => repository.split("/").pop() || repository;

/** The pool as `cast flow run` sees it in a repository (cli workflow/flowPool.ts poolFlows): the repository's own flows,
 *  then each shipped flow they do not override, then each published one neither names. */
// Every pill, fence and picker in a transcript asks for the pool over the
// same store rows, each through its own memo with its own array; building it
// parses every pushed graph's source. The answer is kept for the last few row
// lists, matched row by row. Callers read it and never change it.
const POOL_SLOTS = 4;
const poolMemo: { rows: ReadonlyArray<PushedFlowRow>; repo: ReadonlyArray<OwnFlow>; repositories: ReadonlyArray<string>; pool: AppFlow[] }[] = [];
const sameRows = <T,>(a: ReadonlyArray<T>, b: ReadonlyArray<T>) => a.length === b.length && a.every((r, i) => r === b[i]);
/** `repositories`: every repository of the workspace the pool is for; none for one checkout's. */
export function appPool(pushed: ReadonlyArray<PushedFlowRow> = [], repo: ReadonlyArray<OwnFlow> = [], repositories: ReadonlyArray<string> = []): AppFlow[] {
  const hit = poolMemo.find((m) => sameRows(m.rows, pushed) && sameRows(m.repo, repo) && sameRows(m.repositories, repositories));
  if (hit) return hit.pool;
  const pool = buildPool(pushed, repo, repositories);
  poolMemo.unshift({ rows: pushed.slice(), repo: repo.slice(), repositories: repositories.slice(), pool });
  poolMemo.length = Math.min(poolMemo.length, POOL_SLOTS);
  return pool;
}

/** The shipped flow a checkout reported with its start decided there (cli workflow/startFacts.ts), by the report's own
 *  mark: a repository's flow that only looks like the library's stays the repository's. */
const cutOf = (f: RepoFlow): ShippedFlow | null => (f.decided_from === f.slug ? SHIPPED_FLOWS.find((s) => s.slug === f.slug) ?? null : null);

function buildPool(pushed: ReadonlyArray<PushedFlowRow>, repo: ReadonlyArray<OwnFlow>, repositories: ReadonlyArray<string>): AppFlow[] {
  // A cut of a shipped flow is that flow as this checkout runs it: the library's, with the path its start takes.
  const own: AppFlow[] = repo.map(({ shipped, ...f }) => {
    if (shipped) return { ...f, ...foldFlow(f.nodes, f.edges), where: "shipped" as const, workflowId: null };
    const lib = cutOf(f);
    return lib ? { ...lib, nodes: f.nodes, edges: f.edges, ...foldFlow(f.nodes, f.edges), where: "shipped" as const, workflowId: null } : { ...f, ...foldFlow(f.nodes, f.edges), where: "repo" as const, workflowId: null, stationDetails: stationsOfNodes(f.nodes) };
  });
  const ownSlugs = new Set(own.map((f) => f.slug));
  // The shipped template's graph names no label of its own; people read it as the Standard steps.
  const local: AppFlow[] = [...own, ...SHIPPED_FLOWS.filter((f) => !ownSlugs.has(f.slug)).map((f) => ({ ...f, ...(f.slug === DEFAULT_LINE_SLUG && f.label === "Line" ? { label: DEFAULT_STEPS_LABEL } : {}), where: "shipped" as const, workflowId: null }))];
  const taken = new Set(local.filter((f) => !repositories.length || !f.repository).map((f) => f.slug));
  // A pushed graph joins the pool only when it says what kind of flow it is and is no session's draft, never a probe or a trial's copy,
  // and never under a name the library retired: a run of it left a row behind, which nothing shadows any more.
  const joins = pushed.filter((r) => !taken.has(r.slug) && !retiredFlowLine(r.slug) && r.nodes.length && publishableFlowSource(r.source));
  const pushedFlows = joins.filter((r, i) => joins.findIndex((x) => x.slug === r.slug) === i).flatMap((r) => {
    const flow = besideOwn(local, repositories, pushedFlow(r), r);
    return flow ? [{ flow, saysTakes: !!flowRunAttr(r.source, "takes") }] : [];
  });
  const all: AppFlow[] = [...local, ...pushedFlows.map((p) => p.flow)];
  for (const f of all) if (f.base) f.base = baseSlugIn(all, f, f.base);
  // A flow that extends one only the pool holds (a team's own flow) and says nothing of what it takes takes what that
  // base takes; a library base already gave it its takes (flowRunAttr).
  for (const p of pushedFlows) {
    const base = !p.saysTakes && p.flow.base ? all.find((f) => f.slug === p.flow.base) : null;
    if (base) p.flow.takes = base.takes;
  }
  return all.map((f) => withSegmentNames(all, f));
}

/** The slug, in this pool, of the flow `flow` extends when it names it `base`: its own repository's of that name, else the
 *  shipped or published one, which may stand beside another repository's, else whatever holds the name. */
export function baseSlugIn(pool: Iterable<Pick<AppFlow, "slug" | "runs_as" | "repository" | "where">>, flow: Pick<AppFlow, "repository">, base: string): string {
  const named = [...pool].filter((f) => (f.runs_as ?? f.slug) === base);
  return (named.find((f) => !!flow.repository && f.repository === flow.repository) ?? named.find((f) => f.where === "shipped") ?? named.find((f) => !f.repository))?.slug ?? base;
}

/** The flow an edit of a flow is laid over. One that extends its own name extends the shipped flow of that name; any
 *  other base is its own repository's, else the shipped one, else a published one, never another repository's. */
export function editBase(pool: ReadonlyArray<AppFlow>, edit: { flow: string; base: string; repository?: string | null }): Pick<AppFlow, "nodes" | "edges"> | null {
  const named = pool.filter((f) => flowRunSlug(f) === edit.base);
  const own = edit.base === edit.flow || !edit.repository ? undefined : named.find((f) => f.repository?.toLowerCase() === edit.repository!.toLowerCase());
  return own ?? SHIPPED_FLOWS.find((f) => f.slug === edit.base) ?? named.find((f) => !f.repository) ?? null;
}

/** A repository's flow that replaces a library flow of its slug, named with the repository's short name ("Change ·
 *  union-mobile"), so it never reads as the library's own. `repository` is the session's, as its remote names it, for a
 *  flow whose report does not say. */
export function namedForRepo(pool: ReadonlyArray<AppFlow>, repository: string | null): AppFlow[] {
  return pool.map((f) => {
    const repo = f.repository ?? repository;
    return repo && f.where === "repo" && SHIPPED_FLOWS.some((s) => s.slug === flowRunSlug(f)) ? { ...f, label: `${f.label} · ${repoShortName(repo)}` } : f;
  });
}

/** The flows of a pool that are the default where they run, by slug: the workspace's (defaultFlowOf), each repository's
 *  own flow of that name and the shipped or published one its others run, and, where a personal workspace's repository has its own, the personal Ship its others take. */
export function defaultSlugsOf(pool: ReadonlyArray<AppFlow>, workspaceSlug: string | null | undefined, personal: boolean): ReadonlySet<string> {
  const d = defaultFlowOf(pool, workspaceSlug);
  if (!d) return new Set();
  const name = flowRunSlug(d);
  return new Set(pool.filter((f) => f === d || (!!d.repository && flowRunSlug(f) === name && (!f.runs_in || f.runs_in.length > 0)) || (personal && !!d.repository && name === CHANGE_FLOW_SLUG && f.slug === PERSONAL_FLOW_SLUG)).map((f) => f.slug));
}

/** A flow by its slug, or by `<name>@<owner/name>`, which always names that repository's own. */
export const flowBySlug = (pool: ReadonlyArray<AppFlow>, slug: string | null | undefined) => (slug ? pool.find((f) => f.slug === slug) ?? pool.find((f) => !!f.repository && `${flowRunSlug(f)}@${f.repository}` === slug) ?? null : null);

/** Where a flow's card opens it and the flow it extends: each one's item on the workspace's Flows page, null when that
 *  page does not list it. */
export type FlowPages = { page: string | null; base: string | null };

/** The pages of `flow`, a flow of `from`, among the flows the workspace's page lists (useListedFlows). A checkout's pool
 *  gives every flow its plain name, which on the page can be another repository's, so each is found by whose it is: a
 *  repository's by its repository, a published one by its row. */
export function flowPagesIn(listed: ReadonlyArray<AppFlow>, flow: AppFlow, from: ReadonlyArray<AppFlow>): FlowPages {
  const same = (f: AppFlow, p: AppFlow) =>
    flowRunSlug(p) === flowRunSlug(f) && p.repository === f.repository && (f.where === "team" ? p.workflowId === f.workflowId : f.where !== "pushed");
  const pageOf = (f: AppFlow | undefined) => {
    const at = f && listed.find((p) => same(f, p));
    // A repository's own is named with its repository, so the link still opens it once another's takes the plain name.
    return at ? (at.repository ? `${flowRunSlug(at)}@${at.repository}` : at.slug) : null;
  };
  const base = flow.base ? from.find((f) => f.slug === flow.base) : undefined;
  return { page: pageOf(flow), base: base && (!base.repository || base.repository === flow.repository) ? pageOf(base) : null };
}

/** The name of the flow a flow extends, without what sets it apart in a workspace's pool. */
export const flowBaseName = (f: Pick<AppFlow, "base">): string | null => f.base?.split("@")[0] ?? null;

/** The flow a run ran, from its workflow name or slug: where repositories have their own flow of that name, its
 *  repository's, else the shipped one where that repository runs it. A run of a repository whose own flow the pool lacks ran none of these; one that does not say its
 *  repository (from before runs did) reads as the first's. A role's line, and a run that records
 *  library versions (`flow_versions`), ran the published flow, whatever the repository keeps under that name. */
export function flowOfRun(pool: ReadonlyArray<AppFlow>, run: { workflow_slug?: string | null; workflow_name?: string | null; repository?: string | null; workflow_id?: string | null; org_role_id?: string | null; flow_versions?: ReadonlyArray<unknown> | null }): AppFlow | null {
  // A foreground run records the versions of the library flow it names too, so its own page draws those: it is filed with them.
  const published = (run.org_role_id || run.flow_versions?.length) && run.workflow_id ? pool.find((f) => !f.repository && f.workflowId === run.workflow_id) : null;
  if (published) return published;
  const named = flowNamedByRun(pool, run);
  if (!named?.repository || !run.repository || named.repository === run.repository) return named;
  return pool.find((f) => f.repository === run.repository && flowRunSlug(f) === flowRunSlug(named)) ?? pool.find((f) => f.runs_in?.includes(run.repository!) && flowRunSlug(f) === flowRunSlug(named)) ?? null;
}

function flowNamedByRun(pool: ReadonlyArray<AppFlow>, run: { workflow_slug?: string | null; workflow_name?: string | null }): AppFlow | null {
  return flowBySlug(pool, run.workflow_slug ?? null) ?? flowBySlug(pool, run.workflow_name ?? null) ?? pool.find((f) => f.name === run.workflow_name) ?? null;
}

/** A flow's path for a list row; nothing when it only repeats the flow's own name (a one-step segment). */
export function flowRowPath(f: Pick<AppFlow, "label" | "stations">): string {
  const { path } = flowPathWords(f);
  return path && path !== f.label ? path : "";
}

/** Lines first, then segments, each in the pool's own order. */
export const linesFirst = (pool: ReadonlyArray<AppFlow>): AppFlow[] => [...pool.filter((f) => f.kind === "line"), ...pool.filter((f) => f.kind !== "line")];

/** The Ship picker's flows for a session (RunThroughFlow), its default first: the session's pool in its workspace's
 *  terms (a personal session ships through `personal` where the repository has no `change` of its own, as `cast flow
 *  run` there does), only the whole flows that take a session's change, the default by defaultFlowOf. */
/** Whether a session's Ship previews the personal Ship, as far as the web can tell what `cast flow run change` decides
 *  (cli directoryTeam.ts): no team shares the session, its checkout has an origin to land on, and no team of the
 *  person's knows that repository (convex workflows.repositoryKnownToTeams; `known` is undefined while it loads, which
 *  previews the team's flow until the answer says otherwise). */
export const previewsPersonal = (workspace: string | null | undefined, repository: string | null, known: boolean | undefined): boolean => !!workspace?.startsWith("user:") && !!repository && known === false;

export function shipPicks(pool: ReadonlyArray<AppFlow>, repository: string | null, workspaceSlug: string | null, personal: boolean): { pool: AppFlow[]; fallback: AppFlow | null } {
  // Flows only: a segment runs one part of a change, never the change to live.
  const all = namedForRepo(linesFirst(workspacePool(pool, personal).filter((f) => f.kind === "line" && takesSessionChange(f))), repository);
  const d = defaultFlowOf(all, workspaceSlug);
  return { pool: d ? [d, ...all.filter((f) => f !== d)] : all, fallback: d };
}
