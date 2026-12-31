// What an automatic restart of a hung host asks and says (cli hosts/autoReboot.ts, ct-118748). A machine with a
// flow running on it gets longer to come back before codecast restarts it, and the owner of each run there is told
// that its machine was restarted: the run's own runner died with the machine and can say nothing.

import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { mutation, query } from "./functions";
import { verifyApiToken } from "./apiTokens";
import { noteOnRun, runRefOf } from "./lib/runNotes";
import { changeSessionToTell, runNameOf, spawnerToTell, tellSpawner } from "./lib/runSpawnerTell";
import { emitNotification } from "./notificationRouter";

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

/**
 * Tell the owner of each run on the machine that it was restarted: a note on the run's change and its task, which
 * reaches them, and a message to the session that started it, else to the one that wrote its change. A run with no task
 * and no session to tell notifies them itself.
 */
export const tellRunOwners = mutation({
  args: { ...args, machine: v.string(), impaired_since: v.optional(v.number()) },
  handler: async (ctx, input) => {
    const now = Date.now();
    const down = input.impaired_since ? ` AWS had reported it unresponsive for ${Math.max(1, Math.round((now - input.impaired_since) / 60_000))} minutes.` : "";
    const runs = await runsOn(ctx, input);
    for (const run of runs) {
      const task = run.task_id ? await ctx.db.get(run.task_id) : null;
      const name = await runNameOf(ctx, run, task);
      const happened = `${input.machine} stopped answering while ${name} was running there, so codecast restarted it.${down} Any step the run was working on was cut off. Once the machine is back its daemon resumes the run`;
      const text = `${happened}; if it does not move, look at it with \`cast workflow show ${await runRefOf(ctx, run)}\`.`;
      await noteOnRun(ctx, run, { kind: "note", author: "codecast", text, copy: true, notify: { tokenOwner: run.user_id, run: { name, owner: run.user_id, ownerOnly: true } } });
      const hears = (await spawnerToTell(ctx, run)) ?? (await changeSessionToTell(ctx, run));
      const told = !!hears && await tellSpawner(ctx, run, hears, { name, text, clientId: `run:${run._id}:reboot:${now}` });
      if (task || told) continue;
      await emitNotification(ctx, {
        event_type: "daemon_down",
        entity_type: "machine",
        entity_id: run.runner_device!,
        direct_recipient_id: run.user_id,
        actor_name: input.machine,
        message: `${happened}.`,
        push_subtitle: "Restarted by codecast",
        push_body: `${name.replace(/^the /, "The ")} was running there and resumes once the machine is back.`,
        link: `/workflows/runs/${run._id}`,
      });
    }
    return { runs: runs.length };
  },
});
