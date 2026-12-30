// Why a run its asking machine cannot run did not start (workflow_runs.createFromCli): what keeps it off the line's
// machines comes first, since that is what someone has to change, then why it needed one of them. On Dec 21 every such
// refusal opened with the asking Mac's missing sign-in, and full machines, a problem in no project and a lead whose
// repository nothing named were all read as that one fault (ct-116369).
import { agentDisplayName } from "@codecast/shared/contracts";
import { poolCap, type LinePool, type MachineOut, type PoolGap } from "./lib/linePlacement";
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
  return `no line machine can run ${flow} now: ${pool.out.map(outWords).join(", ")}`;
}

// A held machine is named as held too: signing in there, or bringing it back, does not make it take runs.
const outWords = ({ device, missing }: MachineOut) => `${placeName(device)} ${device.line_hold ? "is held by an operator and " : ""}${missing ? `has no ${agentDisplayName(missing.agent)} sign-in (\`${missing.login}\` there)` : "is offline"}`;

// A machine offering 0 runs is not what fills the line, whatever still works there. Its daemon does not say why it
// offers none (a full disk, a spent account, its own governor), so only an operator's hold is named. The machines that
// are signed out or offline are named too: bringing one back starts the run sooner than waiting for a slot.
function fullWords(pool: LinePool): string {
  const open = pool.slots.filter((s) => s.runs > 0);
  const held = pool.slots.filter((s) => s.held).length;
  const noRounds = pool.slots.filter((s) => s.no_rounds && !s.held).length;
  const none = pool.slots.length - open.length - held - noRounds;
  const idle = [...(held ? [`${held} held by an operator`] : []), ...(noRounds ? [`${noRounds} set to take no change runs`] : []), ...(none ? [`${none} offering no runs now`] : []), ...pool.out.map(outWords)].join(", ");
  if (!open.length) return `no line machine for ${pool.origin} takes runs now: ${idle}`;
  const working = open.reduce((n, s) => n + s.working, 0);
  return `every line machine taking runs is full: ${runs(working)} working on ${open.length} machine${open.length === 1 ? "" : "s"} with room for ${poolCap(pool)}${idle ? `; not taking runs: ${idle}` : ""}`;
}
