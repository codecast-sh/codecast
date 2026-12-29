// Who answers for a change that reached main: its session, else its person. A rollback's task and reminders
// (deployRollback.ts) and a run-stop incident (flowStops.ts) go to them.
import type { Doc, Id } from "../_generated/dataModel";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { workspaceGrantsAccess } from "./accessKeys";
import { memberByLogin, runThatMerged, sessionToTell } from "./mainRedBrief";
import { enqueuePendingMessage } from "../pendingMessages";
import { SYSTEM_SENDER } from "../sendAttribution";

/** `session` is null when none may be told: then the person is. */
export type ChangeOwner = { user_id: Id<"users">; session: Doc<"conversations"> | null };

/** A session `user` still answers from: theirs, and not ended (a message to an ended one bounces). */
async function openSessionOf(ctx: any, id: Id<"conversations"> | undefined, user: Id<"users">): Promise<Doc<"conversations"> | null> {
  const conv: Doc<"conversations"> | null = id ? await ctx.db.get(id) : null;
  return conv && !conv.ended_at && String(conv.user_id) === String(user) ? conv : null;
}

/** Who a run belongs to: its person, and the session that started it. Null once they left the workspace. */
export async function ownerOfRun(ctx: any, run: Doc<"workflow_runs">, workspace: string): Promise<ChangeOwner | null> {
  if (!(await workspaceGrantsAccess(ctx, run.user_id, workspace))) return null;
  return { user_id: run.user_id, session: await openSessionOf(ctx, run.spawner_conversation_id, run.user_id) };
}

/**
 * Who a commit on main belongs to: the session its trailer names, when that session may be told (sessionToTell), else
 * whoever's change run merged it, else its author or pusher by GitHub login. Null when none is in the workspace.
 */
export async function ownerOfCommit(ctx: any, commit: Doc<"commits">, scope: { workspace: string; team_id?: Id<"teams"> }): Promise<ChangeOwner | null> {
  const session = await sessionToTell(ctx, commit, scope);
  if (session && (await workspaceGrantsAccess(ctx, session.user_id, scope.workspace))) return { user_id: session.user_id, session: session.ended_at ? null : session };
  const run = await runThatMerged(ctx, scope.workspace, commit.sha.toLowerCase(), commit.main_at ?? commit.timestamp);
  const ran = run ? await ownerOfRun(ctx, run, scope.workspace) : null;
  if (ran) return ran;
  const user = (await memberByLogin(ctx, commit.author_login, scope.workspace)) ?? (await memberByLogin(ctx, commit.pushed_by, scope.workspace));
  return user ? { user_id: user, session: null } : null;
}

/** One line from codecast into a session, at most once per `clientId`. One that cannot be sent is logged: it never fails
 *  the rollback, reminder sweep or stop it reports. */
export async function tellOwnerSession(ctx: any, conv: Doc<"conversations">, text: string, clientId: string, intent?: "inform"): Promise<void> {
  try {
    await enqueuePendingMessage(ctx, conv, conv.user_id, { content: formatSessionMessage("unknown", text, { name: SYSTEM_SENDER, ...(intent ? { intent } : {}) }), client_id: clientId });
  } catch (e) {
    console.error(`[changeOwners] ${conv._id} not told (${clientId}): ${e instanceof Error ? e.message : String(e)}`);
  }
}
