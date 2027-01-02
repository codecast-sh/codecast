// What an automatic deploy's failure tells the person it ran as comes next, in the words of its notice (deploys.ts).
import type { Doc } from "./_generated/dataModel";
import { deployRan, sentOnceMoreAt } from "./deploySendHold";
import { ciOf } from "./deployTargetsCi";
import { targetRows } from "./deployTargetsState";

/** Whether CI failed or broke on the deploy's commit, as its target's deciding CI says: a target that starts at merge is sent while CI still runs. */
async function ciStopsIt(ctx: any, d: Doc<"deploys">): Promise<boolean> {
  if (!d.repository || !d.sha) return false;
  const t = (await targetRows(ctx, d.workspace, d.repository)).find((r) => r.name === d.target);
  const { state, runs } = await ciOf(ctx, d.workspace, d.repository, d.sha, t?.ci_workflow);
  return state === "failed" || (state === "none" && runs.length > 0); // Runs and no verdict: CI broke on it.
}

export async function afterFailedDeploy(ctx: any, d: Doc<"deploys">): Promise<string> {
  if (!(await deployRan(ctx, d))) return `${d.no_runner ? "Nothing ran" : "It sent nothing"}, so an automatic pass sends it again within the hour`;
  if ((await sentOnceMoreAt(ctx, d)) && !(await ciStopsIt(ctx, d))) return "Its machine may be at fault, so an automatic pass sends it once more within the hour, unless CI fails its commit first";
  return `${d.target} gets nothing new until a newer commit passes CI or someone deploys it`;
}
