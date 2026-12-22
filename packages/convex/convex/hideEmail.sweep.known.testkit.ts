// The answers and stored values that still give a hidden address to someone else, found by
// hideEmail.sweep.test.ts. Nothing is left: the label code moved onto the helper. An entry that is added again
// fails the sweep's own test below it. A testkit (two dots), so the Convex bundler does not deploy it.
export const KNOWN_LEAKS: string[] = [];

/** The stored values that still hold it, by table and path (`*` for a position in a list). */
export const KNOWN_STORED: string[] = [];

/** The queries that return a person's raw display name, which sign-in fills with the address for some accounts. The
 *  helpers treat such a name as an address, but these return the field as it is. Found by running the sweep with the
 *  hider's name set to her address, and a test fails when one is added or one goes. */
export const KNOWN_NAME_LEAKS: string[] = [
  "anchors:getAnchorSpace",
  "anchors:listAnchors",
  "artifacts:appInfo",
  "artifacts:listForWeb",
  "collab:collabRequests",
  "comments:getComments",
  "comments:getCommentsV2",
  "comments:getConversationCommentSummary",
  "commentTwins:conversationComments",
  "conversations:debugConversationVisibility",
  "conversations:getConversationMeta",
  "conversations:listInboxSessions",
  "conversations:listPublicConversations",
  "conversations:listTeamInboxSessions",
  "devices:listAgentBoxes",
  "devices:ownerDeviceDisplay",
  "docs:mentionSearch",
  "docs:webList",
  "docs:webListPaginated",
  "mods:webList",
  "org:roles",
  "orgTemplateLearning:learning",
  "org:tree",
  "orgWhere:where",
  "pendingMessages:cliQueue",
  "pendingMessages:getConversationPendingMessage",
  "plans:webGet",
  "planTemplates:list",
  "repoSessions:getSessions",
  "sessionOwnership:listOwnerCandidates",
  "sessionOwnership:listOwners",
  "sessionOwnership:listOwnersFor",
  "tasks:context",
  "tasks:get",
  "teamActivity:getTeamActivityFeed",
  "teams:getTeamMembers",
  "users:getTeamMembers",
  "users:getUserByUsername",
];
