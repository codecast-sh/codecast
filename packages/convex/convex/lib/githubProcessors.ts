// Which processor works off a stored GitHub delivery: the job storing it schedules (githubWebhooks.storeWebhookEvent),
// and what lateWebhooks.sweep runs itself when that job has not started. Null = none of its own (a CI delivery is its
// repository's drain's, an issue is issue sync's).
import { internal } from "../_generated/api";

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
