import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useMemo } from "react";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { stampRoster } from "../lib/activeTeam";
import { liveRoomsSig } from "../lib/faces/roomSigs";
import { useSyncCollection } from "./useSyncCollection";

/** How often a window asks for the roster. Every teammate's heartbeat and presence report moves it, so held live it ran
 *  500 times a minute for dots that say who is around (2027-01-02). */
export const ROSTER_EVERY_MS = 10_000;

/** The team roster (teams.getTeamMembers) into `teamMembers`. A feeder only:
 *  surfaces read the store, so they paint the cached roster, and a terminal
 *  server error degrades to that cache instead of unmounting anything. On
 *  2026-09-21 a half-saved edit of getTeamMembers reached prod for about a
 *  minute, and every surface reading a plain useQuery stayed broken for hours.
 *  One hook for the web header and the phone's sync bridge. Each row is
 *  stamped with the team it answers for, so teamMembersOf (lib/activeTeam)
 *  can refuse a roster held over from another team.
 *  Asked on a clock, and at once when a huddle starts, ends or changes people
 *  (the live rooms say so). `live` holds it, for a page that manages the members. */
export function useSyncTeamMembers(teamId: Id<"teams"> | string | undefined | null, { live = false }: { live?: boolean } = {}): { error: Error | undefined } {
  const team = teamId ? String(teamId) : "";
  const rooms = useInboxStore((s) => (live ? "" : liveRoomsSig(s.liveRooms as any)));
  const opts = useMemo(
    () => ({ select: (rows: unknown) => stampRoster(rows, team), ...(live ? {} : { every: ROSTER_EVERY_MS, stamp: rooms }) }),
    [team, live, rooms],
  );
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
