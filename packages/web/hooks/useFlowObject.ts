// A flow as one object in a transcript (flows doc s975wwqd, "Sessions"; ct-69934):
// the graph a run ran or a session defined, and where it stands with the
// library. Web (FlowFence) and the phone (FlowCard) both read a flow through
// these hooks, so the two draw the same graph and offer the same Save.
//
// The graph a run ran is the version of its workflows row it pinned, else the
// row (useRunWorkflow, readable by anyone who may read the run); the library's copy by slug only when the row cannot
// be read. Save is the team's session-flow row for that graph (convex
// flowLibrary.sessionFlows, matched by graph hash and workspace): a graph the
// library holds as it stands is never collected, so it has no row and no Save.
import { useMemo } from "react";
import { useRunWorkflow, useWorkflowBySlug } from "./useSyncWorkflows";
import { useSessionFlows, type SessionFlow } from "./useLiveFlow";
import { useSessionCheckoutPool, useListedFlows } from "./useRepoFlows";
import { baseSlugIn, flowBySlug, flowOfRun, flowPagesIn, flowRunSlug, namedForRepo, pushedFlow, type AppFlow, type FlowPages } from "../lib/line/flowPool";

/** Where a flow stands with the library: savable (its session-flow row), saved under a slug, or the library's own. */
export type FlowLibraryState =
  | { kind: "save"; id: string; variantOf: string | null }
  | { kind: "saved"; slug: string; version: number }
  | { kind: "library"; slug: string }
  | null;

type RunRow = { _id: string; workflow_id?: string | null; graph_version_id?: string | null; flow_versions?: ReadonlyArray<{ version_id: string }> | null; graph_hash?: string | null; workspace?: string | null; workflow_slug?: string | null; workflow_name?: string | null; workflow_label?: string | null; repository?: string | null };

/** A flow as a card draws it: `flow` is undefined while nothing is known yet, null when there is none to read. */
type FlowObject = { flow: AppFlow | null | undefined; library: FlowLibraryState; pages: FlowPages };
const NO_PAGES: FlowPages = { page: null, base: null };

function usePool(enabled = true): AppFlow[] {
  return useSessionCheckoutPool(null, enabled).pool;
}

/** The team's session-flow row for a graph, by its hash, in the workspace the run belongs to. */
function useSessionFlowOf(workspace: string | null | undefined, hash: string | null | undefined): SessionFlow | null {
  const { flows: rows } = useSessionFlows(hash ? workspace : null);
  return useMemo(() => (hash ? rows.find((r) => r.graph_hash === hash && r.workspace === workspace) ?? null : null), [rows, hash, workspace]);
}

function libraryState(flow: AppFlow | null, row: SessionFlow | null): FlowLibraryState {
  if (row) return row.saved ? { kind: "saved", slug: row.saved.slug, version: row.saved.version } : { kind: "save", id: row._id, variantOf: row.base ?? flow?.base ?? null };
  return flow && (flow.where === "shipped" || flow.where === "team") ? { kind: "library", slug: flow.slug } : null;
}

/**
 * The flow one run ran, drawn from the graph it ran, and its standing with the library.
 * `flow` is undefined while nothing is known yet, null when the viewer cannot read any copy.
 */
export function useRunFlow(run: RunRow | null | undefined): FlowObject {
  const pool = usePool();
  const row = useRunWorkflow(run);
  const session = useSessionFlowOf(run?.workspace, run?.graph_hash);
  const flow = useMemo(() => {
    if (!run) return undefined;
    // The library's copy when it is the same flow: it knows its kind, label and place (shipped, the team's).
    const named = flowOfRun(pool, run);
    const itsRow = !!row && !!named && named.where !== "pushed" && row.slug === flowRunSlug(named);
    if (row && !(itsRow && sameGraph(row, named!))) {
      const ran = pushedFlow(row);
      // An older graph of a listed flow still opens that flow, and what it extends, by the names the pool gives them.
      const base = ran.base ? baseSlugIn(pool, { repository: named?.repository ?? run.repository ?? undefined }, ran.base) : ran.base;
      // A run of a repository the pool does not list opens no page: its flow's name there is another repository's.
      const taken = !named && flowBySlug(pool, ran.slug)?.repository;
      return { ...ran, base, ...(taken ? { where: "pushed" as const } : {}), ...(itsRow ? { slug: named!.slug, ...(named!.runs_as ? { runs_as: named!.runs_as } : {}) } : {}), ...(run.workflow_label ? { label: run.workflow_label } : {}) };
    }
    if (named) return named;
    if (session) return pushedFlow({ ...session, slug: session.name, source: null, variant_of: session.base });
    return row === undefined ? undefined : null;
  }, [run, pool, row, session]);
  const pages = useMemo(() => {
    if (!flow) return NO_PAGES;
    const repository = flow.repository ?? (run && flowOfRun(pool, run)?.repository) ?? undefined;
    // A graph the pool lacks (an older one, or a published one) keeps the page of the name it was given above.
    return { page: flow.where === "team" ? flow.slug : flowPagesIn(pool, flow).page, base: flowPagesIn(pool, { ...flow, repository }).base };
  }, [flow, pool, run]);
  return { flow, library: libraryState(flow ?? null, session), pages };
}

/** A flow by name: the library's, else the viewer's own graph of that name (one this session defined, pushed as its draft).
 *  A null slug reads and feeds nothing (a reference that is not a flow). With `conversationId` the name resolves as
 *  `cast flow run` resolves it in that session's checkout: the checkout's own flows first (a repository's `change`
 *  replaces the library's), in the session's workspace's pool; without it, the active workspace's pool. */
export function useNamedFlow(slug: string | null, conversationId?: string | null): FlowObject {
  const { pool: checkoutPool, repository } = useSessionCheckoutPool(conversationId ?? null, !!slug);
  const pool = useMemo(() => namedForRepo(checkoutPool, repository), [checkoutPool, repository]);
  const inPool = flowBySlug(pool, slug);
  const own = useWorkflowBySlug(inPool || !slug ? null : slug);
  const flow = useMemo(() => inPool ?? (own ? pushedFlow(own) : own === null ? null : undefined), [inPool, own]);
  // Its page is one of the active workspace's, which a session's checkout names its flows apart from.
  const listed = useListedFlows(null, !!slug).pool;
  const pages = useMemo(() => (flow ? flowPagesIn(listed, flow, pool) : NO_PAGES), [flow, listed, pool]);
  return { flow, library: libraryState(flow ?? null, null), pages };
}

const sameGraph = (row: { nodes: ReadonlyArray<{ id: string }> }, flow: AppFlow) =>
  row.nodes.length === flow.nodes.length && row.nodes.every((n, i) => n.id === flow.nodes[i]?.id);
