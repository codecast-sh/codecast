// Which GitHub App deliveries are stored. A leaf: http.ts loads it on every request.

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
