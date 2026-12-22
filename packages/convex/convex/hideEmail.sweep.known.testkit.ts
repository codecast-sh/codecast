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

/** The stored values that still hold it, by table and path (`*` for a position in a list). */
export const KNOWN_STORED: string[] = [];

/** The queries that return a person's raw display name, which sign-in fills with the address for some accounts. Every
 *  one now projects the column through `nameColumn`, so none is left. Found by running the sweep with the hider's name
 *  set to her address, and a test fails when one is added. */
export const KNOWN_NAME_LEAKS: string[] = [];
