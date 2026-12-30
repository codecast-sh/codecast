// The one write of a conversation's visibility fields (CLAUDE.md "Workspace
// access vs routing"): it patches the row, drops the session from a role its
// team can no longer see, records the authority event and rewrites the stored
// workspace key of every linked work item.
//
// It lives apart from lib/access.ts on purpose. Dropping a session from its
// role reaches sessionOwnership, which reaches most of the function modules;
// with this function inside access.ts, the 64 modules that import access.ts
// for a read check all joined one import cycle, and every function in them
// loaded the same 3.26 MB bundle (ct-92329). Keep access.ts free of imports
// that lead back into the function modules.
import { makePermanent } from "./accessKeys";
import { isTeamOwnedConversation, keepTeamSessionVisible, refuseHidingTeamSession, TEAM_SESSION_STAYS_SHARED } from "./viewerTriage";
import { buildMoveToTeamUpdate, isTeamMember, PRIVATE_LOCK, teamReadLevel, teamVisibleConvTeam } from "../privacy";
import { internal } from "../_generated/api";
import { advanceCommentsAccessRevision } from "../commentViewWrites";
import type { Scheduler } from "convex/server";
import { Id } from "../_generated/dataModel";
import { flagPriorityRewrite, settleAcross } from "./prioritySessionCount";
import { roleDropForVisibility } from "./sessionTell";
import { recomputeWorkspaceForConversation } from "./access";
import { recordAuthorityEvent } from "./authorityEvents";
import { withOwnersAudit } from "./ownersAudit";
import { invalidateForConversation } from "./changesDirty";
import { restampDecisionTeams } from "./decisionTeam";
import { rerouteEscalatedWait } from "./inboxOwners";

type AccessCtx = { db: any; scheduler?: Scheduler };

/**
 * What a visibility write adds when it makes an open session private: the
 * moment its message links closed (lib/shareToken linkIsOn). One field in that
 * same write, so nothing is read per link, and opening the session again
 * brings none of them back. A link made afterwards is newer and opens.
 */
const closingMessageLinks = (before: { is_private?: boolean }, updates: Record<string, any>): Record<string, any> =>
  before.is_private === false && updates.is_private === true ? { ...updates, message_links_closed_at: Date.now() } : updates;

/**
 * Patch a conversation's visibility fields AND propagate the resulting access
 * key to linked work items in one call. Every visibility-changing write
 * (share, unshare, lock private, late path restamp, reparent) MUST go through
 * here — a raw ctx.db.patch of is_private / team_visibility / team_id /
 * auto_shared leaves linked tasks/plans/docs with a stale stored key.
 * Returns the number of work items rewritten.
 */
export async function patchConversationVisibility(
  ctx: AccessCtx,
  conversation: {
    _id: Id<"conversations">;
    user_id: Id<"users">;
    team_id?: Id<"teams">;
    is_private?: boolean;
    auto_shared?: boolean;
    team_visibility?: string;
  },
  updates: Record<string, any>,
  /** Who moved it; the owner when the caller does not know (a sweep, a late
   *  path restamp). Every visibility move is an authority event. */
  actor: Id<"users"> = conversation.user_id,
): Promise<number> {
  // A team role may hold only a session its team can see: a session that
  // stops being visible leaves the role, and its escalation, in this same
  // patch (org-roles-run-work.md R1, revised).
  // A static import. The Convex runtime refuses a dynamic import() ("dynamic
  // module import unsupported"), which took every share, unshare, lock-private
  // and retroactive directory share down with it from 2026-09-22. Nothing
  // under sessionOwnership imports this module, and convex/moduleLoad.test.ts
  // imports every entry to keep it that way.
  // A team session is always the team's to read, whole (team sessions spec):
  // nothing makes it private or summary-only while the team owns it. The
  // person-facing controls refuse first with a message; a sweep or a folder
  // rule reaching one here just leaves it as it is.
  if (await isTeamOwnedConversation(ctx as any, conversation._id, conversation)) {
    updates = keepTeamSessionVisible(updates);
    if (Object.keys(updates).length === 0) return 0;
  }
  updates = closingMessageLinks(conversation, updates);
  const drop = await roleDropForVisibility(ctx, { ...conversation, ...updates });
  const write = () => ctx.db.patch(conversation._id, drop ? { ...updates, ...drop.patch } : updates);
  // The role coming off with the team's sight of it is an owners change.
  const row = drop ? await ctx.db.get(conversation._id) : null;
  if (row) await withOwnersAudit(ctx, row, { user_id: actor }, "visibility", write);
  else await write();
  if (drop) await drop.tell();
  await flagPriorityRewrite(ctx, conversation as { priority_id?: Id<"priorities"> });
  await settleAcross(ctx, conversation._id);
  // Sharing a temporary session ends its being temporary: the team can read it now.
  if (updates.is_private === false || (updates.team_visibility !== undefined && updates.team_visibility !== "private")) await makePermanent(ctx, conversation._id, "share");
  const after = { ...conversation, ...updates };
  const VIS = ["is_private", "team_visibility", "team_id", "auto_shared"] as const;
  const pick = (row: Record<string, any>) => Object.fromEntries(VIS.filter((k) => k in updates).map((k) => [k, row[k]]));
  await recordAuthorityEvent(ctx, {
    kind: "conversation_visibility_changed",
    actor_user_id: actor,
    conversation: after,
    detail: { before: pick(conversation), after: pick(after) },
  });
  await invalidateForConversation(ctx, after);
  await refreshViewingAccess(ctx, after);
  // A standing escalation goes on when its person can no longer open it.
  if ((after as any).wait_up_person) await rerouteEscalatedWait(ctx as any, after);
  // A decision's team is routing (lib/decisionTeam.ts): it follows the conversation to its new team.
  if ("team_id" in updates && String(updates.team_id ?? "") !== String(conversation.team_id ?? "")) await restampDecisionTeams(ctx, conversation._id);
  return recomputeWorkspaceForConversation(ctx, after);
}

