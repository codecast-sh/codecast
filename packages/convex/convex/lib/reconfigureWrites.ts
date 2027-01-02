// dispatch.ts: a gesture's patch as the server writes it, by the action that sent it: a convCommand's reconfigure fields,
// and nothing of a plan review's card.
import type { Id } from "../_generated/dataModel";
import { checkConversationAccess } from "../privacy";

// The row fields reconfigureSession writes from its own args. The web paints
// them in the command's draft, so they ride its patch too; the command reads the
// row as it was before the call (a folder move, a profile change), so they land
// only through it, and a refusal leaves them as they were.
const RECONFIGURE_WRITES = ["project_path", "git_root", "claude_profile", "claude_profile_model", "codex_profile", "codex_profile_model", "opencode_profile", "opencode_profile_model", "model", "effort", "agent_type"];

export function withoutCommandWrites(action: string, actionArgs: unknown, patches: any): any {
  // A plan review's card is answered by answerPlanReview alone (it writes the round, the notes and the one message): the
  // paint the web makes of the answer rides no patch, which dispatch would refuse, since the answer carries no plan mark.
  if (action === "answerPlanReview") {
    const { session_decisions: _paint, ...rest } = patches ?? {};
    return rest;
  }
  if (action !== "convCommand" || !Array.isArray(actionArgs) || actionArgs[1] !== "reconfigureSession") return patches;
  const convId = actionArgs[0];
  const fields = typeof convId === "string" ? patches?.conversations?.[convId] : undefined;
  if (!fields || typeof fields !== "object") return patches;
  const kept = Object.fromEntries(Object.entries(fields).filter(([k]) => !RECONFIGURE_WRITES.includes(k)));
  const { [convId]: _row, ...others } = patches.conversations;
  return { ...patches, conversations: Object.keys(kept).length > 0 ? { ...others, [convId]: kept } : others };
}

/** A person's rename is theirs to keep: the patch carries the custom marker even from a client that held
 *  only the list row, so the automatic titles leave the name alone. An undo rides its own action. */
export function withNameMarked(action: string, actionArgs: unknown, patches: any): any {
  if (action !== "renameSession" || !Array.isArray(actionArgs)) return patches;
  const convId = actionArgs[0];
  const fields = typeof convId === "string" ? patches?.conversations?.[convId] : undefined;
  if (typeof fields?.title !== "string" || !fields.title.trim()) return patches;
  return { ...patches, conversations: { ...patches.conversations, [convId as string]: { ...fields, title_is_custom: true } } };
}

/** A session's name is shared metadata: a teammate who reads it may rename it, the bar `cast rename` holds
 *  (conversations.cliRenameSession). Only the name: whatever else the patch carries stays the owner's and is
 *  dropped from `fields`. False when this is no rename, or not one this person may make. */
export async function teammateRename(ctx: { db: any }, userId: Id<"users">, conversation: any, fields: Record<string, any>): Promise<boolean> {
  if (typeof fields.title !== "string" || !fields.title.trim()) return false;
  if ((await checkConversationAccess(ctx, userId, conversation)) !== "team") return false;
  for (const k of Object.keys(fields)) if (k !== "title" && k !== "title_is_custom") delete fields[k];
  return true;
}
