// Why a run its asking machine cannot run did not start (workflow_runs.createFromCli): what keeps it off the line's
// machines comes first, since that is what someone has to change, then why it needed one of them. On Dec 21 every such
// refusal opened with the asking Mac's missing sign-in, and full machines, a problem in no project and a lead whose
// repository nothing named were all read as that one fault (ct-116369).
import { agentDisplayName } from "@codecast/shared/contracts";
import { poolCap, type LinePool, type PoolGap } from "./lib/linePlacement";
import { placeName } from "./lib/runDevicePlace";
import { rolePool } from "./orgLine";

const runs = (n: number) => `${n} run${n === 1 ? "" : "s"}`;

export async function notStarted(ctx: { db: any }, o: { what: string; task: any; lead: any; needs: readonly string[]; flow: string; unfit: string; now: number }): Promise<string> {
  return `${o.what} did not start: ${await offLine(ctx, o)}. It needs a line machine because ${o.unfit}.`;
}

async function offLine(ctx: { db: any }, o: { task: any; lead: any; needs: readonly string[]; flow: string; now: number }): Promise<string> {
  const { task, lead } = o;
  if (!task) return "it is for no task, and only a task's run is offered to the line's machines";
  const project = task.project_id ? await ctx.db.get(task.project_id) : null;
  if (!project) return `${task.short_id} is in no project, and only a project's lead has line machines to offer (file it under one: \`cast task update ${task.short_id} --project <project>\`)`;
  if (!lead) return `no role leads its project, ${project.title}, and only a project's lead has line machines to offer (name a lead on the project's page)`;
  const pool = await rolePool(ctx, lead, o.now, o.needs);
  return "gap" in pool ? gapWords(pool, lead, project, o.flow) : fullWords(pool);
}

function gapWords(pool: PoolGap, lead: any, project: any, flow: string): string {
  const whose = `its project, ${project.title}, has no line machines`;
  if (pool.gap === "no_repository") return `${whose}: nothing says which repository @${lead.handle}, its lead, works in${pool.folder ? ` (no machine or session names one for ${pool.folder})` : ""}`;
  if (pool.gap === "no_machines") return `${whose}: no machine offers ${pool.origin} for line runs`;
  const out = pool.out.map(({ device, missing }) => `${placeName(device)} ${missing ? `has no ${agentDisplayName(missing.agent)} sign-in (\`${missing.login}\` there)` : "is offline"}`);
  return `no line machine can run ${flow} now: ${out.join(", ")}`;
}

// A held machine, or one out of disk, takes no runs: what still works there is not what fills the line.
function fullWords(pool: LinePool): string {
  const open = pool.slots.filter((s) => s.runs > 0);
  const closed = pool.slots.length - open.length;
  if (!open.length) return `${closed === 1 ? "the only line machine" : `each of the ${closed} line machines`} for ${pool.origin} is held or out of disk, so it takes no runs now`;
  const working = open.reduce((n, s) => n + s.working, 0);
  return `every line machine is full: ${runs(working)} working on ${open.length} machine${open.length === 1 ? "" : "s"} with room for ${poolCap(pool)}${closed ? `, and ${closed} more held or out of disk` : ""}`;
}
