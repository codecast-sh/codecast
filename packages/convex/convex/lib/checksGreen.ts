// Every check of a pull request's head has passed: the event, the trigger and the wake of the session that shepherds it.
import type { Doc } from "../_generated/dataModel";
import { recordExternalEvent } from "../externalEvents";
import { firePrTrigger, wakeShepherd } from "../prShepherd";
import { prUrl } from "./gitRefs";

const greenKey = (pr: Doc<"pull_requests">) => `pr_checks_green:${pr._id}:${pr.head_sha ?? ""}`;

export async function greenWasTold(ctx: any, pr: Doc<"pull_requests">): Promise<boolean> {
  return !!(await ctx.db.query("external_events").withIndex("by_dedupe_key", (q: any) => q.eq("dedupe_key", greenKey(pr))).first());
}

export async function tellGreen(ctx: any, pr: Doc<"pull_requests">, actor: { actor_login?: string; actor_avatar_url?: string } = {}): Promise<void> {
  await recordExternalEvent(ctx, {
    source: "github",
    team_id: pr.team_id,
    repository: pr.repository,
    kind: "pr_check",
    ...actor,
    title: `CI passed on PR #${pr.number}`,
    url: prUrl(pr.repository, pr.number),
    sha: pr.head_sha,
    branch: pr.head_ref,
    pr_id: pr._id,
    pr_number: pr.number,
    conversation_id: pr.shepherd_conversation_id,
    task_ids: pr.task_ids,
    meta: { status: "completed", conclusion: "success" },
    dedupe_key: greenKey(pr),
  });
  await firePrTrigger(ctx, "pr_checks_green", pr);
  await wakeShepherd(ctx, pr._id, "checks_green");
}
