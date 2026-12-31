// Who may read a team activity event. The rows are recorded for every session
// routed to a team, private ones included, and carry the session's title and
// branch, so every list of them asks here.
import type { Doc, Id } from "../_generated/dataModel";
import { canTeamMemberReadSummary, isTeamMember } from "../privacy";

export type ActivityEventReader = {
  mayRead: (event: Pick<Doc<"team_activity_events">, "team_id" | "actor_user_id" | "related_conversation_id">) => Promise<boolean>;
  /** Sessions looked up so far, for a caller that keeps a read budget. */
  sessionsChecked: () => number;
  /** Whether judging this event would look up a session not seen yet. */
  needsLookup: (event: Pick<Doc<"team_activity_events">, "actor_user_id" | "related_conversation_id">) => boolean;
};

/** The person's own events, and those of teams they are in, a session's only while its summary is shared with them. */
export function activityEventReader(ctx: { db: any }, viewer: Id<"users">): ActivityEventReader {
  const teams = new Map<string, Promise<boolean>>();
  const sessions = new Map<string, Promise<boolean>>();
  const own = (e: { actor_user_id: unknown }) => String(e.actor_user_id) === String(viewer);
  return {
    sessionsChecked: () => sessions.size,
    needsLookup: (e) => !own(e) && !!e.related_conversation_id && !sessions.has(String(e.related_conversation_id)),
    mayRead: async (e) => {
      if (own(e)) return true;
      const team = String(e.team_id);
      if (!teams.has(team)) teams.set(team, isTeamMember(ctx, viewer, e.team_id));
      if (!(await teams.get(team))) return false;
      if (!e.related_conversation_id) return true;
      const key = String(e.related_conversation_id);
      if (!sessions.has(key)) {
        sessions.set(key, ctx.db.get(e.related_conversation_id).then((conv: any) => !!conv && canTeamMemberReadSummary(ctx, viewer, conv)));
      }
      return await sessions.get(key)!;
    },
  };
}
