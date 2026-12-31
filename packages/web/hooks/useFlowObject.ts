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
import { useContext, useMemo } from "react";
import { useRunWorkflow, useWorkflowBySlug } from "./useSyncWorkflows";
import { useSessionFlows, type SessionFlow } from "./useLiveFlow";
import { useSessionCheckoutPool, useWorkspaceFlowPool } from "./useRepoFlows";
import { MessageIdentity } from "../lib/conversationBlockContexts";
import { baseSlugIn, editBase, flowBaseName, flowBySlug, flowOfRun, flowPagesIn, flowRunSlug, namedForRepo, pushedFlow, type AppFlow } from "../lib/line/flowPool";

/** Where a flow stands with the library: savable (its session-flow row), saved under a slug, or the library's own. */
export type FlowLibraryState =
  | { kind: "save"; id: string; variantOf: string | null }
  | { kind: "saved"; slug: string; version: number }
  | { kind: "library"; slug: string }
  | null;

type RunRow = { _id: string; workflow_id?: string | null; graph_version_id?: string | null; flow_versions?: ReadonlyArray<{ version_id: string }> | null; graph_hash?: string | null; workspace?: string | null; workflow_slug?: string | null; workflow_name?: string | null; workflow_label?: string | null; repository?: string | null };

function usePool(enabled = true): AppFlow[] {
  return useSessionCheckoutPool(null, enabled).pool;
}

/** The team's session-flow row for a graph, by its hash, in the workspace the run belongs to. */
function useSessionFlowOf(workspace: string | null | undefined, hash: string | null | undefined): SessionFlow | null {
  const { flows: rows } = useSessionFlows(hash ? workspace : null);
  return useMemo(() => (hash ? rows.find((r) => r.graph_hash === hash && r.workspace === workspace) ?? null : null), [rows, hash, workspace]);
}

function libraryState(flow: AppFlow | null, row: SessionFlow | null): FlowLibraryState {
  if (row) return row.saved ? { kind: "saved", slug: row.saved.slug, version: row.saved.version } : { kind: "save", id: row._id, variantOf: row.base ?? (flow && flowBaseName(flow)) };
  return flow && (flow.where === "shipped" || flow.where === "team") ? { kind: "library", slug: flow.slug } : null;
}

/**
 * The flow one run ran, drawn from the graph it ran, and its standing with the library.
 * `flow` is undefined while nothing is known yet, null when the viewer cannot read any copy.
 */
export function useRunFlow(run: RunRow | null | undefined): { flow: AppFlow | null | undefined; library: FlowLibraryState } {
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
      const inPool = (slug: string) => baseSlugIn(pool, { repository: named?.repository ?? run.repository ?? undefined }, slug);
      const base = ran.base ? inPool(ran.base) : ran.base;
      const nodes = ran.nodes.map((n) => (n.segment_flow ? { ...n, segment_flow: inPool(n.segment_flow) } : n));
      // A run of a repository the pool does not list opens no page: its flow's name there is another repository's.
      const taken = !named && flowBySlug(pool, ran.slug)?.repository;
      return { ...ran, base, nodes, ...(taken ? { where: "pushed" as const } : {}), ...(itsRow ? { slug: named!.slug, ...(named!.runs_as ? { runs_as: named!.runs_as } : {}) } : {}), ...(run.workflow_label ? { label: run.workflow_label } : {}) };
    }
    if (named) return named;
    if (session) return pushedFlow({ ...session, slug: session.name, source: null, variant_of: session.base });
    return row === undefined ? undefined : null;
  }, [run, pool, row, session]);
  return { flow, library: libraryState(flow ?? null, session) };
}

/** A flow by name: the library's, else the viewer's own graph of that name (one this session defined, pushed as its draft).
 *  A null slug reads and feeds nothing (a reference that is not a flow). With `conversationId` the name resolves as
 *  `cast flow run` resolves it in that session's checkout: the checkout's own flows first (a repository's `change`
 *  replaces the library's), in the session's workspace's pool; without it, the active workspace's pool. `pool` is the one it was read from. */
export function useNamedFlow(slug: string | null, conversationId?: string | null): { flow: AppFlow | null | undefined; library: FlowLibraryState; pool: AppFlow[] } {
  const { pool: checkoutPool, repository } = useSessionCheckoutPool(conversationId ?? null, !!slug);
  const pool = useMemo(() => namedForRepo(checkoutPool, repository), [checkoutPool, repository]);
  const inPool = flowBySlug(pool, slug);
  const own = useWorkflowBySlug(inPool || !slug ? null : slug);
  const flow = useMemo(() => inPool ?? (own ? pushedFlow(own) : own === null ? null : undefined), [inPool, own]);
  return { flow, library: libraryState(flow ?? null, null), pool };
}

/** The session a card is drawn in: the one it is handed, else the message's it sits in; null on a doc or a page. */
export function useCardSession(conversationId?: string | null): string | null {
  const identity = useContext(MessageIdentity);
  return conversationId ?? identity?.conversationId ?? null;
}

/** The flow a reference (`flow:change`) names, by the workspace's own name for it, which is its page's address. In a
 *  session's message it is the one that session's repository runs, where the workspace has it. */
export function useFlowReference(slug: string | null): AppFlow | null | undefined {
  const session = useCardSession();
  const { flow, pool } = useNamedFlow(slug, session);
  const { pool: workspace } = useWorkspaceFlowPool(undefined, !!slug);
  return useMemo(() => {
    if (!slug || !session) return flow;
    const page = flow ? flowPagesIn(workspace, flow, pool).page : null;
    // A name the workspace's page uses (`change@codecast`) is no name in a checkout.
    return flowBySlug(workspace, page ?? slug) ?? flow;
  }, [slug, session, flow, pool, workspace]);
}

/** What an edit that carries no graph (an older fence) is drawn over (editBase): a flow of its session's checkout, else of the
 *  workspace, for an edit made in another repository. */
export function useEditBase(edit: { flow: string; base: string; repository?: string | null; graph?: unknown }, conversationId: string | null): ReturnType<typeof editBase> {
  const { pool, repository } = useSessionCheckoutPool(conversationId, !edit.graph);
  const { pool: workspace } = useWorkspaceFlowPool(undefined, !edit.graph);
  return useMemo(() => (edit.graph ? null : editBase([...pool, ...workspace], { ...edit, repository: edit.repository ?? repository })), [edit, pool, workspace, repository]);
}

const sameGraph = (row: { nodes: ReadonlyArray<{ id: string }> }, flow: AppFlow) =>
  row.nodes.length === flow.nodes.length && row.nodes.every((n, i) => n.id === flow.nodes[i]?.id);
