// What an automatic restart of a hung host asks and says (cli hosts/autoReboot.ts, ct-118748). A machine with a
// flow running on it gets longer to come back before codecast restarts it, and the owner of each run there is told
// that its machine was restarted: the run's own runner died with the machine and can say nothing.

import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query } from "./functions";
import { verifyApiToken } from "./apiTokens";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { runSenderName } from "@codecast/shared/contracts/runSender";
import { distinctShortRef } from "./conversationSessionLookup";
import { runWorkflowOf } from "./lib/runGraph";
import { enqueuePendingMessage } from "./pendingMessages";
import { insertTaskComment } from "./tasks";

const args = { api_token: v.string(), device_ids: v.array(v.string()) };

/** The runs working on the caller's own machine now, whoever started them. One paused at a decision has nothing running there. */
async function runsOn(ctx: { db: any; auth?: any }, input: { api_token: string; device_ids: string[] }): Promise<Doc<"workflow_runs">[]> {
  const auth = await verifyApiToken(ctx as any, input.api_token, false);
  if (!auth) throw new ConvexError("Unauthorized");
  const runs: Doc<"workflow_runs">[] = [];
  for (const device of new Set(input.device_ids)) {
    const own = await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", auth.userId).eq("device_id", device)).first();
    if (!own) throw new ConvexError(`${device.slice(0, 8)} is not one of your machines`);
    runs.push(...await ctx.db.query("workflow_runs").withIndex("by_runner_device_status", (q: any) => q.eq("runner_device", device).eq("status", "running")).take(100));
  }
  return runs;
}

/** How many flows run on the machine, by any of its device ids. */
export const runningFlows = query({
  args,
  handler: async (ctx, input) => ({ running: (await runsOn(ctx, input)).length }),
});

/** Tell the owner of each run on the machine that it was restarted: a note on the run's task, and a message to the session that started it. */
export const tellRunOwners = mutation({
  args: { ...args, machine: v.string(), impaired_since: v.optional(v.number()) },
  handler: async (ctx, input) => {
    const now = Date.now();
    const down = input.impaired_since ? ` AWS had reported it unresponsive for ${Math.max(1, Math.round((now - input.impaired_since) / 60_000))} minutes.` : "";
    const runs = await runsOn(ctx, input);
    for (const run of runs) {
      const task: any = run.task_id ? await ctx.db.get(run.task_id) : null;
      const wf: any = await runWorkflowOf(ctx, run);
      const name = runSenderName(wf?.label || wf?.name || run.workflow_name || "flow", task?.short_id);
      const text = `${input.machine} stopped answering while ${name} was running there, so codecast restarted it.${down} The run's step was cut off. Once the machine is back its daemon resumes the run; if it does not move, look at it with \`cast workflow show ${task?.short_id ?? run._id}\`.`;
      if (task) await insertTaskComment(ctx, task._id, { author: "codecast", comment_type: "note", text }, undefined, { tokenOwner: run.user_id, run: { name, owner: run.user_id, ownerOnly: true } });
      const id = run.spawner_stand_in ? undefined : run.spawner_conversation_id as Id<"conversations"> | undefined;
      const spawner: Doc<"conversations"> | null = id ? await ctx.db.get(id) : null;
      if (!spawner || spawner.inbox_killed_at) continue;
      const subject: Doc<"conversations"> | null = run.primary_conversation_id ? await ctx.db.get(run.primary_conversation_id as Id<"conversations">) : null;
      const body = formatSessionMessage(subject ? await distinctShortRef(ctx, subject) : "unknown", text, subject ? {} : { name });
      // A send refused (a hosted session the run's owner does not own) leaves the note as the word.
      await enqueuePendingMessage(ctx, spawner, run.user_id, { content: body, client_id: `run:${run._id}:reboot:${now}` }).catch(() => {});
    }
    return { runs: runs.length };
  },
});
