// What a run stopped on the server says to the session that started it
// (workflow_runs.cancelCore).

import type { Doc } from "../_generated/dataModel";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { runSenderName } from "@codecast/shared/contracts/runSender";
import { enqueuePendingMessage } from "../pendingMessages";
import { distinctShortRef } from "../conversationSessionLookup";
import { runWorkflowOf } from "./runGraph";

/**
 * Tell the session that started a run, which may be parked on it (lib/parkedWake "run"), that the run stopped on the
 * server. Its runner exits on that stop without a word (runner.ts RunEndedOnServer), so without this nothing wakes the
 * session and its pin goes unverified once the stamp drops (ct-112910). Queued as a pending message, the session's
 * daemon delivers it when its machine is next online, as a machine-opened turn (the pin carries, ct-112385). A stand-in
 * spawner (a project lead's standing session) started nothing, and a killed session is left alone.
 */
export async function tellSpawnerRunStopped(ctx: { db: any; scheduler?: any }, run: any, reason: string): Promise<void> {
  if (!run.spawner_conversation_id || run.spawner_stand_in || run.run_kind === "workflow") return;
  const spawner: Doc<"conversations"> | null = await ctx.db.get(run.spawner_conversation_id);
  if (!spawner || spawner.inbox_killed_at) return;
  const task: any = run.task_id ? await ctx.db.get(run.task_id) : null;
  const wf: any = await runWorkflowOf(ctx, run);
  const named = runSenderName(wf?.label || wf?.name || run.workflow_name || "flow", task?.short_id);
  const content = `${named.replace(/^the /, "The ")} stopped: ${reason.replace(/^Stopped:\s*/, "").replace(/\.$/, "")}. Nothing more is waiting on this session for it.`;
  const subject: Doc<"conversations"> | null = run.primary_conversation_id ? await ctx.db.get(run.primary_conversation_id) : null;
  const from = subject ? await distinctShortRef(ctx, subject) : "unknown";
  const body = formatSessionMessage(from, content, subject ? {} : { name: named });
  // A send refused (a hosted session the run's owner does not own) leaves the stop as it is.
  await enqueuePendingMessage(ctx, spawner, run.user_id, { content: body, client_id: `run:${run._id}:end:stopped` }).catch(() => {});
}
