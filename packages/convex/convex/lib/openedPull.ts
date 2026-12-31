// The pull request an `opened` delivery is about, as it stands when the delivery is handled. Storing it
// (githubWebhooks processPROpenedEvent) and counting whom sending it again would reach (githubMissedDeliveries) both
// go by this, so the count judges what a resend will store.

import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import { mapPull, type MappedPull } from "../githubApi";
import { prMetadataFrom } from "../githubPrPayload";
import { installationTokenForNewPR } from "./prAppAccess";

/** An `opened` handled longer than this after GitHub sent it may describe a pull request that has moved on. */
const LATE_OPENED_MS = 60_000;

/**
 * An `opened` can arrive after the pull request was merged, closed or renamed: sent again by hand, or held back while
 * the backend was full. What followed it found no row to write to, so nothing here knows of it and GitHub is asked.
 * The delivery itself will do when it is on time, or the pull request is stored already, or the App cannot read it.
 * Throws when GitHub does not answer.
 */
export async function openedPullNow(ctx: Pick<ActionCtx, "runQuery" | "runMutation" | "runAction">, repository: string, pr: any): Promise<MappedPull> {
  const said: MappedPull = { ...mapPull(pr), ...prMetadataFrom(pr) };
  if (Date.now() - Date.parse(pr.updated_at) < LATE_OPENED_MS) return said;
  const teamId: Id<"teams"> | null = await ctx.runQuery(internal.githubWebhooks.teamForUnknownPR, { repository, github_pr_id: pr.id });
  const token = teamId ? await installationTokenForNewPR(ctx, repository, teamId) : null;
  if (!token) return said;
  const now: MappedPull | null = await ctx.runAction(internal.githubApi.getPull, { repository, number: pr.number, github_access_token: token });
  return now ?? said;
}
