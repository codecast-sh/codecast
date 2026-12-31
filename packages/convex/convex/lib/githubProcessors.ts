// Which processor works off a stored GitHub delivery: the job storing it schedules (githubWebhooks.storeWebhookEvent),
// and what lateWebhooks.sweep runs itself when that job has not started. Null = none of its own (a CI delivery is its
// repository's drain's, an issue is issue sync's).
import { internal } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";

export type GithubProcessor = { run: "action" | "mutation"; fn: any };

export function githubProcessorOf(eventType: string, action: string | undefined): GithubProcessor | null {
  const w = internal.githubWebhooks as any;
  switch (eventType) {
    case "pull_request":
      if (action === "opened") return { run: "action", fn: w.processPROpenedEvent };
      if (action === "synchronize") return { run: "action", fn: w.processPRSynchronizeEvent };
      return { run: "mutation", fn: action === "closed" ? w.processPRClosedEvent : w.processPRMetaEvent };
    case "push": return { run: "mutation", fn: w.processPushEvent };
    case "pull_request_review": return { run: "mutation", fn: w.processReviewEvent };
    case "pull_request_review_comment": return { run: "mutation", fn: w.processReviewCommentEvent };
    case "status": return { run: "mutation", fn: w.processStatusEvent };
    case "deployment_status": return { run: "mutation", fn: w.processDeploymentStatusEvent };
    case "pull_request_review_thread": return { run: "mutation", fn: w.processReviewThreadEvent };
    default: return null;
  }
}

/** How much of the queue of stored deliveries one look reads before the next goes on from there. */
export const READ_ROWS = 500;
export const READ_CHARS = 4_000_000;

/** Tries before a delivery that cannot be worked off is marked processed and logged. */
export const LATE_TRIES_MAX = 3;

/** Working off a delivery threw: count it, and take the delivery out of its queue after the last try. */
export async function countFailedTry(ctx: Pick<MutationCtx, "db">, event: Doc<"github_webhook_events">, error: unknown): Promise<void> {
  const late_tries = (event.late_tries ?? 0) + 1;
  const over = late_tries >= LATE_TRIES_MAX;
  if (over) {
    console.error(`GitHub delivery ${event.event_type} ${event.delivery_id} given up after ${late_tries} tries:`, error);
    const partly = await ctx.db.query("github_push_progress").withIndex("by_event", (q) => q.eq("event_id", event._id)).first();
    if (partly) await ctx.db.delete(partly._id);
  }
  await ctx.db.patch(event._id, { late_tries, ...(over ? { processed: true } : {}) });
}
