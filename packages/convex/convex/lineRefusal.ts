// Why a run its asking machine cannot run did not start (workflow_runs.createFromCli): what keeps it off the line's
// machines comes first, since that is what someone has to change, then why it needed one of them. On Dec 21 every such
// refusal opened with the asking Mac's missing sign-in, and full machines, a problem in no project and a lead whose
// repository nothing named were all read as that one fault (ct-116369).
import { agentDisplayName, deviceDisplayName, normalizeGitOrigin } from "@codecast/shared/contracts";
import type { Id } from "./_generated/dataModel";
import { recordedRepoForFolder } from "./lib/checkoutRepository";
import { checkoutOriginOf, missingAgentOn, poolCap, type LinePool, type PoolGap } from "./lib/linePlacement";
import { outWords, poolGapWords } from "./lib/poolGap";
import { rolePool } from "./lib/lineLoad";

const runs = (n: number) => `${n} run${n === 1 ? "" : "s"}`;

/** The repository of the folder a run was asked for from: what its machine reports, else what the person's sessions
 *  there recorded, since a machine reports only checkouts with live sessions. */
export async function askedCheckout(ctx: { db: any }, device: any, userId: Id<"users">, folder: string | undefined): Promise<string | null> {
  return checkoutOriginOf(device, folder) ?? normalizeGitOrigin((await recordedRepoForFolder(ctx, userId, folder ?? null))?.git_remote_url ?? "");
}

/** Why a machine is no place for a run it was asked for on, or null when it can take it. `checkout`: the repository the
 *  run would work in there; one other than the flow's own is no place for it. */
export function unfitWords(device: any, o: { flow: string; needs: readonly string[]; lineRun: boolean; repository?: string; checkout: string | null; now: number }): string | null {
  const missing = missingAgentOn(device, o.needs, o.now);
  if (missing) return `${deviceDisplayName(device)} has no ${agentDisplayName(missing.agent)} sign-in, which ${o.flow} needs (\`${missing.login}\` there)`;
  if (o.lineRun && device.line_hold) return `${deviceDisplayName(device)} is held from line runs (${device.line_hold.why ?? "an operator's hold"})`;
  if (o.repository && o.checkout && o.checkout !== o.repository) return `${o.flow} runs in ${o.repository}, and it was asked for from a checkout of ${o.checkout}`;
  return null;
}

export async function notStarted(ctx: { db: any }, o: { what: string; task: any; lead: any; needs: readonly string[]; flow: string; repository?: string; unfit: string; now: number }): Promise<string> {
  return `${o.what} did not start: ${await offLine(ctx, o)}. It needs a line machine because ${o.unfit}.`;
}

async function offLine(ctx: { db: any }, o: { task: any; lead: any; needs: readonly string[]; flow: string; repository?: string; now: number }): Promise<string> {
  const { task, lead } = o;
  if (!task) return "it is for no task, and only a task's run is offered to the line's machines";
  const project = task.project_id ? await ctx.db.get(task.project_id) : null;
  if (!project) return `${task.short_id} is in no project, and only a project's lead has line machines to offer (file it under one: \`cast task update ${task.short_id} --project <project>\`)`;
  if (!lead) return `no role leads its project, ${project.title}, and only a project's lead has line machines to offer (name a lead on the project's page)`;
  const pool = await rolePool(ctx, lead, o.now, { needs: o.needs, repository: o.repository });
  return "gap" in pool ? gapWords(pool, lead, project, o.flow, o.repository) : fullWords(pool);
}

function gapWords(pool: PoolGap, lead: any, project: any, flow: string, repository?: string): string {
  const whose = `its project, ${project.title}, has no line machines`;
  if (pool.gap === "no_repository") return `${whose}: nothing says which repository @${lead.handle}, its lead, works in${pool.folder ? ` (no machine or session names one for ${pool.folder})` : ""}`;
  // A flow that names its repository asks for that one's machines, whatever the project's lead has.
  if (pool.gap === "no_machines") return repository ? `${flow} runs in ${repository}, and ${poolGapWords(pool, flow)}` : `${whose}: ${poolGapWords(pool, flow)}`;
  return poolGapWords(pool, flow);
}

// A machine offering 0 runs is not what fills the line, whatever still works there. Its daemon does not say why it
// offers none (a full disk, a spent account, its own governor), so only an operator's hold is named. The machines that
// are signed out or offline are named too: bringing one back starts the run sooner than waiting for a slot.
function fullWords(pool: LinePool): string {
  const open = pool.slots.filter((s) => s.runs > 0);
  const held = pool.slots.filter((s) => s.held).length;
  const none = pool.slots.length - open.length - held;
  const idle = [...(held ? [`${held} held by an operator`] : []), ...(none ? [`${none} offering no runs now`] : []), ...pool.out.map(outWords)].join(", ");
  if (!open.length) return `no line machine for ${pool.origin} takes runs now: ${idle}`;
  const working = open.reduce((n, s) => n + s.working, 0);
  return `every line machine taking runs is full: ${runs(working)} working on ${open.length} machine${open.length === 1 ? "" : "s"} with room for ${poolCap(pool)}${idle ? `; not taking runs: ${idle}` : ""}`;
}
