import type { Id } from "../_generated/dataModel";
import { teamVisibleConvTeam } from "../privacy";
import { computeWorkspaceKey } from "./access";
import { readDecisionDoc } from "./limitedDoc";

type Ctx = { db: any };

// The decision's long body as a docs row. A re-ask of an open question
// updates the row it already has instead of orphaning a new one, unless that
// one is limited and not open to whoever writes: they get one of their own.
export async function upsertDecisionDoc(
  ctx: Ctx,
  writer: Id<"users">,
  conversation: any,
  question: string,
  doc_md: string,
  now: number,
  existingDocId?: Id<"docs">,
): Promise<Id<"docs">> {
  const existing = await readDecisionDoc(ctx, { doc_id: existingDocId }, writer);
  if (existing.state === "open") {
    await ctx.db.patch(existing.doc._id, { title: question, content: doc_md, updated_at: now });
    return existing.doc._id;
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
