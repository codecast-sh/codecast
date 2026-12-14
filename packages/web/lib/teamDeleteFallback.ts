import { isConvexId } from "./entityLinks";

type TeamRow = { _id?: unknown; joined_at?: number } | null | undefined;

/**
 * The team a person's workspace moves to when `teamId` is deleted: their
 * oldest remaining team, the rule the server applies when it repoints
 * users.active_team_id (teams.endMembership). Undefined means Personal.
 */
export function teamDeleteFallback<T extends TeamRow>(teams: ReadonlyArray<T> | null | undefined, teamId: string): T | undefined {
  return (teams ?? [])
    .filter((t) => t?._id !== teamId && isConvexId(String(t?._id)))
    .sort((a, b) => (a?.joined_at ?? 0) - (b?.joined_at ?? 0))[0];
}
