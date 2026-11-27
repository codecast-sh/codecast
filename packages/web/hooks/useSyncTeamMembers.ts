import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useMemo } from "react";
import { withTeamRoster } from "../lib/activeTeam";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { useSyncCollection } from "./useSyncCollection";

/** The team roster (teams.getTeamMembers) into `teamMembers`. A feeder only:
 *  surfaces read the store, so they paint the cached roster, and a terminal
 *  server error degrades to that cache instead of unmounting anything. On
 *  2026-09-21 a half-saved edit of getTeamMembers reached prod for about a
 *  minute, and every surface reading a plain useQuery stayed broken for hours.
 *  One hook for the web header and the phone's sync bridge. Each row is
 *  stamped with the team it answers for, so teamMembersOf (lib/activeTeam)
 *  can refuse a roster held over from another team, and teamMembersFor
 *  can read a named team's people beside the active one's. */
export function useSyncTeamMembers(teamId: Id<"teams"> | string | undefined | null): { error: Error | undefined } {
  const team = teamId ? String(teamId) : "";
  // Laid over the other teams' held rows rather than replacing them: the
  // header feeds the active team while a decision's Pass feeds its own.
  const opts = useMemo(() => ({ select: (rows: unknown) => withTeamRoster(useInboxStore.getState(), rows, team) }), [team]);
  const { error } = useSyncCollection(
    "teamMembers",
    api.teams.getTeamMembers,
    // isConvexId: a just-created team holds an optimistic stub id until the
    // server echoes, and a stub is not an Id<"teams">.
    teamId && isConvexId(String(teamId)) ? { team_id: teamId as Id<"teams"> } : "skip",
    opts,
  );
  return { error };
}
