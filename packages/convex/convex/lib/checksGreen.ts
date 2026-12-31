// What the checks of a pull request's head say out loud: the event, the trigger and the wake of the session that shepherds
// it, for a check that failed and for all of them having passed.
import type { Doc } from "../_generated/dataModel";
import { checkLabel } from "@codecast/shared/contracts";
import { recordExternalEvent } from "../externalEvents";
import { firePrTrigger, wakeShepherd } from "../prShepherd";
import { type CheckEntry, PASSING_CONCLUSIONS, prUrl } from "./gitRefs";

export type Actor = { actor_login?: string; actor_avatar_url?: string };

/** GitHub gives every finished check a conclusion; one that is not passing stands in the way. */
export const isFailingCheck = (entry: { status: string; conclusion?: string }): boolean =>
  entry.status === "completed" && !!entry.conclusion && !PASSING_CONCLUSIONS.has(entry.conclusion);

const failureKey = (pr: Doc<"pull_requests">, entry: CheckEntry) =>
  `pr_check:${pr._id}:${entry.external_id ?? entry.name}:${pr.head_sha ?? ""}:${entry.conclusion}`;
const greenKey = (pr: Doc<"pull_requests">) => `pr_checks_green:${pr._id}:${pr.head_sha ?? ""}`;

const wasTold = async (ctx: any, key: string): Promise<boolean> =>
  !!(await ctx.db.query("external_events").withIndex("by_dedupe_key", (q: any) => q.eq("dedupe_key", key)).first());

/** `pr`: the pull request with this check of its head on it. */
export async function tellFailure(ctx: any, pr: Doc<"pull_requests">, entry: CheckEntry, actor: Actor = {}): Promise<void> {
  await recordExternalEvent(ctx, {
    source: "github",
    team_id: pr.team_id,
    repository: pr.repository,
    kind: "pr_check",
    ...actor,
    title: `CI failed: ${checkLabel(entry)}`,
    url: entry.url,
    sha: pr.head_sha,
    branch: pr.head_ref,
    pr_id: pr._id,
    pr_number: pr.number,
    conversation_id: pr.shepherd_conversation_id,
    task_ids: pr.task_ids,
    meta: { check_name: checkLabel(entry), status: entry.status, conclusion: entry.conclusion },
    dedupe_key: failureKey(pr, entry),
  });
  await firePrTrigger(ctx, "pr_check_failed", pr);
  await wakeShepherd(ctx, pr._id, "check_failed", `${checkLabel(entry)} ${entry.conclusion}`);
}

/** Tell what the head's checks said before its push was worked off, as far as no one was told. */
export async function tellHeardBefore(ctx: any, pr: Doc<"pull_requests">): Promise<void> {
  if (pr.state !== "open") return;
  for (const entry of (pr.checks ?? []).filter(isFailingCheck)) {
    if (!(await wasTold(ctx, failureKey(pr, entry)))) await tellFailure(ctx, pr, entry);
  }
  if (pr.checks_state === "success" && !(await wasTold(ctx, greenKey(pr)))) await tellGreen(ctx, pr);
}

export async function tellGreen(ctx: any, pr: Doc<"pull_requests">, actor: Actor = {}): Promise<void> {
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
