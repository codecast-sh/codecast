// The docs a task's linked sessions wrote, for `cast task context`. Apart from
// tasks.ts, which has no room: an agent's read skips the docs of the sessions
// left out (searchSelf.sessionLeftOut, lib/noMemory.ts).
import { docRelatesToTask } from "@codecast/shared/tasks";
import type { Doc, Id } from "../_generated/dataModel";
import { canAccessConversation, canAccessDoc, isSameWorkspace, workspaceForConversation, workspaceForResource, workspacesMatch } from "./access";

/**
 * Related docs from the last three sessions linked to `task`. Query by
 * conversation_id so each scan loads only that conversation's docs: collecting
 * the user's entire docs table (full markdown content and all) per linked
 * conversation blew the 64 MB UDF heap for prolific doc authors.
 */
export async function relatedDocsOf(ctx: { db: any }, userId: Id<"users">, task: Doc<"tasks">, leftOut?: (conv: Doc<"conversations">) => boolean): Promise<{ title: string; doc_type: string; content: string }[]> {
  const relatedDocs: { title: string; doc_type: string; content: string }[] = [];
  for (const convId of (task.conversation_ids ?? []).slice(-3)) {
    const conversation = await ctx.db.get(convId);
    if (
      !conversation
      || leftOut?.(conversation)
      || !workspacesMatch(workspaceForConversation(conversation), workspaceForResource(task))
      || !(await canAccessConversation(ctx as any, userId, conversation))
    ) continue;
    const docs = await ctx.db
      .query("docs")
      .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", convId))
      .collect();
    // A session that began after the task existed came to work on it, so
    // everything it wrote is context. A session that predates the task
    // (the one that filed it, or a long-lived loop) contributes only what
    // it wrote for the task (docRelatesToTask).
    const startedAt = conversation.started_at ?? conversation._creationTime;
    const cameForTask = typeof startedAt === "number" && startedAt >= task.created_at;
    for (const d of docs) {
      if (
        !d.archived_at
        && (cameForTask || docRelatesToTask(d, task))
        && isSameWorkspace(d, workspaceForResource(task))
        && (await canAccessDoc(ctx as any, userId, d))
      ) {
        relatedDocs.push({ title: d.title, doc_type: d.doc_type, content: d.content || "" });
      }
    }
  }
  return relatedDocs;
}
