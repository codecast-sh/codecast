import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { SeatState } from "@codecast/convex/convex/teamBilling";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { isConvexId } from "../store/inboxStore";

export type EnforcedSeatState = Extract<SeatState, { enforced: true }>;

/**
 * The team's seat plan when seat billing is on here, else null. A just-created
 * team holds a "team-stub-…" id until its create echoes, and the server refuses
 * that as a team id, so the query waits for the real one.
 */
export function useSeatState(teamId: Id<"teams">): EnforcedSeatState | null {
  const state = useQueryNoThrow(api.teamBilling.getSeatState, isConvexId(teamId) ? { team_id: teamId } : "skip").data;
  return state?.enforced ? state : null;
}
