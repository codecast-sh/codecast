// Whether codecast itself may merge a change's pull request on GitHub (docs/architecture/changes.md CH10, rules 8 and 9):
// for a person or an agent (`cast pr merge`, the Merge button), and as its app (changeApprovals.mergeAsApp). Both ask
// through lib/mergeAsked.ts.
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { barredFrom } from "./changeApprovals";
import { internalMutation, internalQuery } from "./functions";
import { awaitedAnswer, runBehindPull } from "./lib/changeGate";
import type { MergeAsk } from "./lib/mergeAsked";
import { runLive } from "./lib/runLive";
import { shipAsked } from "./orgLineMerge";

/**
 * Why a pull request may not merge now, or null, and the run it answers for. Its change is held to what people answered on
 * its card, as Land is (rule 12). `pressed`: a person signed in to the app pressed Merge on this head, which is their own
 * and newest word on it; a token is as often an agent's.
 */
async function mergeQuestion(ctx: any, args: { repository: string; pr_number: number; head_sha?: string; pressed?: boolean }): Promise<{ run: Doc<"workflow_runs"> | null; refused: string | null }> {
  const pull = { repository: args.repository, number: args.pr_number };
  const run = await runBehindPull(ctx, pull);
  return { run, refused: (await barredFrom(ctx, run, { head_sha: args.head_sha, pull })) ?? (await awaitedAnswer(ctx, run)) ?? (run && !args.pressed ? (await shipAsked(ctx, run, args.head_sha)).refused : null) };
}

/** The question alone, for a merge GitHub is to make later (auto-merge). */
export const mayMerge = internalQuery({
  args: { repository: v.string(), pr_number: v.number(), head_sha: v.optional(v.string()), pressed: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<string | null> => (await mergeQuestion(ctx, args)).refused,
});

/** The last question before a merge (lib/mergeAsked.ts): with no refusal, a live run is marked as landing, unless its own station marked it. */
export const askMerge = internalMutation({
  args: { repository: v.string(), pr_number: v.number(), head_sha: v.string(), pressed: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<MergeAsk> => {
    const { run, refused } = await mergeQuestion(ctx, args);
    if (refused || !run?.change_id || !runLive(run) || run.landing_asked_at) return { refused, mark: null };
    const at = Date.now();
    await ctx.db.patch(run._id, { landing_asked_at: at });
    return { refused, mark: { run_id: run._id, at } };
  },
});

/** The merge did not go through: its own mark goes, and nobody else's. */
export const takeMergeBack = internalMutation({
  args: { run_id: v.id("workflow_runs"), at: v.number() },
  handler: async (ctx, args) => { if ((await ctx.db.get(args.run_id))?.landing_asked_at === args.at) await ctx.db.patch(args.run_id, { landing_asked_at: undefined }); },
});
