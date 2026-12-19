// Dispatch actions by what their server write does, shared by the server's
// dispatch (convex/dispatch.ts) and the web store's engine config, so the two
// cannot disagree.

/** Actions the server applies through their row patches alone: no side effect runs from the call. */
export const PATCH_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  "answerDecision", "applyWorkbench", "clearCurrentConversation", "clearSelection",
  "clearSidePanelSession", "closeSidePanel", "closeTab", "deferSession", "dimSession",
  "initPagination", "injectSession", "markKilling", "navigateToSession", "openSidePanel", "openTab",
  "adoptSession", "patchConversation", "pinSession", "renameSession", "requestNavigate",
  "saveCurrentTabState", "selectPanelSession", "setActiveBucketFilter",
  "setActiveProjectFilter", "setCloudSessionMode", "setCloudSharedCheckout", "setConversationAgent",
  "setConversationAgentDefinition", "setConversationClaudeProfile", "setConversationCodexProfile", "setConversationOpencodeProfile", "setConversationModel", "setCurrentConversation", "setCurrentSession",
  "setIsolatedWorktreeMode", "setNavCollapsed", "setPagination", "setRecentProjects",
  "setSessionCharacter", "setSessionCharacters", "setSessionRest", "setViewingDismissedId",
  "snoozeSession", "stageCloseLeaf", "stageExpandLeaf", "stageFocusLeaf",
  "stageInsertLeaf", "stageMoveLeaf", "stageSetLeafPath", "stageSetLeafPinned", "stageSetSizes",
  "switchTab", "toggleBucketFilterTerm", "toggleCollapsedSection",
  "toggleFavorite", "toggleProjectFilterTerm", "toggleSidePanel", "touchMru",
  "updateClientDismissed", "updateSessionProject", "updateTab", "wakeSnoozedSession",
  "wsHide", "wsSetPresentation", "wsSetSize", "wsShow",
  "wsToggle",
]);

/**
 * Creates the server deduplicates: a re-sent one is answered with the row it
 * made (createTask by client_key in tasks.webCreate; createDoc, createPlan and
 * createProject by their command receipt, runReceiptBackedCreate; createBucket
 * through the receipt rail, RECEIPT_OWNS_SERVER_WRITE). The engine sends no
 * args-parity copy after a re-sent one (engine dedupedCreateActions).
 */
export const DEDUPED_CREATE_ACTIONS: ReadonlySet<string> = new Set(["createTask", "createDoc", "createPlan", "createProject", "createBucket"]);
