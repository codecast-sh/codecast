// The team a decision routes to, stamped as session_decisions.team_id so a
// team's Decisions page and its Flows' decisions read one team's rows by index
// (by_team_status_created) instead of the deployment's newest. ROUTING only:
// every read still answers to userMayRead, except the pages published with a
// decision (decisionPageTeam). A decision about a problem goes to
// the problem's team, else to the asking conversation's; unset is personal.
import type { Doc, Id } from "../_generated/dataModel";
import { isTeamMember } from "../privacy";
import { isPriorityCard } from "./priorityCardAccess";

type Ctx = { db: any };

export function decisionTeamOf(
  conversation: Pick<Doc<"conversations">, "team_id"> | null,
  task: Pick<Doc<"tasks">, "team_id"> | null | undefined,
): Id<"teams"> | undefined {
  return task?.team_id ?? conversation?.team_id ?? undefined;
}

/** The stamp a stored row should carry now, read from its conversation and task. */
export async function decisionTeamFor(ctx: Ctx, row: Pick<Doc<"session_decisions">, "conversation_id" | "task_id">): Promise<Id<"teams"> | undefined> {
  const task: Doc<"tasks"> | null = row.task_id ? await ctx.db.get(row.task_id) : null;
  if (task?.team_id) return task.team_id;
  const conversation: Doc<"conversations"> | null = await ctx.db.get(row.conversation_id);
  return decisionTeamOf(conversation, task);
}

/**
 * The team whose members may open the pages published with this decision (lib/cardPages), or null for no team: then its readers alone.
 *
 * The one read of a routing team that grants something, by the founder's rule for these pages (sd-7973): closed to the
 * public, open to the whole team, with no narrower circle inside it by default, a private session's decision included.
 * The decision itself still answers to userMayRead. Null whenever the team is in doubt: none stamped, a stamp that is
 * not the team its session or task is in now, a deleted team, one its owner is not in. A priority card is its person's.
 */
export async function decisionPageTeam(
  ctx: Ctx,
  row: Doc<"session_decisions">,
  inTeam: (user: Id<"users">, team: Id<"teams">) => Promise<boolean> = (user, team) => isTeamMember(ctx as any, user, team),
): Promise<Id<"teams"> | null> {
  if (!row.team_id || isPriorityCard(row)) return null;
  if (String((await decisionTeamFor(ctx, row)) ?? "") !== String(row.team_id)) return null;
  const team = await ctx.db.get(row.team_id);
  if (!team || team.deleted_at || !(await inTeam(row.user_id, row.team_id))) return null;
  return row.team_id;
}

/** After a conversation moves team (patchConversationVisibility), its decisions move with it. */
export async function restampDecisionTeams(ctx: Ctx, conversationId: Id<"conversations">): Promise<number> {
  const rows: Doc<"session_decisions">[] = await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId)).take(500);
  let moved = 0;
  for (const r of rows) {
    // A priority card is routed by its workspace, not by the session it sits in (lib/priorityCardAccess).
    // An old row of the retired "suggested" status is its owner's alone and is routed to no team.
    if (isPriorityCard(r) || r.status === "suggested") continue;
    const team = await decisionTeamFor(ctx, r);
    if (String(team ?? "") === String(r.team_id ?? "")) continue;
    await ctx.db.patch(r._id, { team_id: team });
    moved++;
  }
  return moved;
}
