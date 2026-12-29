// What the server says about a run to the session that started it: who may hear it, and how it is sent.

import { formatSessionMessage } from "@codecast/shared/contracts";
import { runSenderName } from "@codecast/shared/contracts/runSender";
import type { Doc } from "../_generated/dataModel";
import { distinctShortRef } from "../conversationSessionLookup";
import { enqueuePendingMessage } from "../pendingMessages";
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

/** The name the run's messages go out under, as its runner signs them. */
export async function runNameOf(ctx: { db: any }, run: Doc<"workflow_runs">, task: Doc<"tasks"> | null): Promise<string> {
  const wf = await runWorkflowOf(ctx, run);
  return runSenderName(wf?.label || wf?.name || run.workflow_name || "flow", task?.short_id);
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
