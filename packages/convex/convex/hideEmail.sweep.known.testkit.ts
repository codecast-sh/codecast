// The answers and stored values that still give a hidden address to someone else, found by
// hideEmail.sweep.test.ts. Nothing is left: the label code moved onto the helper. An entry that is added again
// fails the sweep's own test below it. A testkit (two dots), so the Convex bundler does not deploy it.
export const KNOWN_LEAKS: string[] = [];

/** The stored values that still hold it, by table and path (`*` for a position in a list). Label code writes these
 *  today, and the next change moves it onto the helper. */
export const KNOWN_STORED: string[] = [
  "pending_messages.content",
  "plans.entries.*.author",
  "project_updates.author",
  "task_comments.author",
];
