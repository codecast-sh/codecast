// Repositories' own flows, as their people's machines reported them (convex repoFlows.ts): a checkout's, the flows `cast
// flow run` takes there ahead of the shipped ones of the same slug, and a workspace's, what the default branch of each
// of its repositories holds. Every surface that names a flow reads its pool here (useSessionCheckoutPool,
// useWorkspaceFlowPool), so the Ship picker, a flow's card and the Flows page cannot disagree.
import { useMemo } from "react";
import { makeFunctionReference } from "convex/server";
import { repositoryKeyOfRemote } from "@codecast/shared/contracts";
import { useSyncCollection } from "./useSyncCollection";
import { useCollectionRows } from "./useCollectionRows";
import { usePoolFlowRows } from "./useSyncWorkflows";
import { useInboxStore } from "../store/inboxStore";
import { useActiveWorkspaceKey } from "./useWorkspaceCollection";
import { appPool, ownFlowsOf, workspaceRepoFlows, type AppFlow, type OwnFlow, type RepoFlowsRow } from "../lib/line/flowPool";

const FOR_CHECKOUT = makeFunctionReference<"query">("repoFlows:forCheckout");
const FOR_WORKSPACE = makeFunctionReference<"query">("repoFlows:forWorkspace");

export type { RepoFlowsRow };

const NONE: OwnFlow[] = [];
const rowSig = (r: RepoFlowsRow) => `${r.root}|${r.updated_at}`;

/** The repository an origin remote names, the way a checkout reports its flows under it. */
export const repositoryOfRemote = (remote: string | null | undefined): string | null => repositoryKeyOfRemote(remote ?? undefined);

type SessionRows = { sessions?: Record<string, any>; conversations?: Record<string, any> };

/** A session's origin remote. A sessions row can lack it while the conversation row has it, so both are read. */
export function sessionRemoteOf(s: SessionRows, id: string): string | null {
  return s.sessions?.[id]?.git_remote_url ?? s.conversations?.[id]?.git_remote_url ?? null;
}

/** A session's checkout: its git top level, the key a checkout reports its flows under. */
export function sessionRootOf(s: SessionRows, id: string): string | null {
  return s.sessions?.[id]?.git_root ?? s.conversations?.[id]?.git_root ?? null;
}

/** The workspace whose pool a session's flows come from: the team the session is routed to (its directory's team, the
 *  one `cast flow run` there reads), else the viewer's personal one. Null while the session or the viewer is unknown. */
export function sessionWorkspaceOf(s: SessionRows & { currentUser?: { _id?: unknown } | null }, id: string): string | null {
  if (!s.sessions?.[id] && !s.conversations?.[id]) return null;
  const team = s.sessions?.[id]?.team_id ?? s.conversations?.[id]?.team_id;
  if (team) return `team:${team}`;
  return s.currentUser?._id ? `user:${s.currentUser._id}` : null;
}

/** Of the rows held for a checkout and its repository: the checkout's own, else what the repository's default branch
 *  holds, else its newest report. */
export function checkoutRow(rows: ReadonlyArray<RepoFlowsRow>, root: string | null): RepoFlowsRow | null {
  return rows.find((r) => r.root === root) ?? rows.find((r) => !!r.space && !r.stand_in) ?? [...rows].sort((a, b) => b.updated_at - a.updated_at)[0] ?? null;
}

