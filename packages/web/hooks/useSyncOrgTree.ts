// Org tree — store-fed singleton (docs/architecture/org-roles.md S6). Mirrors
// useSyncSessionThreads: the page paints from the cached snapshot; the feeder
// replaces it as the server recomputes. Scoped by the active team pointer
// (clientState.ui.active_team_id; absent = the personal workspace), or by the
// org scope while a surface with a workspace of its own is open (useOrgScope).

import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useWatchEffect } from "./useWatchEffect";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { useSyncCollection } from "./useSyncCollection";
import type { OrgTree } from "../components/org/orgTypes";
import { windowOrgTree } from "../store/orgSlice";

const api = _api as any;

/** Convex answers a query that isn't deployed with this exact text; the page
 *  treats it as "backend not shipped" and runs on the fixture. The generated
 *  `api` is a proxy that resolves ANY path, so this cannot be checked statically. */
export function isMissingFunctionError(error: Error | undefined): boolean {
  return !!error && /Could not find public function/i.test(error.message ?? "");
}

// The team argument both feeders share. Web reads the mirrored pointer.
// Mobile switches teams through users.active_team_id alone and never writes
// the mirror, so it hands over the canonical pointer instead (null = the
// personal workspace). A team stub id (createTeam in flight) is not a Convex
// id: skip until it resolves, because falling back to `{}` would load the
// PERSONAL org into the slot under the team just created.
// A surface reading a workspace of its own (/line, useOrgScope) moves every
// org feeder in the window to that workspace while it is open.
function useOrgTeamArg(canonicalTeamId?: string | null, enabled = true): Record<string, string> | "skip" {
  const mirroredTeamId = useInboxStore((s) => s.clientState.ui?.active_team_id);
  const scope = useInboxStore((s) => s.orgScope);
  const scopedTeamId = scope ? (scope.startsWith("team:") ? scope.slice(5) : null) : undefined;
  const activeTeamId = canonicalTeamId !== undefined ? canonicalTeamId : scopedTeamId !== undefined ? scopedTeamId : mirroredTeamId;
  if (!enabled) return "skip";
  return !activeTeamId ? {} : isConvexId(activeTeamId) ? { team_id: activeTeamId } : "skip";
}

function useOrgFeed(query: any, canonicalTeamId?: string | null, enabled = true, every?: number) {
  const { ready, error, refused, retry } = useSyncCollection("orgTree", query, useOrgTeamArg(canonicalTeamId, enabled), every ? { every } : undefined);
  return { ready, error, missing: isMissingFunctionError(error), refused, retry };
}

/** How far the org's session figures (counts, sessions, a scope's summary and feed, a role's brief) may run behind. Each of
 *  those queries reads every recent session of the workspace (5,500 rows, 2.5 s), and any session's write re-runs it,
 *  so held live they never stop. Keep it well under ORG_INTENT_TTL_MS: an edit waits that long for its echo. */
export const ORG_FIGURES_EVERY_MS = 20_000;

/** The feeder alone, for a surface that only NAMES roles (an owner chip, the
 *  role picker, the task board, the inbox): it subscribes to org.roles, which
 *  reads roles and seats and no session, so it re-runs only when the org
 *  changes. Read the roles with useOrgRoles. A surface that draws sessions,
 *  counts or a standing agent's live state uses useSyncOrgTree instead.
 *  `enabled` false skips the subscription (a workspace with Org off). */
export function useSyncOrgTreeFeeder(canonicalTeamId?: string | null, enabled = true): { ready: boolean; error?: Error; missing: boolean; refused: boolean; retry: () => void } {
  return useOrgFeed(api.org.roles, canonicalTeamId, enabled);
}

/** The full tree feeder (org.tree): people, per role sessions and counts, and
 *  the standing agents' live state, for the surfaces that draw those. It is
 *  read every ORG_FIGURES_EVERY_MS. The roles feed stays live beside it, so a
 *  change to the org itself still shows at once. */
export function useSyncOrgTreeFull(canonicalTeamId?: string | null): { ready: boolean; error?: Error; missing: boolean; refused: boolean; retry: () => void } {
  useSyncOrgTreeFeeder(canonicalTeamId);
  return useOrgFeed(api.org.tree, canonicalTeamId, true, ORG_FIGURES_EVERY_MS);
}

export function useSyncOrgTree(): { tree: OrgTree | null; ready: boolean; error?: Error; missing: boolean; refused: boolean; retry: () => void } {
  const state = useSyncOrgTreeFull();
  const tree = useInboxStore(windowOrgTree);
  return { tree, ...state };
}

/** Holds the window's org tree to `key` (a workspace key) while the calling surface is mounted: the org
 *  feeders follow it and a push for another workspace is refused (orgSlice orgTreeFor). Null: the app's
 *  active workspace. For a surface that reads a workspace of its own (WorkspaceScopeProvider). */
export function useOrgScope(key: string | null): void {
  useWatchEffect(() => {
    if (!key) return;
    useInboxStore.setState({ orgScope: key });
    return () => { if (useInboxStore.getState().orgScope === key) useInboxStore.setState({ orgScope: null }); };
  }, [key]);
}
