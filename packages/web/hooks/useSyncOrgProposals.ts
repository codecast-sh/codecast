// Staffing proposals — store-fed (docs/architecture/org-staffing.md S4, S5).
// Two feeders into two collections: the workspace's proposal list, whose open
// proposals bring their changes, so any of them paints whole wherever it is
// drawn (a transcript, the org drawer) without asking again; and one proposal
// by id with its changes, for a settled one or another workspace's. The page
// joins them with joinProposals and paints from the store.
//
// Both collections are delta windows (a workspace switch or a get for one
// proposal never prunes the rest), so each feeder names the scope its answer
// is complete for and prunes what that scope no longer carries: the list is
// authoritative for its workspace's rows, the get for one proposal's changes.
// Without that, a row nothing on the server ever confirms (a hand-injected
// proposal, a change deleted server side) lives in the persisted cache forever.
import { useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { useSyncCollection } from "./useSyncCollection";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { isMissingFunctionError } from "./useSyncOrgTree";
import { proposalListScope } from "../components/org/staffingModel";

const api = _api as any;

/** Payload rows split into list rows and their changes, the changes stored in one write. A row's own changes are the complete set for it; a row sent without any (a settled one in the list) says nothing about them. */
function storeProposals(payloads: any[]): any[] {
  const whole = new Set<string>();
  const changes: any[] = [];
  const rows = payloads.map(({ changes: own, ...row }) => {
    if (Array.isArray(own)) {
      whole.add(row._id);
      changes.push(...own);
    }
    return row;
  });
  if (whole.size) useInboxStore.getState().syncTable("orgProposalChanges", changes, { pruneAbsentScope: (c: any) => whole.has(c?.proposal_id) });
  return rows;
}

/** One `orgProposals.get` answer into the store (this hook, and the prefetcher in useAddressedPrefetch). */
export function ingestProposal(payload: any): void {
  if (payload) useInboxStore.getState().syncTable("orgProposals", storeProposals([payload]));
}

/** null = the server refused the caller (no identity yet on a fresh
 *  subscription, a token refresh beat, a team the viewer left). That is not
 *  an authoritative empty list: returning undefined makes useSyncCollection
 *  skip the push, so no prune runs and no durable exclude tombstone lands on
 *  every proposal in scope. */
export const selectList = (payload: any): any[] | undefined => (payload && Array.isArray(payload.proposals) ? storeProposals(payload.proposals) : undefined);

const OPEN_CHANGES = { open_changes: true };

/** The active workspace's proposals, scoped like the org tree. */
export function useSyncOrgProposals(enabled = true): { ready: boolean; error?: Error; missing: boolean } {
  const activeTeamId = useInboxStore((s) => s.clientState.ui?.active_team_id);
  const teamArg = !enabled ? "skip" : !activeTeamId ? OPEN_CHANGES : isConvexId(activeTeamId) ? { ...OPEN_CHANGES, team_id: activeTeamId } : "skip";
  const teamId = teamArg !== "skip" ? (teamArg as { team_id?: string }).team_id : undefined;
  const syncOpts = useMemo(() => ({ pruneAbsentScope: proposalListScope(teamId) }), [teamId]);
  const { ready, error } = useSyncCollection("orgProposals", api.orgProposals.list, teamArg, { select: selectList, syncOpts });
  return { ready, error, missing: isMissingFunctionError(error) };
}

/**
 * One proposal by short id ("op-7") or row id, whatever workspace it lives
 * in: the payload fans out into the `orgProposals` row (so a link into
 * another workspace resolves to a row the page can name) and the
 * `orgProposalChanges` rows. `missing` is a server answer of null: no such
 * proposal, or one the viewer cannot read.
 */
export function useSyncOrgProposal(proposal: string | null): { ready: boolean; missing: boolean; error?: Error } {
  const { data, error } = useQueryNoThrow(api.orgProposals.get, proposal ? { proposal } : "skip");
  useConvexSync(data, ingestProposal);
  const ready = !!proposal && data !== undefined;
  return { ready, missing: ready && data === null, error };
}
