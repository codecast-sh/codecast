// Every method of SyncService, and how the multi-server router treats it. A new
// method has to be put in one of these lists before servers/methods.guard.test.ts
// passes, which is where someone decides what it names and where it goes.

/** The router answers these itself (the `member` switch in servers/routedSync.ts). */
export const SPECIAL = [
  "createConversation", "getImageUrl", "getClient", "getSubscriptionClient", "setDeliveryEchoes", "setTokenRejectionHooks",
  "reportMachineResources", "heartbeatManagedSessionsBatch", "reportBrowserTabs", "recordTreeSnapshots", "localMirrorActivity",
  "getMessageCountsForReconciliation", "listManagedSessions", "liveSessionsOnThisDevice", "getDueTasks",
] as const;

/** Name a session, conversation, message, command, permission, transcript or folder: the call goes where what it names is pinned. */
export const KEYED = [
  "requestFolderExport", "pushReplyStream", "reportFolderDrift", "noteFolderDrift", "reportPeerTransfer", "folderExportOutcomes",
  "discardFolderBundle", "requestSessionExport", "sessionExportOutcomes", "discardSessionBundle", "ingestLocalRepo", "updateGitState",
  "recordGitActivity", "answerLocalRead", "executionControlMutation", "executionControlQuery", "subscribeExecutionControlQuery",
  "enqueueUserMessage", "transferLoop", "markInteractive", "recordOpencodeStoreProfile", "linkSessions", "killFinishedConversation", "linkSpawnedBy",
  "linkPlanHandoff", "syncPlanFromPlanMode", "syncTaskFromPlanMode", "updateTaskStatus", "getPlanSnippet", "addMessage", "addMessages",
  "deleteMessagesByUuid", "updateSyncCursor", "getSyncCursor", "updateTitle", "updateAgentTitle", "setCloudAgentArchived",
  "setAvailableSkills", "updateProjectPath", "updateSessionId", "getInjectFrame", "getSessionFiling", "getConversationOwner",
  "isWorktreeShared", "getConversationOwnerInfo", "getConversationLifecycle", "registerManagedSession", "unregisterManagedSession",
  "heartbeatManagedSession", "reportSessionMetrics", "getProjectInfo", "resetInjectedMessages", "updateMessageStatus", "releaseQueued",
  "cancelPendingMessage", "reportPaneRefused", "retryMessage", "getPendingMessageStatus", "claimPendingMessageForDelivery",
  "sendMessageToSession", "reportMergeBack", "reportCommandRun", "setSessionError", "reportLocalMirror", "reportCloudPlacementFailure",
  "claimSession", "recordCodexAccount", "pinForResume", "claimConversationForStart", "reportStartBase", "markSessionCompleted", "handBackMove", "markSessionActive",
  "updateSessionAgentStatus", "checkManagedSession", "createPermissionRequest", "checkPermission", "cancelPermissionRequest",
  "cancelPendingPermissions", "getPermissionDecision", "createSessionNotification", "completeTaskRun", "failTaskRun", "linkRunConversation",
  "offloadFiles", "offloadImages", "rescueLocalImageLinks", "existingMessageUuids", "withConversationLock",
] as const;

/** Name nothing a server owns: the machine's own sign-in, version, login flows, uploads, task claims and logs. They reach the default. */
export const MACHINE = [
  "setUserId", "setApiToken", "reviveRemoteAuthBlocked", "completeLoginFlow", "reportMcpLoginUrl", "reportMcpLoginNotice",
  "completeMcpLogin", "reportLoginFlowUrl", "reportMintFlow", "uploadImage", "uploadBytes", "claimDeviceAccount", "findLocalCheckouts",
  "getSyncSettings", "getMinCliVersion", "getMinDesktopVersion", "claimTask", "resolveAgentDefinition",
  "renewTaskLease", "handBackFirings", "skipTaskRun", "passTaskPrecheck", "reportCloudHost", "reportRepoIcon", "recordPeerLink",
] as const;

/** Helpers of the class itself that nothing outside calls. */
export const INTERNAL = ["mutate", "throttle", "executionApiToken", "guarded", "localFileIo", "resolveLocalImageUrl", "putBytes"] as const;
