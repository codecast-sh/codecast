// The runs that wait because every machine they may use is full (lib/runChoice.ts). Such a run is a pending row with
// `waiting_for_room` and nothing else: no machine, no command, no worktree. Each accepted resource report of one of its
// owner's machines asks again and starts what now has room, oldest first. The start is one mutation that reads the row
// and clears the mark, so two reports arriving together start it once; a cancel ends the row and the mark with it.
import type { Doc, Id } from "../_generated/dataModel";
import { AUTO_DEVICE, chooseRunMachine } from "./runChoice";
import { insertRunCommand } from "./runCommand";
import { unfitFor } from "./runFit";

/** The most waiting runs one report looks at. */
const WAITING_READ = 50;

export async function startWaitingRuns(ctx: { db: any }, userId: Id<"users">, now = Date.now()): Promise<string[]> {
  const waiting: Doc<"workflow_runs">[] = await ctx.db.query("workflow_runs")
    .withIndex("by_user_waiting_room", (q: any) => q.eq("user_id", userId).gt("waiting_for_room.since", 0)).take(WAITING_READ);
  const started: string[] = [];
  for (const run of waiting) {
    const w = run.waiting_for_room!;
    if (run.status !== "pending") { await ctx.db.patch(run._id, { waiting_for_room: undefined }); continue; }
    const ask = { asker: w.asker, project_path: w.asker_path, origin: w.origin, waiting: true, unfit: (d: Doc<"devices">) => unfitFor(d, { needs: w.needs, flow: w.flow, now }) };
    let choice = await chooseRunMachine(ctx, userId, { ...ask, target: w.target }, now);
    // The machine it was named for was closed or went offline meanwhile: any other opened for the repository will do.
    if ("refusal" in choice && w.target !== AUTO_DEVICE) {
      const other = await chooseRunMachine(ctx, userId, { ...ask, target: AUTO_DEVICE }, now);
      if (!("refusal" in other)) choice = other;
    }
    if (!("device" in choice)) {
      // The machines' numbers change every minute and the row is synced to every reader, so only a new reason is written.
      const why = "refusal" in choice ? choice.refusal : null;
      if (why && why !== w.why) await ctx.db.patch(run._id, { waiting_for_room: { ...w, why } });
      continue;
    }
    await ctx.db.patch(run._id, { waiting_for_room: undefined, runner_device: choice.device, project_path: choice.project_path, updated_at: now });
    if (run.primary_conversation_id) await ctx.db.patch(run.primary_conversation_id, { project_path: choice.project_path });
    await insertRunCommand(ctx, userId, run._id, { device: choice.device, slug: w.slug, now });
    started.push(String(run._id));
  }
  return started;
}
