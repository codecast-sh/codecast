// Every merge codecast itself makes on GitHub, a person's or its app's, asks first whether the change may land
// (docs/architecture/changes.md CH10, rules 8 and 9). A leaf that runs in actions.
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";

/** What the last question answered: why it may not merge, or the mark it set on the run behind it, which holds off a Drop. */
export type MergeAsk = { refused: string | null; mark: { run_id: Id<"workflow_runs">; at: number } | null };

/** Merges once the question is answered with no refusal, and takes the mark back when the merge does not go through. */
export async function mergeAsked(ctx: any, at: { repository: string; pr_number: number; head_sha: string; pressed?: boolean }, merge: () => Promise<any>): Promise<any> {
  const { refused, mark }: MergeAsk = await ctx.runMutation(internal.changeMerges.askMerge, at);
  if (refused) return { merged: false, error: `not merged: ${refused}` };
  const takeBack = async () => { if (mark) await ctx.runMutation(internal.changeMerges.takeMergeBack, mark); };
  let result: any;
  try {
    result = await merge();
  } catch (error) {
    await takeBack();
    throw error;
  }
  if (!result.merged) await takeBack();
  return result;
}