/** The flows of the checkout at `root` (of `repository`), as `cast flow run` reads them there; none while unknown. */
export function useRepoFlows(root: string | null, repository: string | null): OwnFlow[] {
  // The answer is whole for this checkout: a row of it the answer lacks was pruned on the server, and a row with no
  // root is a cached report from before checkouts were the key. Both leave disk as well as memory (the rows are
  // Convex-keyed, so only pruneAbsentScope reaches IndexedDB); a re-reported checkout comes back under a new _id.
  const syncOpts = useMemo(() => ({ isDelta: true, pruneAbsentScope: (r: Partial<RepoFlowsRow>) => !r.root || r.root === root }), [root]);
  useSyncCollection("repoFlows", FOR_CHECKOUT, root || repository ? { root, repository } : "skip", { syncOpts });
  const where = useMemo(() => (r: RepoFlowsRow) => !!r.root && (r.root === root || (!!repository && r.repository === repository)), [root, repository]);
  const rows = useCollectionRows<RepoFlowsRow>("repoFlows", { where, sig: rowSig });
  return useMemo(() => { const row = checkoutRow(rows, root); return row ? ownFlowsOf(row) : NONE; }, [rows, root]);
}

const NO_REPOS: { flows: OwnFlow[]; repositories: string[] } = { flows: [], repositories: [] };

/** The own flows of every repository of a workspace, as their default branches hold them, and those repositories; none while unknown. */
function useWorkspaceRepoFlows(space: string | null, enabled: boolean): { flows: OwnFlow[]; repositories: string[] } {
  // The answer is whole for its workspace: a repository it lacks has no flows of its own any more, or left it.
  const syncOpts = useMemo(() => ({ isDelta: true, pruneAbsentScope: (r: Partial<RepoFlowsRow>) => !!r.space && r.space === space }), [space]);
  const team = space?.startsWith("team:") ? space.slice(5) : null;
  useSyncCollection("repoFlows", FOR_WORKSPACE, space && enabled ? (team ? { team_id: team } : {}) : "skip", { syncOpts });
  const where = useMemo(() => (r: RepoFlowsRow) => !!space && r.space === space, [space]);
  const rows = useCollectionRows<RepoFlowsRow>("repoFlows", { where, sig: rowSig });
  return useMemo(() => (enabled && rows.length ? { flows: workspaceRepoFlows(rows, !team), repositories: rows.map((r) => r.repository).sort() } : NO_REPOS), [rows, enabled, team]);
}

/** A workspace's pool (the active one's unless `space` names one): its repositories' own flows in place of the library's
 *  of the same name, then the library's and the published ones. `rows`: the published rows, for what they
 *  extend; `repositories`: the workspace's, as reported. */
export function useWorkspaceFlowPool(space?: string | null, enabled = true): { pool: AppFlow[]; rows: any[]; repositories: string[] } {
  const active = useActiveWorkspaceKey();
  const { flows: repoFlows, repositories } = useWorkspaceRepoFlows(space ?? active, enabled);
  const rows = usePoolFlowRows(space, enabled);
  return { pool: useMemo(() => appPool(rows, repoFlows, repositories), [rows, repoFlows, repositories]), rows, repositories };
}

/**
 * The pool `cast flow run` reads in a session's checkout: the checkout's own flows first, then the session's
 * workspace's. One lookup for every surface that names a session's flow (the Ship picker, a dry run's card), so they
 * cannot disagree. A null session reads the active workspace's pool (useWorkspaceFlowPool). The pool keeps the flows' own
 * labels; `namedForRepo` with the returned repository names a repository's replacement for a library flow.
 */
export function useSessionCheckoutPool(conversationId: string | null, enabled = true): { pool: AppFlow[]; workspace: string | null; repository: string | null } {
  const id = enabled ? conversationId : null;
  const workspace = useInboxStore((s) => (id ? sessionWorkspaceOf(s as any, id) : null));
  const root = useInboxStore((s) => (id ? sessionRootOf(s as any, id) : null));
  const repository = repositoryOfRemote(useInboxStore((s) => (id ? sessionRemoteOf(s as any, id) : null)));
  const repoFlows = useRepoFlows(root, repository);
  const { pool: shared, rows } = useWorkspaceFlowPool(id ? workspace : undefined, enabled);
  const pool = useMemo(() => (id ? appPool(rows, repoFlows) : shared), [id, rows, repoFlows, shared]);
  return { pool, workspace, repository };
}
