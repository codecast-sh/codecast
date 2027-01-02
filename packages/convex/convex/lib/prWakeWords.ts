// What only the "everything" choice hears (pull_requests.shepherd_wakes): the
// words of bots, an approval with no text, and an edited comment or review. Each
// is a noise reason (lib/prWakePrompt), so it never starts a run on its own more
// than the session's hourly limit allows (lib/prWakePlan). The people who need a
// role to wake it still need one here; the session's own words never wake it, and
// codecast's own App bot is what the session's words look like when they come back
// through codecast.

import { internal } from "../_generated/api";
import type { WakeRow } from "./shepherdRows";
import type { Doc, Id } from "../_generated/dataModel";
import { wakeShepherd } from "../prShepherd";
import { appBotLogin } from "./prPageComments";
import { mayWakeShepherd, type WakeAuthor } from "./prWakeAuthor";
import { DIRECT_DELIVERY_GRACE_MS } from "./prWakeRetry";

export const isBotAuthor = (author: WakeAuthor): boolean =>
  !!author?.login && (author.type === "Bot" || author.login.toLowerCase().endsWith("[bot]"));

export type Words = {
  author: WakeAuthor;
  association?: string | null;
  detail: string;
  edited?: boolean;
  /** An approval with no text. */
  approval?: boolean;
  /** The GitHub id of the review these words are, so a review codecast handed to the session itself is not heard twice. */
  review?: number;
};

export async function wakeForNoise(ctx: any, pr: WakeRow, words: Words): Promise<void> {
  if (pr.shepherd_wakes !== "everything" || !pr.shepherd_enabled) return;
  let reason: string | undefined;
  if (isBotAuthor(words.author)) {
    if (words.author!.login!.toLowerCase() !== appBotLogin()) reason = "bot_activity";
  } else if ((words.edited || words.approval) && await mayWakeShepherd(ctx, pr, words.author, words.association)) {
    reason = words.edited ? "words_edited" : "approved";
  }
  if (!reason) return;
  if (words.review != null && ctx.scheduler && words.author?.login) {
    const viaCodecast = await ctx.db.query("users").withIndex("by_github_username", (q: any) => q.eq("github_username", words.author!.login)).first();
    if (viaCodecast) {
      await ctx.scheduler.runAfter(DIRECT_DELIVERY_GRACE_MS, internal.prShepherd.wake, { pr_id: pr._id, reason, detail: words.detail, unless_delivered_review: words.review });
      return;
    }
  }
  await wakeShepherd(ctx, pr._id, reason, words.detail);
}

/** An edited comment is news only to a shepherd that hears everything. */
export async function wakeForEdit(ctx: any, prId: Id<"pull_requests">, comment: any): Promise<void> {
  const pr = await ctx.db.get(prId);
  if (pr?.shepherd_wakes === "everything") {
    await wakeForNoise(ctx, pr, { author: comment.user, association: comment.author_association, detail: `${comment.user?.login ?? "someone"} edited a comment`, edited: true });
  }
}
