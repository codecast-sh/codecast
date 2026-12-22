// Which GitHub App deliveries are stored, for the webhook route (http.ts) and
// the batch intake (githubIntake.ts). A leaf: http.ts loads it on every request.

// Every kind a processor in githubWebhooks.ts consumes. The check events
// need the App's "checks" permission; until it is granted GitHub simply
// never sends them, and nothing here changes.
const STORED_APP_EVENTS = new Set([
  "pull_request",
  "push",
  "issues",
  "issue_comment",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_review_thread",
  "check_run",
  "check_suite",
  "status",
  "workflow_run",
]);

export const isStoredAppEvent = (eventType: string) => STORED_APP_EVENTS.has(eventType);

/** Installation events change who the App serves; only the route handles them, one at a time. */
export const isInstallationEvent = (eventType: string) => eventType.startsWith("installation");
