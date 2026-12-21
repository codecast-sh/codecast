// Whether a trigger's next run lands in a session private to one person, so
// it may be told about that person's own mail or texts (decision sd-5121,
// lib/personalData.ts).
//
// A run injects into a session that exists now (the session that armed it,
// or a project's main session) or starts a fresh one. Only the first kind
// can be checked: a fresh session's visibility is decided when the daemon
// creates it, so it is never assumed private.

import type { Doc, Id } from "../_generated/dataModel";
import { personalDataAccess } from "./personalData";
import { projectRunsInline } from "./agentTaskRows";
import { mainSessionFor } from "./projectMainSession";

export async function triggerRunPrivateTo(
  ctx: { db: any },
  task: Pick<Doc<"agent_tasks">, "user_id" | "originating_conversation_id" | "project_id" | "project_spawn">,
  ownerId: Id<"users">,
): Promise<boolean> {
  if (task.user_id !== ownerId) return false;
  let conversation: Doc<"conversations"> | null = null;
  if (task.project_id && projectRunsInline(task)) {
    const project = await ctx.db.get(task.project_id);
    conversation = project ? await mainSessionFor(ctx, project) : null;
  } else {
    // Only originating_conversation_id names the session a run injects into.
    // A --spawn trigger leaves it empty and keeps its parent in
    // target_conversation_id, but its runs start fresh sessions, so the
    // parent's privacy says nothing about where the event lands.
    const id = task.originating_conversation_id;
    conversation = id ? await ctx.db.get(id) : null;
  }
  if (!conversation) return false;
  return (await personalDataAccess(ctx, conversation as any, ownerId)).ok;
}
