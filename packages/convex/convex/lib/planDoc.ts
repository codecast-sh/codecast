import type { Id } from "../_generated/dataModel";
import { parseWorkspaceKey } from "./accessKeys";
import { isSameWorkspace, requireSameWorkspace, resolveWorkspaceKey, workspaceForResource } from "./access";
import { teamVisibleConvTeam } from "../privacy";

type PlanDocReaders = { workspace: string; team_id?: Id<"teams">; conversation_id?: Id<"conversations"> };

/** The session a plan's doc follows, or null when the doc stays where it is (planDocReaders says when). */
function sessionToFollow(plan: any, session: any, workspace: string, docOwner: Id<"users">) {
  if (!session || String(docOwner) !== String(plan.user_id)) return null;
  const readers = parseWorkspaceKey(workspace);
  const follows = readers?.type === "team" ? String(session.team_id ?? "") === String(readers.teamId) : !teamVisibleConvTeam(session);
  return follows ? session._id : null;
}

/**
 * What gives a plan's doc the plan's readers: the plan's key now, and the
 * session the plan was made in, which moves both from then on. The team is
 * the one the plan is readable in, so the doc's team and key never name two
 * teams; a personal doc keeps the plan's team only while its session decides.
 *
 * The doc takes no session, and stays where it is, when
 *  - a person filed the plan as personal (`filedPersonal`), or must have: the
 *    plan is personal while a team sees its session;
 *  - the plan is in another team than its session, which was never that
 *    team's to share;
 *  - a teammate makes the doc: made private, it would be theirs alone and gone
 *    for the plan's owner.
 */
export async function planDocReaders(ctx: any, plan: any, docOwner: Id<"users">, filedPersonal = false): Promise<PlanDocReaders> {
  const workspace = await resolveWorkspaceKey(ctx, plan);
  const readers = parseWorkspaceKey(workspace);
  const session = plan.created_from_conversation_id ? await ctx.db.get(plan.created_from_conversation_id) : null;
  const conversation_id = filedPersonal ? null : sessionToFollow(plan, session, workspace, docOwner);
  return {
    workspace,
    team_id: readers?.type === "team" ? readers.teamId : conversation_id ? plan.team_id : undefined,
    ...(conversation_id ? { conversation_id } : {}),
  };
}

/**
 * What brings a stored doc in line with its plan, or null when nothing does.
 * Plans made from a session before their doc took it left the doc the team's
 * when the session was hidden. Only a doc a team reads is touched, and it never
 * gets a reader it does not have now: it goes back to its owner with its plan,
 * or takes the session it shares that team with.
 */
export async function planDocRepair(ctx: any, plan: any, doc: any): Promise<{ workspace: string; team_id?: Id<"teams">; conversation_id?: Id<"conversations"> } | null> {
  if (!plan.created_from_conversation_id || String(doc.plan_id ?? "") !== String(plan._id)) return null;
  if (doc.conversation_id || String(doc.user_id) !== String(plan.user_id)) return null;
  const held = parseWorkspaceKey(await resolveWorkspaceKey(ctx, doc));
  if (held?.type !== "team") return null;
  const workspace = await resolveWorkspaceKey(ctx, plan);
  const readers = parseWorkspaceKey(workspace);
  if (!readers || (readers.type === "team" && String(readers.teamId) !== String(held.teamId))) return null;
  const session = await ctx.db.get(plan.created_from_conversation_id);
  const conversation_id = String(session?.team_id ?? "") === String(held.teamId) ? sessionToFollow(plan, session, workspace, doc.user_id) : null;
  if (conversation_id) return { workspace, team_id: held.teamId, conversation_id };
  return readers.type === "personal" ? { workspace, team_id: undefined } : null;
}

/**
 * Whether a doc sits where a plan's own doc may: in the plan's workspace, in
 * the plan's team when it was made there by its team tag, or with the plan's
 * owner. Who may read it is canAccessDoc's to say, beside this.
 */
export function inPlanDocWorkspace(plan: any, doc: any): boolean {
  const { user_id, team_id } = plan;
  return [plan, { user_id, team_id }, { user_id }].some((at) => isSameWorkspace(doc, workspaceForResource(at)));
}

/**
 * Whether everyone who reads the plan may read the doc too. Text that goes on
 * into a session (a mention, the plan an agent is shown) needs this beside
 * canAccessDoc: the caller may be the only one who can open the doc, and the
 * session's readers get what is put in it.
 */
export function planReadersReadDoc(plan: any, doc: any): boolean {
  const at = workspaceForResource(plan);
  return isSameWorkspace(doc, at) || (at.type === "personal" && inPlanDocWorkspace(plan, doc));
}

export function requirePlanDocWorkspace(plan: any, doc: any) {
  if (!inPlanDocWorkspace(plan, doc)) requireSameWorkspace(doc, workspaceForResource(plan), "plan doc");
}

/** The short id of a plan made from a doc. */
export function generatePlanShortId(): string {
  const chars = "0123456789abcdefghijklmnopqrstuvwxyz";
  let id = "pl-";
  for (let i = 0; i < 4; i++) id += chars[Math.floor(Math.random() * chars.length)];
  return id;
}
