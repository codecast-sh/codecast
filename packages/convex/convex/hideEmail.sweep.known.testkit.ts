// The public queries that still give a hidden address to someone else, found by hideEmail.sweep.test.ts. Each is
// a name that builds from the address, or the part before the @ (label code the next change moves onto the helper), so the list only
// shrinks: an entry that stops leaking fails the sweep until it is removed. A testkit (two dots), so the Convex
// bundler does not deploy it.
export const KNOWN_LEAKS: string[] = [
  "agentTasks:listRevisions",
  "agentTasks:webListForConversation",
  "agentTasks:webListForConversations",
  "agentTasks:webListRevisions",
  "appConnections:listConnections",
  "expectations:forProject",
  "initiatives:list",
  "mcpServers:listTools",
  "mcpServers:tools",
  "org:health",
  "orgChanges:list",
  "orgHealth:health",
  "orgHealth:healthCorePart",
  "orgPeople:person",
  "orgWhere:where",
  "savedViews:webList",
  "vaultAccess:listGroups",
];

/** Public queries that leak the same way and that the sweep's generic fill cannot reach (they need a server's name, and an
 *  admin who reads its log). hideEmail.sweep.test.ts proves each one by hand, so one that stops leaking fails there until
 *  it is removed. */
export const KNOWN_LEAKS_BY_HAND: string[] = ["mcpGateway:calls"];

/** The stored values that still hold it, by table and path (`*` for a position in a list). Label code writes these
 *  today, and the next change moves it onto the helper. */
export const KNOWN_STORED: string[] = [
  "pending_messages.content",
  "plans.entries.*.author",
  "project_updates.author",
  "task_comments.author",
];