// Presence rows naming this conversation carry a copy of its access fields
// (viewingAccessStamp); a visibility move rewrites them in the same mutation,
// so the roster's gate never runs on a stale copy.
async function refreshViewingAccess(
  ctx: AccessCtx,
  conv: { _id: Id<"conversations">; team_id?: Id<"teams">; is_private?: boolean; team_visibility?: string },
): Promise<void> {
  const rows = await ctx.db
    .query("user_presence")
    .withIndex("by_viewing_conversation", (q: any) => q.eq("viewing_conversation_id", conv._id))
    .collect();
  const moved: Record<string, any> = {};
  if ("team_id" in conv) moved.team_id = conv.team_id;
  if ("is_private" in conv) moved.is_private = conv.is_private !== false;
  if ("team_visibility" in conv) moved.team_visibility = conv.team_visibility;
  for (const row of rows) {
    if (!row.viewing_access) continue;
    await ctx.db.patch(row._id, { viewing_access: { ...row.viewing_access, ...moved } });
  }
}

/**
 * The session menu's "Move to workspace" (dispatch moveSessionToWorkspace): a
 * team id shares the session with exactly that team, null makes it Personal.
 * The owner's choice, whatever folder the session runs in. Refuses anyone but
 * the owner, a team the owner is not in, and a team-owned session leaving its
 * team.
 */
export async function moveConversationToWorkspace(ctx: any, userId: Id<"users">, convId: string, teamId: string | null): Promise<void> {
  const id = ctx.db.normalizeId("conversations", convId);
  const conv = id ? await ctx.db.get(id) : null;
  if (!conv) throw new Error("Conversation not found");
  if (conv.user_id.toString() !== userId.toString()) throw new Error("Unauthorized");
  const from = teamVisibleConvTeam(conv);
  let team: Id<"teams"> | null = null;
  if (teamId === null) {
    await refuseHidingTeamSession(ctx, conv._id, { is_private: true });
    await patchConversationVisibility(ctx, conv, PRIVATE_LOCK);
  } else {
    team = ctx.db.normalizeId("teams", teamId);
    if (!team || !(await isTeamMember(ctx, userId, team))) throw new Error("Not a member of this team");
    if (conv.team_id && conv.team_id !== team && (await isTeamOwnedConversation(ctx, conv._id, conv))) {
      throw new Error(TEAM_SESSION_STAYS_SHARED);
    }
    await patchConversationVisibility(ctx, conv, buildMoveToTeamUpdate(conv, team));
  }
  // Who can read it changed: a viewer who regains access re-reads its comments (SRV-02).
  await advanceCommentsAccessRevision(ctx, conv);
  // Leaving a team takes its workers and subagents out of it too, as a folder move does.
  if (from && String(from) !== String(team)) {
    await ctx.scheduler?.runAfter(0, internal.folderMove.hideChildren, { parent_id: conv._id, cursor: null, depth: 0 });
  }
}

type SharingFacts = {
  user_id: Id<"users">;
  team_id?: Id<"teams">;
  is_private: boolean;
  auto_shared?: boolean;
  team_visibility?: "summary" | "full" | "private";
  started_at?: number;
};

/**
 * The sharing of a session that carries another session's words: a fork, an
 * agent switch, a handoff, a row the daemon found continuing another. `wanted`
 * is what the caller would give it (its folder's rule, or the original's own
 * sharing); the original caps it. The words never reach a team that could not
 * read them in the original, and one shared as a summary stays a summary.
 *
 * Where the folder's rule would share it and the original does not, the copy is
 * locked, since a later pass over the folder reads the copy's own (new) start
 * time and would open it.
 */
export async function copyPrivacy<P extends { team_id?: Id<"teams">; is_private: boolean; auto_shared?: true; team_visibility?: "summary" | "full" | "private" }>(
  ctx: { db: any },
  original: SharingFacts,
  wanted: P,
  folderShares = false,
): Promise<P | (P & typeof PRIVATE_LOCK)> {
  const lock = { ...wanted, ...PRIVATE_LOCK };
  if (original.is_private && original.team_visibility === "private") return lock;
  if (wanted.is_private || !wanted.team_id) return folderShares ? lock : wanted;
  const level = String(original.team_id ?? "") === String(wanted.team_id) ? await teamReadLevel(ctx, original) : "none";
  if (level === "none") return lock;
  return level === "summary" ? { ...wanted, team_visibility: "summary" } : wanted;
}
