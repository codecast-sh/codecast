import type { Id } from "../_generated/dataModel";
import { teamVisibleConvTeam } from "../privacy";
import { computeWorkspaceKey } from "./access";

type Ctx = { db: any };

// The decision's long body as a docs row. A re-ask of an open question
// updates the row it already has instead of orphaning a new one.
export async function upsertDecisionDoc(
  ctx: Ctx,
  conversation: any,
  question: string,
  doc_md: string,
  now: number,
  existingDocId?: Id<"docs">,
): Promise<Id<"docs">> {
  if (existingDocId) {
    const doc = await ctx.db.get(existingDocId);
    if (doc) {
      await ctx.db.patch(existingDocId, { title: question, content: doc_md, updated_at: now });
      return existingDocId;
    }
  }
  return ctx.db.insert("docs", {
    user_id: conversation.user_id,
    team_id: teamVisibleConvTeam(conversation),
    workspace: computeWorkspaceKey({ user_id: conversation.user_id } as any, conversation as any),
    title: question,
    content: doc_md,
    doc_type: "decision",
    source: "agent",
    conversation_id: conversation._id,
    project_path: conversation.project_path,
    created_at: now,
    updated_at: now,
  });
}
