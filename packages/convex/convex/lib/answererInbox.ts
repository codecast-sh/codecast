// A person who answers a decision in their own words is talking to the session
// that asked, so under the owners model that session joins their inbox, even
// when their client never loaded it (a role's hand, a worker, a teammate's
// session). Split out of sessionDecisions.ts for its max-lines pin.
import type { Doc, Id } from "../_generated/dataModel";
import { isRunLog } from "@codecast/shared/contracts";
import { ownersOf } from "@codecast/shared/contracts/sessionOwners";
import { ownersModelOn, sessionOwnerFactsOf } from "../sessionOwners";
import { canAccessConversation } from "./access";
import { writeOwnersChange } from "./ownersChange";
import { isPriorityCard } from "./priorityCardAccess";
import { isTeamOwnedConversation } from "./viewerTriage";

type AnswerPatch = { status?: string; answer_index?: number; answer_text?: string; answer_json?: unknown };

/** The answer is typed words that reach the asking session: no option pick, no
 *  run's gate, no silent card, no priority card (web lib/decisionAnswer
 *  isOwnWordsTalk is the client's half). */
function isOwnWordsTalk(row: Doc<"session_decisions">, patch: AnswerPatch): boolean {
  return patch.status === "answered" && !!patch.answer_text?.trim() && patch.answer_index === undefined && patch.answer_json === undefined &&
    !row.workflow_run_id && !row.silent && !isPriorityCard(row);
}

/** Adds the answerer as an owner of the asking session. A standing role's seat
 *  and a team session are left alone: a seat's owners are its managers on the
 *  org chart, and a team session is already in every member's inbox. */
export async function putInAnswerersInbox(ctx: { db: any }, row: Doc<"session_decisions">, patch: AnswerPatch, userId: Id<"users">): Promise<void> {
  if (!isOwnWordsTalk(row, patch)) return;
  const conv = await ctx.db.get(row.conversation_id);
  if (!conv || conv.standing_role_id || conv.anchor_id || isRunLog(conv)) return;
  if (!(await ownersModelOn(ctx, conv))) return;
  if (await isTeamOwnedConversation(ctx, conv._id, conv)) return;
  const current = ownersOf(await sessionOwnerFactsOf(ctx, conv));
  if (current.people.includes(String(userId)) || current.implicitStarter === String(userId)) return;
  if (!(await canAccessConversation(ctx as any, userId, conv))) return;
  // An agent account never owns a session (assertHumanOwner). Nothing else
  // refuses a person adding themselves, so a throw past here is a fault: it
  // fails the answer whole rather than leave owner rows without their cache.
  if ((await ctx.db.get(userId))?.is_bot) return;
  await writeOwnersChange(ctx, userId, conv, { add: [String(userId)] }, { checkEdit: true, hold: "filed" });
}
