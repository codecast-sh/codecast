// What the server says about a run to the session that started it: who may hear it, and how it is sent.

import { formatSessionMessage } from "@codecast/shared/contracts";
import { runSenderName } from "@codecast/shared/contracts/runSender";
import type { Doc } from "../_generated/dataModel";
import { distinctShortRef } from "../conversationSessionLookup";
import { enqueuePendingMessage } from "../pendingMessages";
import { resolveWorkspaceKey, workspaceGrantsAccess } from "./accessKeys";
import { runWorkflowOf } from "./runGraph";

/**
 * The session to tell about a run: the one that started it. A stand-in spawner (a project lead's standing session)
 * started nothing, a role's run names its role's standing session (orgLine startRoleRun), whose line looks after its
 * runs itself, and a killed session is left alone: null for each.
 */
export async function spawnerToTell(ctx: { db: any }, run: Doc<"workflow_runs">): Promise<Doc<"conversations"> | null> {
  if (!run.spawner_conversation_id || run.spawner_stand_in || run.org_role_id) return null;
  const spawner: Doc<"conversations"> | null = await ctx.db.get(run.spawner_conversation_id);
  return spawner && !spawner.inbox_killed_at ? spawner : null;
}

/**
 * The session that hears what became of a run nobody's session started, or whose starter cannot hear it: the one that
 * wrote its change, else the one that asked for it (changes.md CH11). A role's line looks after its own runs. One whose
 * person may not read the run hears nothing: a teammate's private task may hold the change by now.
 */
export async function changeSessionToTell(ctx: { db: any }, run: Pick<Doc<"workflow_runs">, "change_id" | "org_role_id" | "workspace" | "user_id">): Promise<Doc<"conversations"> | null> {
  const change: Doc<"code_changes"> | null = run.change_id && !run.org_role_id ? await ctx.db.get(run.change_id) : null;
  for (const id of [change?.writer_conversation_id, change?.asked_by_conversation_id]) {
    const conv: Doc<"conversations"> | null = id ? await ctx.db.get(id) : null;
    if (conv && !conv.inbox_killed_at && (await workspaceGrantsAccess(ctx, conv.user_id, await resolveWorkspaceKey(ctx, run)))) return conv;
  }
  return null;
}

/** The name the run's messages go out under, as its runner signs them. */
export async function runNameOf(ctx: { db: any }, run: Doc<"workflow_runs">, task: Doc<"tasks"> | null): Promise<string> {
  const wf = await runWorkflowOf(ctx, run);
  const change: Doc<"code_changes"> | null = !task && run.change_id ? await ctx.db.get(run.change_id) : null;
  return runSenderName(wf?.label || wf?.name || run.workflow_name || "flow", task?.short_id ?? change?.short_id);
}

/**
 * Send `text` about the run to `spawner` (spawnerToTell), from the run's own session when it has one, else under
 * `name`. False when the send was refused (a hosted session the run's owner does not own).
 */
export async function tellSpawner(ctx: any, run: Doc<"workflow_runs">, spawner: Doc<"conversations">, say: { name: string; text: string; clientId: string }): Promise<boolean> {
  const subject: Doc<"conversations"> | null = run.primary_conversation_id ? await ctx.db.get(run.primary_conversation_id) : null;
  const content = formatSessionMessage(subject ? await distinctShortRef(ctx, subject) : "unknown", say.text, subject ? {} : { name: say.name });
  return await enqueuePendingMessage(ctx, spawner, run.user_id, { content, client_id: say.clientId }).then(() => true, () => false);
}
