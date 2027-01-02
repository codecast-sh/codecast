import { HandoffLinkChip, HandoffSessionLink, SessionHandoffCard, SessionHandoffNotice } from "./conversation/SessionHandoff";
import { ChangesProvider } from "./changes/ChangesContext";
import { WebBranchFeed } from "./changes/WebBranchFeed";
import { RunThroughFlow } from "./line/widgets/RunThroughFlow";
import { ShipApprovalPrompt } from "./line/widgets/ShipApprovalPrompt";
import { RunLogEndedBar, isEndedRunLog } from "./conversation/RunLogEndedBar";
import { SessionFlowContext } from "./FlowContext";
import { CloudAgentLink, CloudAgentMenuItems } from "./cloudAgents";
import { useCloudAgentActions } from "./cloudAgents/sessionAgent";
import { firstUserPromptOf, forkFamilyOf } from "../hooks/useForkTree";
import { conversationTitle, hostedTitle } from "../lib/conversationTitle";
import { sessionRepository } from "../lib/repoNavigation";
import { repoTreeHref, repoCommitsHref } from "../lib/repoView";
import { madeInTranscript, transcriptGitOutcomes } from "../lib/gitToolOutcome";
import { useKnownPullRequestIds } from "../hooks/useKnownPullRequestIds";
import { useConversationCommits, useConversationPullRequests, useSyncConversationCommits, useSyncConversationPullRequestLinks, useSyncConversationPullRequests } from "../hooks/useSyncTimeline";
import { BranchCodeLink } from "./repo/RepositoryLinks";
import { captureException } from "@sentry/react";
import { RefreshCw as PaletteRestart, OctagonX as PaletteStop, Copy as PaletteCopy, Search as PaletteSearch, MessageCircleQuestion as PaletteAsk, Eye as PaletteEye, Pin as PalettePin, PinOff, GitBranch as PaletteBranch, Rows3 as PaletteRows, MessageCircle, MessageCircle as PaletteChat } from "lucide-react";
import { usePaletteSessionCommands } from "../lib/paletteSessionCommands";
import Link from "next/link";
import { dragCarriesPane } from "../lib/stage";
import { useRouter } from "next/navigation";
import { useLayoutEffect, useRef, useState, useMemo, useReducer, useImperativeHandle, forwardRef, useCallback, memo, useContext, Fragment, Suspense, type ForwardedRef } from "react";
import { useTranscriptRowHolds } from "../hooks/useTranscriptRowHolds";
import { useTapMessageActions } from "../hooks/useTapMessageActions";
import { useMountEffect } from "../hooks/useMountEffect";
import { useEventListener } from "../hooks/useEventListener";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { useDeferUntilSettled } from "../hooks/useDeferUntilSettled";
import { msUntilInputQuiet, TYPING_QUIET_MS } from "../lib/inputQuiet";
import { useShortcutContext, usePaneShortcutAction, isMac, hasOpenModal, withShortcut } from "../shortcuts";
import { useStoredQuery } from "../hooks/useStoredQuery";
import { composerAgentStatus, useManagedSessionFields, useSessionEscape } from "../hooks/useSessionComposerControls";
import { useSessionStopControls } from "../hooks/useSessionStopControls";
import { StopMenuItems } from "./conversation/StopMenuItems";
import { useStorageImageUrls } from "../hooks/useStorageImageUrl";
import { extractSessionImages, mergeSessionImages, type SessionImageEntry } from "../lib/sessionImages";
import { isRemoteImageSrc } from "../lib/trustedImageOrigins";
import { getShareTokenScope, shareTokenArg } from "../lib/shareTokenScope";
import { ReferenceScopeContext } from "../lib/entityDisplay";
import { DecisionHomeSessionContext } from "../lib/decisionHomeSession";
import { useRecordConversationOpen } from "../lib/accessLogOpen";
import { useTemporaryComposerWords } from "../hooks/useTemporarySessions";
import { SessionTitlePills } from "./temporary/SessionTitlePills";
import { agentMustStop } from "./temporary/temporaryRules";
import { SessionCanvasToggle } from "./conversation/SessionCanvasToggle";
import { BrowserSessionContext } from "../hooks/useBrowserTabActions";
import { useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { isCommandMessage, cleanContent, cleanTitle, extractFilePaths, isHiddenSystemNotice, isContextOnlyUserMessage, initialSubagentPromptId } from "../lib/conversationProcessor";
import { ApprovalAnswerLine, HostedNotice, MailConnectChip, RoutineOfferChip, hostedNoticeKind, offersMailConnect, routineOffer } from "./conversation/HostedNotice";
import { sessionRoomKey, agentSupportsFork, agentForksFromAnyMessage, isHostedAgentType, isModelSwitchStdout, isForkSeedClientId, isMidWorkReviveNotice, isMoveInterruptNotice } from "@codecast/shared/contracts";
import { hostedApprovalAnswer, hostedApprovalState, hostedAsks, type HostedApprovalState } from "../lib/hostedApproval";
import { GROUP_WINDOW_MS } from "@codecast/shared/chat";
import { useNowWhen } from "../hooks/useCoarseNow";
import { isAskTool } from "@codecast/shared/render";
import { resolveSessionSkills } from "../lib/sessionSkills";
import { GOAL_COMMAND } from "../lib/builtinCommands";
import { latestUsageOf } from "../lib/messageReducer";
import { UsageDisplay } from "./UsageDisplay";
import { StableContextCards } from "./StableContextCards";
import { ErrorBoundary } from "./ErrorBoundary";
import { cssZoomOf } from "../lib/cssZoom";
import { RevealAncestryCtx, RevealInBandCtx, useHostsReveal, useRevealAncestryWith } from "../lib/revealHost";
import { useTranscriptShows } from "../lib/readAloud/useTranscriptShows";
import { useBandComposer } from "./conversation/useBandComposer";
import { MenuKeyCaps, ShortcutTooltip } from "./KeyboardShortcutsHelp";
import { stashAfterSend, toggleSessionsLikeFirst } from "../store/undoActions";
import { MenuTarget, noteRowVerbActed, rowVerbIds } from "../lib/hoverTarget";
import { toast } from "sonner";
import { toastWriteError } from "../lib/dispatchBinding";
import { goalCanPause, goalCanResume, goalFrameLine, goalObjectiveProblem, goalMessageBody, parseGoalCommand, sessionGoalOf } from "@codecast/shared/contracts/sessionGoal";
import { ConsequentialSwitch, SwitchReview } from "./consequential/ConsequentialSwitch";
import { sessionGoalLedger } from "../lib/sessionGoalLedger";
import { isJumpReadyToScroll, shouldFollowStreaming, shouldLoadOlder, shouldLoadNewer, isUnrenderedBox, loadOlderNeedsNoRead, jumpRowForMessage, initialScrollEdge, settleTimelineItemAtOffset, cancelActiveItemSettle, releaseScrollTarget, shouldResumeFollow, READER_SCROLL_WINDOW_MS } from "./conversationScroll";
import { deriveHostedRunningPhrase, deriveRunningPhrase, shouldShowIdleGap, workingSinceForClock, isProducingAgentStatus } from "./workingStatus";
import { quoteToComposer, submitReview } from "../lib/reviewActions";
import { quoteSelectionIntoReply } from "../lib/quoteSelection";
import { enterReviewNearCenter } from "../lib/reviewNav";
import { OverviewEdge } from "./overview/OverviewEdge";
import { SelectionQuoteToolbar } from "./SelectionQuoteToolbar";
import { ReviewComposerContext } from "./reviewContext";
import { ReviewScrollIndicators } from "./ReviewNavigation";
import { useReviewNavigation } from "../hooks/useReviewNavigation";
import { useConversationCommentsSync } from "../hooks/useConversationComments";
import { useSyncQuoteDrafts } from "../hooks/useSyncQuoteDrafts";
import { useSyncConversationExternalEvents, useExternalEvents, externalEventsOldestFirst } from "../hooks/useSyncExternalEvents";
import { ExternalEventRow } from "./feed/ExternalEventRow";
import { ExternalEventGroupRow } from "./feed/ExternalEventGroupRow";
import { externalEventRowToExternalEvent, isQuietExternalEvent, type ExternalEventRecord } from "../lib/externalEvents";
import { extractFileChanges } from "../lib/fileChangeExtractor";
import { CommitCard } from "./CommitCard";
import { PRCard } from "./PRCard";
import { AnchorHeaderFact } from "./anchor/AnchorHeaderPill";
import { SessionThreadState } from "./temporary/SessionThreadState";
import { useSqueezeToFit } from "../hooks/useSqueezeToFit";
import { useIsModernStyle } from "../hooks/useVisualStyle";
import { useT } from "../hooks/useI18n";
import { BackControl } from "./nav/BackControl";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent } from "./ui/dropdown-menu";
import { ConversationHeaderBar, ConversationHeaderTitle } from "./conversation/ConversationHeaderBar";
import { HEADER_CHIP } from "../lib/headerChip";
import { SessionStatusSlot } from "./conversation/SessionStatusSlot";
import { DormantWakeChip } from "./conversation/DormantWakeChip";
import { RewindStagedChip } from "./conversation/RewindToHere";
import { sessionDisconnected } from "./conversation/agentStatusPill";
import { useMutation, useConvex } from "convex/react";
import { api as _typedApi } from "@codecast/convex/convex/_generated/api";
import { Id } from "@codecast/convex/convex/_generated/dataModel";
import { ConversationAssignmentBadge } from "./AssignmentBadge";
import { LocalMirrorChip } from "./LocalMirror";
import { PreviousRoleSeats } from "./conversation/PreviousRoleSeats";
import { AssignedToYouBanner, useOwnersFromStore, type HandoffInfo } from "./OwnersBadge";
import { useSyncSessionOwners } from "../hooks/useSyncSessionOwners";
import { useSyncOpenSessionLiveness } from "../hooks/useSyncOpenSessionLiveness";
import { OwnersMenuItem, OwnersSheet } from "./OwnersMenu";
import { ThreadSuggestions } from "./org/SuggestionSet";
import { TmuxAttachPill } from "./TmuxAttachPill";
import { useAttachCopy } from "../hooks/useAttachCopy";
import { SessionDaemonChip, SessionHooksOffChip } from "./DaemonStatusChip";
import { BrowserWatchSplit } from "./browser/BrowserWatchSplit";
import { PermissionStack, PERMISSION_SKIP_TOOLS } from "./PermissionCard";
import { PermissionProposals, TeammatePermissions } from "./conversation/teamProposals";
import { TeamProposalContext, type TeamProposalRole } from "../hooks/useTeamProposals";
import { useSyncMyTeamSuggestions, useSyncPendingSuggestions } from "../hooks/useGuestSuggestions";
import { ThreadDecisionCard } from "./SessionDecisionCard";
import { PreloadDecisionPage } from "./decisions/DecisionHtml";
import { HostedApprovalCard, HostedApprovalPending, HostedApprovalSettled } from "./conversation/HostedApprovalCard";
import { PermissionAnswer, PermissionAskCard, PermissionRecordLine } from "./conversation/PermissionAsk";
import { useRunningPermission } from "../hooks/useRunningPermission";
import { DecisionStepperContext, usePendingDecisionItems } from "../hooks/useDecisionQueue";
import { copyToClipboard, shareOrigin, inferHomeDir } from "../lib/utils";
import { useWorkflowRun, useWorkflows } from "../hooks/useSyncWorkflows";
import { usePendingMessageStatus, usePendingPermissions } from "../hooks/useSyncPendingPermissions";
import { useAckActiveConversation } from "../hooks/useAckActiveConversation";
import type { SentFileData } from "./tools/SentFileBlock";
import { dropScrapedProseTwins } from "../lib/proseTwins";
import { MessagePromptPreview } from "./MessagePromptPreview";
import { ImageGalleryProvider, GalleryMessageScope, type GalleryImage } from "./ImageGallery";
import { PlanBadge } from "./PlanTaskHoverCard";
import { TaskContextPanel } from "./work/TaskContextPanel";
import { ContextRail } from "./ContextRail";
import { EntityIdPill } from "./EntityIdPill";
import { ContinueSession } from "./ContinueSession";
import { ThreadStatePanel } from "./ThreadStatePanel";
import { HighlightContext } from "./HighlightContext";
import { instancesFromMatches, planActivation, skipDeadHit, stepIndex, walkSearchPages, type MatchInstance, type PendingHit } from "../lib/conversationSearch";
import { FilePathContext } from "../lib/filePathLinks";
import { WorktreesProvider } from "./worktree/WorktreesContext";
import { SessionWorktreePills } from "./worktree/WorktreePill";
import { isStickyEligible, pickStickyFallback, stickyPromptContent, mergeNavigatorSources, buildNavigatorRows, resolveStickyPrompt, resolveNavigatorCurrentId, navigatorReferenceIndex, topVisibleIndexFromRects } from "../lib/messageNavigator";
import { isToolResultCarrier, foldNudgeRuns, nudgeLabel, type NudgeRow, type ChatWakePrompt } from "./sessionMessage";
import { CollabRequestBanner, OwnerComposerPresence, type TeammateBox } from "./CollabComposer";
import { GhostDrafts } from "./conversation/GhostDrafts";
import { ReplyStreamFeeder, ReplyStreamTail } from "./conversation/ReplyStreamTail";
import { replyStreamHandedOff, replyStreamRowKey } from "../lib/replyStreamHandoff";
import { useReplyStreamSlot } from "../hooks/useReplyStreamSlot";
import { ReaderFaces, ReadingMarks } from "./conversation/ReadingMarks";
import { useStoppedHereRule } from "../hooks/useStoppedHereRule";
import { firstDrawnIndex, showLocalNewRule } from "../lib/stoppedHere";
import { composerPresenceEnabled, hasCoPresent } from "../lib/composerPresence";
import { ConversationViewers } from "./presence/ViewerFaces";
import { anchorFromRects } from "../lib/follow";
import { normalizeCastCategory, buildBrowserRowMap, sameBrowserRowMap, type BrowserRowInput, type BrowserRowState } from "./castCommand";
import { useInboxStore, isConvexId, isIdleLandingStub, newProjectStartedBy, newProjectHref, viewerCommandsSession, computeNewDividerIndex, convBucketMap, type BucketItem, type ForkChild, type InboxSession, resolveSimpleView, resolveVisualStyle } from "../store/inboxStore";
import { DispatchNotWiredError, isParkedDispatchError } from "../store/mutativeMiddleware";
import { ownersModelOnFor } from "../store/sessionOwnersSlice";
import { useCurrentUser } from "../hooks/useCurrentUser";
import { useForkNavigationStore } from "../store/forkNavigationStore";
import { buildCompositeTimeline, mergeTimelineMessages } from "../lib/compositeTimeline";
import { useMessageSelection } from "../hooks/useMessageSelection";
import { ForkMapBox, ForkMapFallback, BranchMapButton } from "./ForkTreePanel";
import { setupDesktopDrag, desktopHeaderClass } from "../lib/desktop";
import { useTitlebarHead } from "../hooks/useTitlebarHead";
import { MessageNavButton } from "./MessageBrowserPopover";
import { resolveMessageSender } from "../lib/messageSender";
import { useSenderContext } from "../hooks/useSenderContext";
import { createScrollProgressSignal } from "./conversation/scrollProgressSignal";
import { AskSessionPanel } from "./conversation/AskSessionPanel";
import { RecapSessionSubmenu } from "./conversation/RecapMenu";
import { askSideQuestion } from "../lib/askSideQuestion";
import { openSessionAtMessage } from "../lib/openSessionAtMessage";
import type { MentionItem } from "./editor/MentionList";
import { HeaderPinMenuItem } from "./anchor/AnchorPanel";
import { Headphones, MessageSquare, CornerDownRight, Split, Workflow, Loader2, Bot, Users, Forward, ArrowRightLeft, Cpu, FolderTree, ChevronLeft } from "lucide-react";
import { openInEditor } from "../lib/filesPane";
import { sessionVerbAccess } from "../lib/sessionVerbAccess";
import { isSessionPinned } from "../lib/sessionPins";
import { isHeaderPinned, toggleHeaderPin } from "../lib/headerPins";
import { openForwardToChat } from "../lib/forwardToChat";
import { useCallsAvailable, useTeamFeature, useWorkspaceFeature } from "../lib/teamFeatures";
import { CursorPopover, useContextMenu } from "./ui/context-menu";
import { IdentityFace, SessionMark } from "./identity";
import { CharacterPicker } from "./identity/CharacterPicker";
import { type IdentityRow } from "../lib/sessionIdentity";
import { useConversationIdentityRow } from "../hooks/useLiveIdentityRow";
import { SessionIdentityLine } from "./identity/SessionIdentityLine";
import { buildMentionItems } from "../hooks/useMentionQuery";
import { ECHO_SKEW_MS, echoesByWords, isActiveAgentStatus, serverPendingBubbles, type LiveAgentStatus } from "../lib/pendingBanner";
import { firstMessageOnItsWay, provisionalLastUserRow } from "../lib/provisionalTranscript";
import { untitledSessionName } from "../lib/sessionCard";
import { sessionStartupState, SESSION_STARTING_GRACE_MS } from "../lib/sessionLifecycle";
import { messageRowKey, uniqueRowKeys } from "../lib/messageRowKey";
import { messageAgentTypes, sameMessageAuthor } from "../lib/messageAuthors";
import { useSessionRestart, ghostRestartContextFor } from "../hooks/useSessionRestart";
import { devRenderCount, devCountElements } from "../lib/devRenderCount";
import { MessageInput } from "./MessageInput";
import { PlanBlock } from "./conversation/blocks/planBlock";
import { PassLine } from "./conversation/blocks/passLine";
import { JumpEdgeButton } from "./conversation/JumpEdgeButton";
import { CastBrowserRowContext, ChatWakeContext, DecisionReviewsContext, HostedAskingContext, HostedCardShownContext, LiveTailContext, type DecisionReview } from "../lib/conversationBlockContexts";
import { UserIcon } from "./conversation/blocks/shared";
import { agentColorMap } from "../lib/conversationBlockStyles";
import { VaultReadyLine } from "./conversation/blocks/VaultRequestCard";
import { AgentSwitchDivider, BashCommandBlock, ContextRecoveryDivider, ChatWakeBlock, CommandMessageBlock, SlashCommandChip, CompactionSummaryBlock, EscalationDivider, FoldedPromptBlock, HuddleSummaryBlock, InterruptStatusLine, MachineMoveDivider, NudgeLine, ReviveDivider, ScheduledTaskBlock, SessionMessageBlock, SkillExpansionBlock, SystemBlock, TaskNotificationLine, TeammateEventsBlock, WorkflowEventBlock, AutomationBlock } from "./conversation/blocks/systemBlocks";
import { CompactTurnCard } from "./conversation/blocks/compactTurnCard";
import { AgentWorkingBubble, AssistantBlock, CompactCollapsedTurn, ForkSeedMark, GitDiffPanel, StoryTimelineView, ThreadSummaryView, UserPrompt } from "./conversation/blocks/turnBlocks";
import { canSetCleanChat, cleanChatOf, cleanKeepsSystemRow, cleanMainLines, readAloudSourceOf, sessionCleanChat, type MainLine } from "../lib/cleanThread";
import { COMPACT_TAIL_HEIGHT, EMPTY_CHILD_CONVERSATIONS, EMPTY_RECEIPT_ENTRIES } from "../lib/conversationTurnDefaults";
import { FOLD_KEPT_USER_KINDS, canAnchorForkChips, classifyUserMessage, directUserOf, cleanStickyContent, stickyCommand, extractCompactionSummaryContent, isAlwaysVisibleToolCall, isHiddenStubMessage, isStickyWorthy, isToolReceiptRow, normalizePendingContent, parseCastCommand, parseWorkflowEventContent, sameStringArray, drawnContent, stripSystemTags } from "./conversation/classify";
import { formatMessagePartsForCopy, useRelativeTime } from "../lib/conversationFormat";
import { PeerTransferStrip } from "./conversation/PeerTransferStrip";
import { ConversationAgeMenuItems, ConversationMetadata, ConversationTaskProgress, ConversationTaskStatsMenuItem, DensityMenuOptions, DeviceMoveStatusStrip, EdgeMessagesIndicator, MessagesUnavailableState, RestartStatusStrip, SessionGalleryButton, ThreadTailLoader, TimelineRule } from "./conversation/sessionChrome";
import { SessionAccountLine } from "./conversation/SessionAccountLabel";
import { HeaderModelControl } from "./SessionControlMenu";
import { SessionNotifyIndicator, SessionNotifySubmenu } from "./SessionNotifyMenu";
import { useEffortKeys } from "../hooks/useEffortKeys";
import { DENSITY_BY_CONVERSATION, DENSITY_OPTIONS, FEED_DENSITY_CYCLE, defaultDensity } from "../lib/conversationDensity";
import { followRestoredConversation } from "../lib/followRestoredConversation";
import { SummaryOnlyState } from "./conversation/SummaryOnlyState";
import { NewSessionFoot, NewSessionView, NonOwnerMessageInput, ProjectSwitcher } from "./conversation/sessionControls";
import { folderPickUnblocks } from "../lib/stubNeedsFolder";
import { useNewSessionGate } from "../hooks/useNewSessionGate";
import { NewSessionSendMenu } from "./FireAndForget";
import { focusComposer } from "../lib/composerControl";
import type { Commit, CondensedReceipt, ConversationDensity, ConversationViewHandle, ConversationViewProps, ImageData, Message, MessageFeedDensity, PullRequest, ReceiptEntry, TaskRecord, TimelineItem, ToolCallChangeSelection, ToolResult, UserMessageKind } from "./conversation/types";
import { useConversationFileDrop } from "../hooks/useConversationFileDrop";
import { useWorkflowLaunch } from "../hooks/useWorkflowLaunch";
import { usePermissionModeSwitch } from "../hooks/usePermissionModeSwitch";
import { useForkActions } from "../hooks/useForkActions";
import { useTimelineTurns } from "../hooks/useTimelineTurns";
import { isGitItem, useRowVisibility } from "../hooks/useRowVisibility";
import { assistantParts } from "../lib/assistantParts";
import { useSessionMentions } from "../hooks/useSessionMentions";
import { useNavigatorIndex } from "../hooks/useNavigatorIndex";
import { useToolResultMaps } from "../hooks/useToolResultMaps";
import { useBrowserAndWakeRows } from "../hooks/useBrowserAndWakeRows";
import { useSessionImages } from "../hooks/useSessionImages";
import { useConversationTaskMaps } from "../hooks/useConversationTaskMaps";
import { keyScopeHasFocus } from "../shortcuts/keyOwnership";
import { FeatureUpsell } from "./agentFeatures/FeatureUpsell";
import { useOfferedFeatures } from "./agentFeatures/useFeatureOffer";
import { pickFeatureMoment, type MomentFeature } from "../lib/featureMoments";
import { Button } from "./ui/button";
import { attributeMeasurementsByKey } from "../lib/virtualList/attributeByKey";
import { createScrollHold, type ScrollHold } from "../lib/virtualList/scrollHold";
import { VLIST_LEGACY, VLIST_NO_MASK } from "../lib/virtualList/legacyFlags";
import { useScrollSeek } from "../hooks/useScrollSeek";
import { adjustScrollForResizeRule } from "../lib/virtualList/resizeAdjust";
import type { MountedRows } from "../lib/virtualList/coverage";
import { createScrollSync, type ScrollSync } from "../lib/virtualList/scrollSync";
import { holdIosCorrection, maskIosCorrections, rowsParent } from "../lib/virtualList/iosMask";
import { lazyNamed } from "../lib/lazyNamed";
import { rememberReadingSpot, readingSpotForOpen } from "../lib/transcriptReadingSpot";

const MOMENT_FEATURES: readonly MomentFeature[] = ["decide", "visual", "publish"];
/** Agent states in which the session is waiting on its human, not working. */
const AWAITING_HUMAN = new Set(["idle", "waiting", "done"]);
// Room under the last transcript row. Ghost drafts pull up into it so they sit
// right under the last message, where a sent draft will land.
const VIRTUAL_PADDING_END = 100;
// Debug override that keeps the sticky prompt on where it is disabled. Read
// once: the scroll check runs every frame, and blocked storage throws.
const STICKY_FORCE = (() => {
  try { return typeof localStorage !== "undefined" && localStorage.getItem("__STICKY_FORCE") === "1"; } catch { return false; }
})();
const api = _typedApi as any;

const CommentDock = lazyNamed(() => import("./comments/CommentDock"), "CommentDock");
const ConversationTerminalSplit = lazyNamed(() => import("./terminal/ConversationTerminal"), "ConversationTerminalSplit");
const SessionHuddleButton = lazyNamed(() => import("./calls/OccupancyChip"), "SessionHuddleButton");

const EMPTY_PENDING: any[] = [];
const EMPTY_MESSAGES: any[] = [];
const EMPTY_MATCH_INSTANCES: MatchInstance[] = [];

/** Search marks for one message inside its virtualizer row. Scoped to the
 *  message's own block when it has one; a message folded into another row
 *  (condensed density) has none, so the whole row is the scope. */
function searchMarksIn(rowEl: Element | null, messageId: string): HTMLElement[] {
  if (!rowEl) return [];
  const scope = rowEl.querySelector(`#msg-${CSS.escape(messageId)}`) ?? rowEl;
  return Array.from(scope.querySelectorAll<HTMLElement>('mark[data-search-highlight]'));
}

/** Exactly one mark in the feed carries the active look (globals.css). */
function markActive(container: Element, target: HTMLElement) {
  container.querySelectorAll('mark[data-search-active]').forEach((m) => { if (m !== target) m.removeAttribute('data-search-active'); });
  target.setAttribute('data-search-active', 'true');
}

// Persistent measured-height cache for the message virtualizer, keyed by the
// stable per-item key (message _id) + collapse mode. It SURVIVES unmount, so
// switching back to a conversation — or a row the virtualizer recycled while
// scrolling — feeds estimateSize an accurate height instead of the flat ~200px
// guess. That guess was the root of a cold switch's cost: every text row
// estimated at 200, then corrected to its real height on measure, cascading
// into ~120ms of @tanstack/react-virtual layout work (the dominant script in
// the post-deferral switch trace). FIFO-capped so a long-lived tab stays bounded.
const VIRT_HEIGHT_CACHE = new Map<string, number>();
const VIRT_HEIGHT_CACHE_MAX = 8000;

// cssZoomOf (lib/cssZoom): rect-derived lengths are screen px under the in-app
// zoom and must be divided by it before mixing with the virtualizer's layout
// px. Feeding raw rect heights into resizeItem at 50% zoom halved every
// believed row height, overlapping all rows into settled garble.
function virtHeightKey(itemKey: string | number, densityKey: string): string {
  return `${itemKey}|${densityKey}`;
}

function recordVirtHeight(key: string, size: number) {
  if (size <= 0) return; // 0-height rows are already exact via the heuristic; don't cache
  if (VIRT_HEIGHT_CACHE.size >= VIRT_HEIGHT_CACHE_MAX && !VIRT_HEIGHT_CACHE.has(key)) {
    const oldest = VIRT_HEIGHT_CACHE.keys().next().value;
    if (oldest !== undefined) VIRT_HEIGHT_CACHE.delete(oldest);
  }
  VIRT_HEIGHT_CACHE.set(key, size);
}

// The forwardRef render function itself. Never call it as a plain function
// from another component: its hooks would then run on the caller's fiber, and
// Fast Refresh signs the caller, whose own hook list never changes, so an edit
// that adds a hook here keeps the fiber and crashes on the shifted hook slot
// ("Should have a queue"). The dev sizing happens inside the body instead.
const ConversationViewInner = (
  function ConversationView({ conversation, commits = [], pullRequests = [], backHref, backLabel = "Back", headerExtra, headerLeft, headerEnd, hasMoreAbove, hasMoreBelow, isLoadingOlder, olderFailed, isLoadingNewer, onLoadOlder, onLoadNewer, onJumpToStart, onJumpToEnd, onJumpToTimestamp, highlightQuery: propHighlightQuery, onClearHighlight: propClearHighlight, embedded, showMessageInput = true, targetMessageId, targetNonce, isJumpingToTarget, onTargetSettled, isOwner = true, guest = false, onSendAndAdvance, onSendAndDismiss, autoFocusInput, fallbackStickyContent: rawFallbackStickyContent, onBack, subHeaderContent, hideHeader, onSubmitWithIntent, onSendOverride, composerNode, leadNode, leadPinned, stickyPrompt = true, initialDensity, foldWorkingTurns: foldAsked = false, openAtTop = false, composerPlaceholder, hostsCommentRail = true, hostsOverview = false, hideHeaderTitle, liveTail = false }: ConversationViewProps, ref: ForwardedRef<ConversationViewHandle>) {
  devRenderCount("ConversationView2");
  const renderStart = performance.now();
  // Clean mode on a standing agent's thread is the seat's own setting
  // (anchors.clean_chat), shown where the page asks for it. On any other
  // session it is the session's switch, wherever its owner opens it.
  const seatCleanChat = useInboxStore((st) => foldAsked && cleanChatOf((st as any).anchors, conversation?._id));
  const cleanChatOn = sessionCleanChat(conversation, isOwner && !guest);
  const foldWorkingTurns = seatCleanChat || cleanChatOn;
  const fallbackStickyContent = useMemo(() => stickyPromptContent(rawFallbackStickyContent), [rawFallbackStickyContent]);
  const containerRef = useRef<HTMLDivElement>(null);
  const [userScrolled, _setUserScrolled] = useState(false);
  const userScrolledRef = useRef(false);
  const setUserScrolled = useCallback((v: boolean) => { userScrolledRef.current = v; _setUserScrolled(v); }, []);
  // Unsigned share-link visitors stay at the top until they choose the tail
  // (jump-to-end / scroll-to-bottom). End-follow and the size-reconciler pin
  // would otherwise yank them to the latest message as rows measure in.
  const [guestStayAtTop, _setGuestStayAtTop] = useState(() => (guest || openAtTop) && !targetMessageId && !propHighlightQuery);
  const guestStayAtTopRef = useRef(guestStayAtTop);
  const setGuestStayAtTop = useCallback((v: boolean) => { guestStayAtTopRef.current = v; _setGuestStayAtTop(v); }, []);
  const [isNearTop, setIsNearTop] = useState(true);
  // Position twin of isNearTop for the bottom edge (200px band). The jump
  // buttons hide inside these bands — the userScrolled gesture latch alone
  // showed the down arrow on a 2px nudge while still parked at the bottom.
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [isScrollable, setIsScrollable] = useState(false);
  // Guests read in simple view (DashboardLayout's guest branch), so they get
  // its calmer condensed default too — without owning a simple_view pref.
  const resolveDefaultDensity = useCallback(
    (): ConversationDensity => initialDensity ?? (guest ? "condensed" : defaultDensity()),
    [guest, initialDensity]
  );
  const [pickedDensity, setDensityState] = useState<ConversationDensity>(resolveDefaultDensity);
  // Clean chat is a view of its own: it draws the whole chat whatever density is
  // picked, and the pick (whose controls rest meanwhile) is back once it is off.
  const density: ConversationDensity = foldWorkingTurns ? "full" : pickedDensity;
  const setDensity = useCallback((d: ConversationDensity) => {
    setDensityState(d);
    if (conversation?._id) DENSITY_BY_CONVERSATION.set(conversation._id, d);
  }, [conversation?._id]);
  // Toggling Simple view retunes the open conversation immediately — but only
  // when the user hasn't explicitly picked a density for it (that choice wins).
  const simpleViewPref = useInboxStore((st) => resolveSimpleView(st.clientState.ui));
  // Minimal tucks the schedule, plan and workflow strips under the header
  // away; this preference (session menu, command palette) brings them back.
  const minimalStyle = useInboxStore((st) => resolveVisualStyle(st.clientState.ui) === "minimal");
  const showSessionContext = useInboxStore((st) => st.clientState.ui?.show_session_context === true);
  useWatchEffect(() => {
    if (conversation?._id && DENSITY_BY_CONVERSATION.has(conversation._id)) return;
    setDensityState(resolveDefaultDensity());
  }, [simpleViewPref]);
  // Feed-rendering density: story/summary swap the feed out entirely, so the
  // virtualizer (and its height cache keys) only ever sees the first three.
  const feedDensity: MessageFeedDensity = density === "condensed" || density === "compact" ? density : "full";
  const condensedFeed = feedDensity !== "full";
  // Turn level folding is compact's own.
  const foldTurns = feedDensity === "compact";
  // Disclosure state for the condensed/compact feeds. Compact keys by TURN (the
  // first-assistant message id): opening expands the collapsed turn to full.
  // Condensed keys by RECEIPT OWNER (the message whose row carries the chip):
  // opening reveals just that segment's tools, nested under the chip inside the
  // owner's row — nothing above the click changes, so the reader's spot holds.
  // Cleared when the feed density changes (below) and on conversation switch.
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const toggleGroup = useCallback((key: string) => {
    setExpandedGroups(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }, []);
  const [openReviews, setOpenReviews] = useState<ReadonlyMap<string, DecisionReview>>(() => new Map());
  const prevFeedDensityRef = useRef(feedDensity);
  if (prevFeedDensityRef.current !== feedDensity) {
    prevFeedDensityRef.current = feedDensity;
    if (expandedGroups.size) setExpandedGroups(new Set());
  }
  const [diffExpanded, setDiffExpanded] = useState(false);
  // Global thinking visibility, off by default — opencode/pi carry real
  // reasoning text that's otherwise noisy in the timeline. Off = ThinkingBlock
  // doesn't render at all. On, each block still opens collapsed to a 2-line
  // preview (ThinkingBlock's own per-message state).
  const [showThinking, setShowThinking] = useState(false);
  const convex = useConvex();
  const convexConvId = conversation?._id && isConvexId(conversation._id) ? conversation._id as Id<"conversations"> : undefined;
  // A session never created for want of a folder that already shows a message (stranded
  // before Send was held for one): its timeline hides the new-session pickers, so they
  // render under it, and the held send or the failed bubble's retry goes through once picked.
  const strandedNeedsFolder = useInboxStore((st) => !!conversation?._id && folderPickUnblocks(st, conversation._id));
  // Defer non-critical Convex queries one macrotask past a conversation switch so the
  // message list paints before the cascade fires.
  const deferredQueriesEnabled = useDeferUntilSettled(conversation?._id);
  const gitDiffData = useStoredQuery(
    api.conversations.getConversationGitDiff,
    deferredQueriesEnabled && diffExpanded && convexConvId
      ? { conversation_id: convexConvId, ...shareTokenArg(convexConvId) }
      : "skip"
  ).data;
  const renamingSessionId = useInboxStore((s) => s.renamingSessionId);
  const isRenaming = renamingSessionId === conversation?._id;
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  useWatchEffect(() => {
    if (isRenaming) {
      setRenameDraft(cleanTitle(conversation?.title || ""));
      setTimeout(() => renameInputRef.current?.select(), 0);
    }
  }, [isRenaming]);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [matchInstances, setMatchInstances] = useState<MatchInstance[]>(EMPTY_MATCH_INSTANCES);
  const [currentMatchIndex, setCurrentMatchIndex] = useState(0);
  const [searchStatus, setSearchStatus] = useState<"idle" | "searching" | "done" | "error">("idle");
  // The hit the view is bringing into view right now. Navigation points at
  // it; the activation loop (after the virtualizer) consumes it. Declared
  // here, above the session-switch reset that clears it during render.
  const pendingHitRef = useRef<PendingHit | null>(null);
  // The hit currently shown as active. State, not a DOM attribute set once:
  // the virtualizer remounts rows and streaming re-renders markdown, and
  // either one recreates the <mark> without the attribute. An effect below
  // re-applies it after every render.
  const [activeHit, setActiveHit] = useState<{ messageId: string; localIndex: number } | null>(null);
  const activationSeqRef = useRef(0);
  const [isLocalSearchOpen, setIsLocalSearchOpen] = useState(false);
  const [localSearchQuery, setLocalSearchQuery] = useState("");
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("");
  const localSearchInputRef = useRef<HTMLInputElement>(null);
  // "Ask this session" (a, the palette, the menu, or Ask in the search pill).
  const [askOpen, setAskOpen] = useState(false);
  const askInputRef = useRef<HTMLTextAreaElement | null>(null);
  const askConversationId = conversation?._id ? String(conversation._id) : "";
  const openAskPanel = useCallback((focus = true) => {
    setAskOpen(true);
    if (focus) setTimeout(() => askInputRef.current?.focus(), 0);
  }, []);
  const closeAskPanel = useCallback(() => setAskOpen(false), []);
  // `/btw <question>` in the composer: a side answer in the Ask panel, never a
  // message to the agent; the composer keeps focus. A bare `/btw` opens the
  // panel ready to type.
  const handleSideQuestion = useCallback((question: string) => {
    openAskPanel(!question);
    return question ? askSideQuestion(askConversationId, question) : null;
  }, [askConversationId, openAskPanel]);
  useWatchEffect(() => {
    if (!localSearchQuery) { setDebouncedSearchQuery(""); return; }
    const timer = setTimeout(() => setDebouncedSearchQuery(localSearchQuery), 300);
    return () => clearTimeout(timer);
  }, [localSearchQuery]);
  const highlightQuery = isLocalSearchOpen ? (debouncedSearchQuery || undefined) : propHighlightQuery;
  const onClearHighlight = useCallback(() => {
    if (isLocalSearchOpen) {
      setIsLocalSearchOpen(false);
      setLocalSearchQuery("");
      setDebouncedSearchQuery("");
    } else {
      propClearHighlight?.();
    }
  }, [isLocalSearchOpen, propClearHighlight]);
  const scrollAnchorRef = useRef<number | null>(null); // savedScrollHeight before a loadOlder
  const prevTimelineLengthRef = useRef<number>(0);
  const isNearBottomRef = useRef(true);
  const scrollToBottomFnRef = useRef<() => void>(() => {});
  const lastScrollTopRef = useRef(0);
  // When the reader last moved toward the tail, and whether they hold the
  // scrollbar; only that movement resumes tail-follow (shouldResumeFollow).
  const readerDownAtRef = useRef(0);
  const scrollbarHeldRef = useRef(false);
  const scrollProgressRef = useRef<HTMLDivElement>(null);
  // Not state: it moves on every scroll frame, and only the message rail reads it.
  const [navScrollProgress] = useState(() => createScrollProgressSignal(guest && !targetMessageId && !propHighlightQuery ? 0 : 1));
  const hasScrolledToTarget = useRef(false);
  const [jumpPending, _setJumpPending] = useState<'start' | 'end' | null>(null);
  // Synchronous mirror of jumpPending so scroll handlers / effects can read it
  // without going through React state (which lags a render behind).
  const jumpPendingRef = useRef<'start' | 'end' | null>(null);
  const setJumpPending = useCallback((v: 'start' | 'end' | null) => { jumpPendingRef.current = v; _setJumpPending(v); }, []);
  const jumpDirectionRef = useRef<'start' | 'end' | null>(null);
  // The conversation's live end is not on screen: there is more below, or the
  // rows are a window around a jump target, where nothing new arrives and a
  // waiting plan takes no answer. The bottom button is the way back to it, so it
  // stays even when that window reaches the last message.
  const endIsElsewhere = !!hasMoreBelow || (!liveTail && !!onJumpToEnd);
  const isPaginatingRef = useRef(false);
  // Armed by a genuine user scroll-up (wheel/touch) and CONSUMED on each
  // older-page load. This is what keeps "scroll to the top → load older" from
  // running away: the virtualizer re-estimates item heights after every prepend,
  // which jerks scrollTop around and re-crosses any position-based trigger band
  // with no user input. A wheel event, by contrast, is only ever produced by the
  // user's hand — never by the virtualizer or a programmatic scroll — so gating
  // on it ties loading to real scrolling. Stop scrolling and loading stops.
  const loadOlderArmedRef = useRef(false);
  // The mirror for the newer direction (target mode only): armed by a genuine
  // wheel-down, consumed per newer-page load. Without it, the virtualizer's
  // end-anchor snapping to the new bottom after each append re-crossed the
  // bottom trigger band and looped through every remaining page.
  const loadNewerArmedRef = useRef(false);
  // Suppresses scroll-triggered pagination while we programmatically move the
  // scroll position (prepend restore, jump-to-edge, initial snap). Holds a
  // deadline timestamp in ms; 0 means inactive. Self-expiring on purpose: a
  // boolean latch could get stuck `true` if its clear (a starved rAF or a
  // throttled background-tab timer) never ran, permanently killing "scroll to
  // top → load older". A deadline can only ever block for a bounded window.
  const paginationCooldownRef = useRef(0);
  // Captured at pagination trigger time (either direction): the topmost visible
  // message element and its exact viewport offset, so we can pin it right back
  // once the page mounts (above for 'older', below for 'newer'). DOM-measured
  // (not virtualizer estimates) → pixel-perfect. Re-captured on every scroll
  // while the page is in flight, so it holds where the reader is when the page
  // lands, not where they were when it was asked for.
  const pageAnchorRef = useRef<{ id: string; relTop: number; scrollHeight: number; scrollTop: number; dir: 'older' | 'newer'; until: number; loading?: boolean } | null>(null);
  const paginationPropsRef = useRef({ hasMoreAbove: false, hasMoreBelow: false, isLoadingOlder: false, olderFailed: false, isLoadingNewer: false, onLoadOlder: undefined as (() => void) | undefined, onLoadNewer: undefined as (() => void) | undefined });
  paginationPropsRef.current = { hasMoreAbove: !!hasMoreAbove, hasMoreBelow: !!hasMoreBelow, isLoadingOlder: !!isLoadingOlder, olderFailed: !!olderFailed, isLoadingNewer: !!isLoadingNewer, onLoadOlder, onLoadNewer };
  const scrollCtxRef = useRef({ messageCount: 0, messagesLen: 0, timelineLen: 0, loadedStartIndex: 0 });
  const knownItemIdsRef = useRef<Set<string>>(new Set());
  const newItemIdsRef = useRef<Set<string>>(new Set());
  const mountTimeRef = useRef(Date.now());
  const [shareSelectionMode, setShareSelectionMode] = useState(false);
  useTapMessageActions(containerRef, !shareSelectionMode);
  const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(new Set());
  const [isCreatingShareLink, setIsCreatingShareLink] = useState(false);
  const [shareIncludeConversation, setShareIncludeConversation] = useState(false);
  const chatOn = useTeamFeature("chat");
  const callsAvailable = useCallsAvailable();
  const [isImageLightboxActive, setIsImageLightboxActive] = useState(false);
  const [stickyMsgVisible, setStickyMsgVisible] = useState(false);
  const [stickyExpanded, setStickyExpanded] = useState(false);
  const [stickyClamped, setStickyClamped] = useState(false);
  const stickyTextRef = useRef<HTMLDivElement>(null);
  const prevStickyMsgIdRef = useRef<string | null>(null);
  const prevStickyIdxRef = useRef<number | null>(null);
  const stickyGapRef = useRef<{ prevIdx: number } | null>(null);
  const dismissedStickyIdsRef = useRef<Set<string>>(new Set());
  const stickyElRef = useRef<HTMLDivElement>(null);
  // Last measured card height. The card unmounts while hidden, and the
  // next-prompt test must keep using its height then, or hide/show alternate.
  const stickyHeightRef = useRef(0);
  const stickyPrefDisabled = useInboxStore(s => s.clientState.ui?.sticky_headers_disabled ?? false);
  const stickyDisabled = stickyPrefDisabled || !stickyPrompt;
  const updateUI = useInboxStore(s => s.updateClientUI);
  const headerRef = useRef<HTMLElement>(null);
  // Zen mode on desktop: the head ROW is the window titlebar (drag +
  // traffic-light inset). The ref goes on the inner cc-panel__head — the
  // element that paints the head background and bottom border — so the inset
  // padding shares its surface; on the outer wrapper the padding area showed
  // the wrapper's own darker background as a 78px block with a hard seam.
  const titlebarHeadRef = useTitlebarHead<HTMLDivElement>();
  // The header row sheds chip detail level by level until the title fits
  // (see hooks/useSqueezeToFit and the .cq-sq* tiers in globals.css).
  const squeezeRowRef = useRef<HTMLDivElement>(null);
  useSqueezeToFit(squeezeRowRef, 7);
  const modernStyle = useIsModernStyle();
  // Subagents carry parent_conversation_id; visible children (agent-team
  // teammates, spawns) carry spawned_by_conversation_id, which under the owners
  // model makes a peer, not a child, so it links to nothing there. The header
  // chip and the overflow menu row both link here, so folding the chip loses nothing.
  const ownersModel = useInboxStore((st) => !!conversation?._id && ownersModelOnFor(st as any, conversation._id));
  const parentLinkId = conversation?.parent_conversation_id || (ownersModel ? undefined : (conversation as any)?.spawned_by_conversation_id);
  // The unified session control panel behind the header badge (model, effort,
  // switch, fork, hand off). Controlled here so the overflow menu's one row
  // opens the same panel instead of duplicating it.
  const [sessionControlOpen, setSessionControlOpen] = useState(false);
  const handedOffFrom = conversation?.handed_off_from_details ?? null;
  const handedOffTo = conversation?.handed_off_to_details ?? null;
  const [headerHeight, setHeaderHeight] = useState(32);
  const messageInputRef = useRef<HTMLDivElement>(null);
  const [messageInputHeight, setMessageInputHeight] = useState(0);
  const [initialScrollDone, setInitialScrollDone] = useState(false);

  // Conversation transition: reset per-session state when staying mounted
  // across session switches (no key-based remount). Tracked by the STABLE
  // identity (session_id), not _id: an optimistic fork/create rekeys its row
  // from a stub id to the real Convex id ~1s after creation, and keying this
  // reset on _id treated that pure id-correction as a fresh conversation —
  // wiping scroll/density/expansion state and re-running the snap-to-bottom
  // layout effect, the "flash + scroll up" a beat after forking. session_id is
  // preserved verbatim across the rekey (the daemon resumes by it), so the same
  // logical conversation keeps one key while a real switch still changes it.
  const stableConvKey = conversation?.session_id ?? conversation?._id;
  const [_trackedConvId, _setTrackedConvId] = useState(stableConvKey);
  if (_trackedConvId !== stableConvKey) {
    _setTrackedConvId(stableConvKey);
    _setUserScrolled(false);
    userScrolledRef.current = false;
    setGuestStayAtTop(guest && !targetMessageId && !propHighlightQuery);
    setIsNearTop(true);
    setIsNearBottom(true);
    setDensityState((conversation?._id && DENSITY_BY_CONVERSATION.get(conversation._id)) || resolveDefaultDensity());
    setExpandedGroups(new Set());
    setOpenReviews(new Map());
    setDiffExpanded(false);
    setShowThinking(false);
    setHighlightedMessageId(null);
    setMatchInstances(EMPTY_MATCH_INSTANCES);
    setCurrentMatchIndex(0);
    setSearchStatus("idle");
    pendingHitRef.current = null;
    setActiveHit(null);
    setIsLocalSearchOpen(false);
    setLocalSearchQuery("");
    setDebouncedSearchQuery("");
    setShareSelectionMode(false);
    setSelectedMessageIds(new Set());
    setIsImageLightboxActive(false);
    setStickyMsgVisible(false);
    navScrollProgress.seed(1);
    setInitialScrollDone(false);
    isNearBottomRef.current = true;
    lastScrollTopRef.current = 0;
    prevTimelineLengthRef.current = 0;
    scrollAnchorRef.current = null;
    hasScrolledToTarget.current = false;
    setJumpPending(null);
    jumpDirectionRef.current = null;
    isPaginatingRef.current = false;
    paginationCooldownRef.current = 0;
    scrollCtxRef.current = { messageCount: 0, messagesLen: 0, timelineLen: 0, loadedStartIndex: 0 };
    knownItemIdsRef.current = new Set();
    newItemIdsRef.current = new Set();
    mountTimeRef.current = Date.now();
    prevStickyMsgIdRef.current = null;
    prevStickyIdxRef.current = null;
    stickyGapRef.current = null;
    dismissedStickyIdsRef.current = new Set();
    // A settle-watcher from the previous conversation corrects against stale
    // data-index rows — kill it before the new conversation paints.
    cancelActiveItemSettle();
  }

  // Reset scroll target tracking when the jump request changes — a new message
  // id, or a new nonce for the same id (clicking "jump to the ask" twice).
  const _targetReqKey = `${targetNonce ?? ""}:${targetMessageId ?? ""}`;
  const [_trackedTargetReq, _setTrackedTargetReq] = useState(_targetReqKey);
  if (_trackedTargetReq !== _targetReqKey) {
    _setTrackedTargetReq(_targetReqKey);
    if (targetMessageId) {
      hasScrolledToTarget.current = false;
    }
  }
  // The settle outlives the render that started it; it reports to the latest host callback.
  const onTargetSettledRef = useRef(onTargetSettled);
  onTargetSettledRef.current = onTargetSettled;

  // A link to a conversation this tab opened through its share link presents
  // that link again (a guest going from a worker back to its parent).
  const convLink = useCallback((id: string) => {
    const token = getShareTokenScope(id);
    return `/conversation/${id}${token ? `?share=${encodeURIComponent(token)}` : ""}`;
  }, []);

  const generateShareLink = useMutation(api.messages.generateMessageShareLink);
  const pinToProfile = useMutation(api.conversations.pinToProfile);
  const unpinFromProfile = useMutation(api.conversations.unpinFromProfile);
  // Session-control commands (fork/restart/repair/rewind/sendKeys/sendEscape)
  // route through the local-first convCommand action — optimistic + dispatch
  // outbox — instead of direct useMutation. The command strings map to Convex
  // mutations via SESSION_COMMANDS in convex/dispatch.ts.
  const convCommand = useInboxStore((s) => s.convCommand);
  // Durable send via the dispatch outbox (survives reload mid-send).
  const sendInlineMessage = useInboxStore((s) => s.sendMessage);

  const addOptimisticMsg = useInboxStore((s) => s.addOptimisticMessage);
  const moveDraft = useInboxStore((s) => s.moveDraft);
  const navigateToSession = useInboxStore((s) => s.navigateToSession);
  const injectSession = useInboxStore((s) => s.injectSession);
  const optimisticForkChildren = useInboxStore((s) => s.optimisticForkChildren);

  const { user: currentUser } = useCurrentUser();
  const effectiveIsOwner = isOwner;
  const headerPinsOn = useWorkspaceFeature("org");
  const headerPinned = useInboxStore((s) => !!conversation?._id && isHeaderPinned(s, "session", String(conversation._id)));
  const huddleWithSession = () => { const roomKey = sessionRoomKey(String(conversation!._id)); void import("../lib/calls/huddleStart").then((m) => m.requestHuddleStart({ roomKey, hint: "Talk to this session — what you say reaches the agent as you speak" })); };
  // Its name, a pin and a label are any teammate's to set, not only its owner's.
  const canAnnotate = !guest && !!conversation && (isOwner || sessionVerbAccess(null, conversation as any, currentUser?._id ? String(currentUser._id) : null).annotate);
  const sessionPinned = useInboxStore((s) => !!conversation?._id && isSessionPinned(s, String(conversation._id)));
  // The session's own questions (AskUserQuestion, plan approval) are answered
  // by the runner's daemon: their controls are live only for the people the
  // server lets command it (commandsSession), never for a team viewer.
  const canAnswerSession = viewerCommandsSession(conversation as any, currentUser?._id);
  // A teammate's press on a question or a permission becomes a proposal the
  // owner submits; the owner sees those proposals on the same cards
  // (components/conversation/teamProposals, convex teamSuggestions.ts).
  const proposalConvId = conversation?._id && isConvexId(String(conversation._id)) ? String(conversation._id) : null;
  const proposalRole = !proposalConvId
    ? null
    : canAnswerSession
    ? "owner" as const
    : ((conversation as any)?.access_level === "team" && !["summary", "minimal", "private"].includes((conversation as any)?.team_visibility))
      || (conversation as any)?.access_level === "owner"
    ? "teammate" as const
    : null;
  const proposalOwnerName = (conversation as any)?.user?.name || (conversation as any)?.user?.email?.split("@")[0] || "the owner";
  const teamProposals = useMemo<TeamProposalRole>(
    () => (proposalConvId && proposalRole ? { conversationId: proposalConvId, role: proposalRole, ownerName: proposalOwnerName } : null),
    [proposalConvId, proposalRole, proposalOwnerName],
  );
  // Permission prompts are the runner's alone to answer; anyone else who
  // sees them (a teammate, the owner of a session another account runs)
  // proposes, and keeps their composer.
  const isRunner = !!currentUser?._id && String((conversation as any)?.user_id) === String(currentUser._id);
  const permissionRole = !proposalConvId || !currentUser?._id ? null : isRunner ? "runner" as const : "proposer" as const;
  useSyncPendingSuggestions(proposalConvId ?? "", proposalRole === "owner", currentUser?._id ? String(currentUser._id) : null);
  useSyncMyTeamSuggestions(proposalConvId ?? "", currentUser?._id ? String(currentUser._id) : null, !!proposalConvId && !isRunner);
  // Per-message sender attribution, through lib/messageSender so the bubbles,
  // the sticky banner and the message navigator name the same person. A user
  // message carries from_user_id (team sends into a teammate's daemon, fork
  // replies, and the owner's own rows on newer clients); it resolves against
  // the cached team roster, falling back to a wrapper's name, then the owner.
  const senderContext = useSenderContext({
    id: conversation?.user_id ? String(conversation.user_id) : null,
    name: conversation?.user?.name || conversation?.user?.email?.split("@")[0],
    image: conversation?.user?.avatar_url,
  });
  // Locally-created optimistic rows have no server from_user_id yet, but the
  // sender is by definition the viewer. `wireFrom` is the name a direct send's
  // wrapper carries.
  const resolveMsgSender = useCallback((msg: Message, wireFrom?: string) => resolveMessageSender(
    { fromUserId: msg.from_user_id ? String(msg.from_user_id) : undefined, wireFrom, pending: !!(msg._isOptimistic || msg._isQueued) },
    senderContext,
  ), [senderContext]);
  // Width reserved on the right by the teammate comment rail (per-conversation, so
  // multiple tab panes don't fight). Pads the transcript/composer and nudges the
  // scroll affordances left so nothing hides under the panel.
  // A host that docks the rail itself makes room for it outside this view.
  const commentRailW = useInboxStore((s) => (conversation && hostsCommentRail ? s.commentRailWidth[conversation._id] ?? 0 : 0));
  // The overview takes the same edge when the comments do not hold it.
  const [overviewW, setOverviewW] = useState(0);
  const rightRailW = commentRailW || overviewW;
  // Pipe this conversation's comment thread into the inbox cache once; the dock
  // and the inline per-message threads all read from the store.
  useConversationCommentsSync(conversation?._id?.toString());
  useSyncQuoteDrafts(conversation?._id?.toString());
  // Git activity for this conversation: the feeder subscribes, the store keeps
  // the rows, and the timeline memo below reads them. Same shape as comments.
  useSyncConversationExternalEvents(conversation?._id?.toString());
  const effectiveConversationId = conversation?._id;
  const convIdForEvents = conversation?._id?.toString();
  // Only this conversation's own events: the ones the daemon attributed to it
  // (the one live session in the checkout, or the transcript that printed the
  // sha) and the PR events of the PR it shepherds. Never the team's.
  const externalEventsWhere = useMemo(
    () => (convIdForEvents ? (e: ExternalEventRecord) => e.conversation_id === convIdForEvents && !isQuietExternalEvent(e) : () => false),
    [convIdForEvents],
  );
  const conversationExternalEvents = useExternalEvents(externalEventsWhere, externalEventsOldestFirst);

  const handleSendInlineMessage = useCallback(async (content: string) => {
    if (!conversation || !effectiveConversationId) return;
    const clientId = addOptimisticMsg(effectiveConversationId, content);
    setUserScrolled(false);
    requestAnimationFrame(() => scrollToBottomFnRef.current());
    sendInlineMessage(effectiveConversationId, content, undefined, clientId);
  }, [conversation, effectiveConversationId, sendInlineMessage, addOptimisticMsg, setUserScrolled]);
  // Narrow subscription: this monolith only reads agent_status, permission_mode,
  // session_id, is_connected, tmux_session and team_id from the session row — but
  // the row's identity churns every ~1s heartbeat (updated_at / last_heartbeat /
  // is_idle overlay). Subscribing to the whole row re-rendered the entire
  // ConversationView (~120ms) on every heartbeat for a LIVE session. A shallow compare
  // re-renders only when one of these six fields actually changes.
  const managedSession = useManagedSessionFields(effectiveConversationId);
  // Who this session is (docs/architecture/session-characters.md S3): the
  // header wears the same face as its inbox card, at 22 px, and clicking it
  // opens the character picker. The assistant turns read the same row.
  const identityRow = useConversationIdentityRow(effectiveConversationId);
  const headerCharacterPicker = useContextMenu<IdentityRow[]>();
  const isSessionLive = !!managedSession?.is_connected;
  // The command palette's "Copy tmux attach command" — the same gesture as the
  // header pill's copy button, so it copies the same command for the same machine.
  const { copyAttach: copyTmuxAttach } = useAttachCopy(managedSession?.tmux_session, conversation?._id?.toString());

  // Store-fed (hooks/useSyncWorkflows): the gate banner paints from the cached
  // run on the first frame; the feeder keeps it live.
  const workflowRun = useWorkflowRun(
    deferredQueriesEnabled && conversation?.workflow_run_id ? conversation.workflow_run_id : null,
  ) as { _id: string; status: string; gate_prompt?: string; gate_choices?: Array<{ key: string; label: string; target: string }>; gate_response?: string | null } | null | undefined;
  const { handleGateChoice, handleGateRespond, showWorkflow, setShowWorkflow, selectedWorkflowId, setSelectedWorkflowId, workflows, handleWorkflowLaunch } = useWorkflowLaunch({ workflowRun, conversation });

  // Claude Code owns the shift+tab cycle (it changed when auto mode arrived,
  // and bypass is only in it when the launch enabled it), so the client never
  // predicts where a press lands: the daemon presses, reads the mode back off
  // the pane, and publishes it. Until that lands the pill pulses: "switching"
  // is derived from the mode the request started on still being the live
  // mode, so it ends in the render the observed mode arrives, with a bounded
  // fallback for a press the daemon could not honour.
  const effectiveMode = managedSession?.permission_mode || "default";
  const { handleCycleMode, modeSwitching, handleEnableBypass } = usePermissionModeSwitch({ effectiveMode, conversation, effectiveIsOwner, convexConvId, convCommand });

  const forkSelectedIndex = useForkNavigationStore((s) => s.selectedIndex);

  useWatchEffect(() => {
    if (!conversation || !effectiveIsOwner || conversation.status !== "active") return;
    // Shift+Tab is also how a keyboard moves focus back. From any focused
    // field or control it does that; the composer takes the chord in its own
    // key handler. Here it is taken only while nothing holds focus and the
    // person's last click or key was in THIS pane, so a second mounted pane
    // never cycles too.
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target !== document.body) return;
      if (hasOpenModal()) return;
      if (!keyScopeHasFocus(containerRef.current?.closest<HTMLElement>("[data-cc-conversation]"))) return;
      e.preventDefault();
      handleCycleMode();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [conversation, effectiveIsOwner, handleCycleMode]);

  const messagesFromConv = conversation?.messages;
  const messages = useMemo<Message[]>(() => {
    if (!messagesFromConv) return EMPTY_MESSAGES;
    // Context-only import truncation notices are never user-facing. Rows synced by
    // older CLIs still carry them; drop here (some() guard keeps the common-case
    // array identity stable).
    const base = messagesFromConv.some(m => m.role === "user" && isContextOnlyUserMessage(m.content))
      ? messagesFromConv.filter(m => !(m.role === "user" && isContextOnlyUserMessage(m.content)))
      : messagesFromConv;
    // A real (JSONL) AskUserQuestion tool call carries full fidelity. During the
    // brief race before its tool_use is detected, the daemon may also emit a
    // synthetic `interactive-prompt-` scrape of the same on-screen menu — a
    // degraded duplicate that should be hidden. But that duplication only happens
    // when the two land within seconds of each other. TUI slash menus (/model,
    // /agents, …) are *only ever* synthetic and have no JSONL counterpart, so a
    // conversation-global "drop all synthetic polls" filter wrongly erases them.
    // Suppress a synthetic poll only when a real AUQ sits near it in time.
    const withoutProseTwins = dropScrapedProseTwins(base);

    const realAskTimes = withoutProseTwins
      .filter(m =>
        m.tool_calls?.some(tc => isAskTool(tc.name)) &&
        !m.message_uuid?.startsWith("interactive-prompt-")
      )
      .map(m => m.timestamp);
    if (realAskTimes.length === 0) return withoutProseTwins;
    const DUP_WINDOW_MS = 2 * 60_000;
    return withoutProseTwins.filter(m => {
      if (!m.message_uuid?.startsWith("interactive-prompt-")) return true;
      return !realAskTimes.some(rt => Math.abs(rt - m.timestamp) <= DUP_WINDOW_MS);
    });
  }, [messagesFromConv]);

  const messageAuthors = useMemo(
    () => messageAgentTypes(messages, conversation?.agent_type),
    [messages, conversation?.agent_type],
  );

  // Most clients redact thinking server-side now — only opencode (and
  // occasionally pi) still send real reasoning text. Only surface the
  // toggle/shortcut when this conversation actually has some, loaded window
  // included, so the menu doesn't carry a dead entry for everyone else.
  const hasAnyThinking = useMemo(
    () => messages.some(m => m.role === "assistant" && !!m.thinking && m.thinking.trim().length > 0),
    [messages]
  );

  const agentNameToChildMap = useMemo(() => {
    const entries = conversation?.agent_name_entries;
    if (Array.isArray(entries)) {
      const map: Record<string, string> = {};
      for (const [name, childId] of entries) {
        if (typeof name !== "string" || typeof childId !== "string") continue;
        map[name] = childId;
      }
      return map;
    }
    return conversation?.agent_name_map as Record<string, string> | undefined;
  }, [conversation?.agent_name_entries, conversation?.agent_name_map]);

  const addOptimisticFork = useInboxStore((s) => s.addOptimisticFork);
  const pruneOptimisticForks = useInboxStore((s) => s.pruneOptimisticForks);
  const preloadForkSessions = useInboxStore((s) => s.preloadForkSessions);

  const forkPointMap = useMemo(() => {
    const map: Record<string, Array<ForkChild>> = {};
    // Forks recorded against a message the timeline hides (a "No response
    // requested." stub) re-anchor to the nearest earlier message that renders
    // branch chips (user/assistant blocks) — chips render attached to their
    // anchor, so a hidden anchor would make the branch invisible everywhere.
    const reanchor: Record<string, string> = {};
    let lastVisibleUuid: string | undefined;
    for (const m of (conversation?.messages || []) as Message[]) {
      if (!m.message_uuid) continue;
      if (isHiddenStubMessage(m)) {
        if (lastVisibleUuid) reanchor[m.message_uuid] = lastVisibleUuid;
      } else if (canAnchorForkChips(m)) {
        lastVisibleUuid = m.message_uuid;
      }
    }
    // Each fork is stamped with the line it was forked from: children came off
    // this conversation, siblings off its parent. The chip row derives the
    // origin line's post-fork size from that stamp (BranchSelector).
    const thisId = conversation?._id?.toString();
    const parentId = conversation?.forked_from?.toString();
    const allForks: ForkChild[] = [
      ...(conversation?.fork_children || []).map((f) => ({ ...f, origin_id: thisId }) as ForkChild),
      ...(conversation?.fork_siblings || []).map((f) => ({ ...f, origin_id: parentId }) as ForkChild),
      ...optimisticForkChildren,
    ];
    const seen = new Set<string>();
    for (const fork of allForks) {
      if (seen.has(fork._id)) continue;
      seen.add(fork._id);
      if (fork.parent_message_uuid) {
        const anchor = reanchor[fork.parent_message_uuid] ?? fork.parent_message_uuid;
        if (!map[anchor]) map[anchor] = [];
        map[anchor].push(fork);
      }
    }
    return map;
  }, [conversation?._id, conversation?.forked_from, conversation?.fork_children, conversation?.fork_siblings, conversation?.messages, optimisticForkChildren]);

  useWatchEffect(() => {
    if (!conversation?.fork_children) return;
    const serverIds = new Set(conversation.fork_children.map(f => f._id));
    pruneOptimisticForks(serverIds);
  }, [conversation?.fork_children, pruneOptimisticForks]);

  // Branch chips are listed straight from the server fork metadata, independent of
  // the local cache. Seed every accessible branch (children, siblings, and the
  // parent) into the store the moment we have that metadata, so clicking any chip
  // is an instant local switch instead of a getConversation fetch-and-spin. The
  // server already filtered these to forks the viewer can open, so preloading can't
  // surface a private session. Gap-fill only — live rows are never downgraded.
  useWatchEffect(() => {
    if (conversation?.fork_children?.length) {
      preloadForkSessions(conversation.fork_children as ForkChild[], conversation._id?.toString());
    }
    if (conversation?.fork_siblings?.length) {
      preloadForkSessions(conversation.fork_siblings as ForkChild[], conversation.forked_from?.toString());
    }
    const ffd = conversation?.forked_from_details;
    if (ffd?.conversation_id && ffd.inbox_dismissed_at !== undefined) {
      // Pass the triage fields through: a stashed/dismissed parent must seed
      // as such, or it flashes into the inbox as an active card at boot.
      preloadForkSessions([{
        _id: ffd.conversation_id.toString(),
        title: ffd.title || "Parent session",
        inbox_dismissed_at: ffd.inbox_dismissed_at,
        inbox_stashed_at: ffd.inbox_stashed_at,
        inbox_killed_at: ffd.inbox_killed_at,
        inbox_pinned_at: ffd.inbox_pinned_at,
      }]);
    }
  }, [conversation?.fork_children, conversation?.fork_siblings, conversation?.forked_from_details, conversation?._id, conversation?.forked_from, preloadForkSessions]);

  const activeBranchId = conversation?.forked_from ? conversation._id.toString() : null;

  const handleStartShareSelection = useCallback((messageId: string) => {
    setShareSelectionMode(true);
    setSelectedMessageIds(new Set([messageId]));
  }, []);

  // Sharing messages by link is the owner's to do (the server refuses anyone
  // else), so the control exists only for them.
  const startShareSelection = isOwner && !guest ? handleStartShareSelection : undefined;

  const handleToggleMessageSelection = useCallback((messageId: string) => {
    setSelectedMessageIds(prev => {
      const next = new Set(prev);
      if (next.has(messageId)) {
        next.delete(messageId);
      } else {
        next.add(messageId);
      }
      return next;
    });
  }, []);

  const handleCancelShareSelection = useCallback(() => {
    setShareSelectionMode(false);
    setSelectedMessageIds(new Set());
    setShareIncludeConversation(false);
  }, []);

  const handleConfirmShare = useCallback(async (destination?: "chat") => {
    if (selectedMessageIds.size === 0) return;

    setIsCreatingShareLink(true);
    try {
      const sortedIds = Array.from(selectedMessageIds).sort((a, b) => {
        const msgA = messages.find(m => m._id === a);
        const msgB = messages.find(m => m._id === b);
        return (msgA?.timestamp || 0) - (msgB?.timestamp || 0);
      });

      const token = await generateShareLink({
        message_id: sortedIds[0] as Id<"messages">,
        context_before: 0,
        context_after: 0,
        message_ids: sortedIds as Id<"messages">[],
        include_conversation_link: shareIncludeConversation || undefined,
      });

      const url = `${shareOrigin()}/share/message/${token}`;
      if (destination === "chat") {
        openForwardToChat({
          url,
          label: selectedMessageIds.size > 1 ? "messages" : "message",
          previewTitle: conversation?.title,
          previewText: sortedIds.map((id) => messages.find((m) => m._id === id)?.content).filter(Boolean).join("\n\n"),
        });
      } else {
        await copyToClipboard(url);
        toast.success(shareIncludeConversation ? "Share link copied! The full conversation is now public via its link." : "Share link copied!");
      }
      setShareSelectionMode(false);
      setSelectedMessageIds(new Set());
      setShareIncludeConversation(false);
    } catch (err) {
      toast.error("Failed to create share link");
    } finally {
      setIsCreatingShareLink(false);
    }
  }, [selectedMessageIds, messages, generateShareLink, shareIncludeConversation, conversation?.title]);

  const toolCallChangeSelectionMap = useMemo(() => {
    const fileChanges = extractFileChanges(messages as any);
    const map: Record<string, ToolCallChangeSelection> = {};
    for (const change of fileChanges) {
      const key = change.toolCallId || change.id;
      const existing = map[key];
      if (!existing) {
        map[key] = {
          index: change.sequenceIndex,
          range: {
            start: change.sequenceIndex,
            end: change.sequenceIndex,
          },
        };
        continue;
      }
      existing.index = change.sequenceIndex;
      existing.range.end = change.sequenceIndex;
    }
    return map;
  }, [messages]);

  // Store-fed (hooks/useSyncPendingPermissions): the permission stack paints
  // from cached rows on the first frame; a resolved request leaves the store
  // (and disk) on the next push.
  const pendingPermissionsRaw = usePendingPermissions(
    conversation?._id && isConvexId(conversation._id) ? conversation._id : null,
    deferredQueriesEnabled,
    permissionRole === "proposer",
  );
  const pendingPermissions = pendingPermissionsRaw?.filter((p: any) => !PERMISSION_SKIP_TOOLS.has(p.tool_name));
  // A prompt takes the runner's composer's place until it is answered; a
  // teammate cannot answer it, so their composer stays (and they propose).
  const permissionsHoldComposer = !!(pendingPermissions && pendingPermissions.length > 0) && permissionRole !== "proposer";
  const hasAskUserQuestion = pendingPermissionsRaw?.some((p: any) => isAskTool(p.tool_name)) ?? false;
  // A `cast decide` ask renders as a card inside the pane: blocking owns the
  // pane, advisory docks above the composer (SessionDecisionCard). The queue
  // supplies a stepper — and, for a poll/permission card, the item itself.
  const decisionStepper = useContext(DecisionStepperContext);
  const pendingDecisions = usePendingDecisionItems(conversation?._id && isConvexId(conversation._id) ? conversation._id : null);
  const pendingDecision = pendingDecisions[0] ?? null;
  const decisionItem = pendingDecision ?? decisionStepper?.item ?? null;
  const forkSetSelectedIndex = useForkNavigationStore((s) => s.setSelectedIndex);
  // Branch map open-state. One surface: a command-palette-style popover anchored
  // above the message input. Ctrl+B / the header icon open it at the branch
  // tree (mapDrill = null); double-Esc opens it drilled into the current
  // branch's messages (mapDrill = current conversation id).
  const [treePopoverOpen, setTreePopoverOpen] = useState(false);
  const [mapDrill, setMapDrill] = useState<string | null>(null);

  const timelineRef = useRef<any[]>([]);
  // "Send and hide" outside the inbox queue (the conversation page, a stage
  // pane): the queue passes its own handler with its advance logic; here the
  // viewer's own session simply hides after the send. Guests and non-owners
  // can't triage, so they get no button.
  const sendAndStashConvId = conversation?._id;
  const sendAndStashFallback = useMemo(
    () => (isOwner && !guest && sendAndStashConvId ? () => stashAfterSend(sendAndStashConvId) : undefined),
    [isOwner, guest, sendAndStashConvId],
  );

  const isForkLoading = false;
  const [loadingBranchId, setLoadingBranchId] = useState<string | null>(null);


  // Pending messages: read directly so they ALWAYS render, regardless of what
  // setMessages/mergeMessages/buildCompositeTimeline do to the server message arrays.
  const pendingConvId = effectiveConversationId || conversation?._id || '';
  const pendingMsgs = useInboxStore((s) => s.pendingMessages[pendingConvId] ?? EMPTY_PENDING);
  // Server-side pending row — the SAME pending_messages rail a human web send uses. The local
  // optimistic queue above only exists in the browser that hit Send; this surfaces a queued
  // message to EVERY viewer, and to CLI-originated `cast send`s that no browser optimistically
  // rendered, so it shows as pending immediately (before the JSONL echo) instead of nothing.
  const serverPending = usePendingMessageStatus(isConvexId(pendingConvId) ? pendingConvId : null);
  // The session row's latest user message, painted while the transcript is
  // still on the way (lib/provisionalTranscript). Strings only, so the row's
  // heartbeat churn never re-renders this.
  const rowLastUser = useInboxStore((s) => s.sessions[pendingConvId]?.last_user_message ?? null);
  const rowStartedAt = useInboxStore((s) => s.sessions[pendingConvId]?.started_at ?? null);
  const rowHasPending = useInboxStore((s) => !!s.sessions[pendingConvId]?.has_pending);
  const firstSendOnItsWay = firstMessageOnItsWay(conversation && { message_count: conversation.message_count, has_pending: rowHasPending });
  const provisionalUserRow = useMemo(
    () => provisionalLastUserRow(pendingConvId, conversation ? {
      last_user_message: rowLastUser,
      message_count: conversation.message_count,
      started_at: rowStartedAt,
      has_pending: rowHasPending,
      fork_status: conversation.fork_status,
    } : null, messages.length),
    [pendingConvId, rowLastUser, rowStartedAt, rowHasPending, conversation?.message_count, conversation?.fork_status, messages.length, !!conversation],
  );
  // Slack-style "New" divider anchor: "seen up to" advances only when you leave
  // a session, so it holds steady for the whole visit. Everything strictly after
  // it arrived while you were away.
  const unreadAnchorAt = useInboxStore((s) => s._seenUpToAt[pendingConvId] ?? 0);
  // The server-backed read mark, which is a different thing from the divider
  // above: the divider is where THIS device stopped reading, the ack is what
  // clears the card's unread dot on every device. Presence-gated inside.
  useAckActiveConversation(pendingConvId);
  // Upper bound for the "New" divider — the moment you last focused this
  // session (re-stamped on every entry, including window-focus). Messages newer
  // than this arrived while you were here watching and must not be split off.
  const enteredAt = useInboxStore((s) => s._lastViewedAt[pendingConvId] ?? 0);

  // Commits and pull requests linked to this session but made outside the
  // transcript: a push the webhook matched to it, a commit the daemon
  // published from its checkout, a PR opened from a terminal on its branch.
  // The ones a shell call here produced already render on that call, so they
  // are left out; what remains earns a card of its own in the timeline.
  const gitLinkConversationId = conversation?._id ? String(conversation._id) : undefined;
  useSyncConversationCommits(gitLinkConversationId);
  useSyncConversationPullRequests(gitLinkConversationId);
  useSyncConversationPullRequestLinks(guest ? undefined : gitLinkConversationId);
  const linkedCommits = useConversationCommits(gitLinkConversationId);
  const linkedPullRequests = useConversationPullRequests(gitLinkConversationId);
  const transcriptOutcomes = useMemo(() => transcriptGitOutcomes(messages as any), [messages]);
  const outsideCommits = useMemo(
    () => linkedCommits.filter((c: any) => typeof c.sha === "string" && !madeInTranscript(c.sha, transcriptOutcomes.commitShas)),
    [linkedCommits, transcriptOutcomes],
  );
  const outsidePullRequests = useMemo(
    () => linkedPullRequests.filter((p: any) => !transcriptOutcomes.prRefs.has(`${p.repository}#${p.number}`)),
    [linkedPullRequests, transcriptOutcomes],
  );
  const allCommits = useMemo(() => (outsideCommits.length ? [...commits, ...outsideCommits] : commits), [commits, outsideCommits]);
  const allPullRequests = useMemo(() => (outsidePullRequests.length ? [...pullRequests, ...outsidePullRequests] : pullRequests), [pullRequests, outsidePullRequests]);

  const messageTimeline: TimelineItem[] = useMemo(() => {
    const base = buildCompositeTimeline(
      messages,
      allCommits,
      allPullRequests,
      conversationExternalEvents,
      { hasMoreAbove, hasMoreBelow },
    ) as TimelineItem[];
    // An ordinary read has nothing to merge. Avoid normalizing every loaded
    // user message just to discover that both pending sources are empty.
    if (pendingMsgs.length === 0 && !serverPending && !provisionalUserRow) return base;
    // Guaranteed render: append any pending messages not already in the timeline.
    // This is the ONLY merge point — the store never mixes pending into messages[].
    const seen = new Set<string>();
    const seenContent = new Map<string, number>();
    const said = (content: string, at: number) => {
      const norm = normalizePendingContent(content);
      seenContent.set(norm, Math.max(seenContent.get(norm) ?? -Infinity, at));
    };
    let newestServerTs = 0;
    for (const item of base) {
      if (item.type === 'message') {
        const m = item.data as any;
        seen.add(m._id);
        if (m.client_id) seen.add(m.client_id);
        if (echoesByWords(m)) said(m.content, m.timestamp);
        if (!m._isOptimistic && !m._isQueued && !m._isFailed && m.timestamp > newestServerTs) newestServerTs = m.timestamp;
      }
    }
    const toAdd: any[] = pendingMsgs.filter((m: any) => {
      if (seen.has(m._id) || (m._clientId && seen.has(m._clientId))) return false;
      // Slash commands: the daemon can't always carry a client_id across the pending
      // "/cmd args" → synced tag-form echo, so also drop a pending command whose canonical
      // content already rendered as a synced message (prevents the command showing twice).
      if (m.role === 'user' && m.content) {
        const norm = normalizePendingContent(m.content);
        if (norm.startsWith('/') && (seenContent.get(norm) ?? -Infinity) >= m.timestamp - ECHO_SKEW_MS) return false;
      }
      return true;
    });
    for (const m of toAdd) if (m.content) said(m.content, m.timestamp);
    // Server-side pending rows: every waiting message, whichever device or CLI sent it
    // (serverPendingBubbles).
    toAdd.push(...serverPendingBubbles(serverPending, { seen, seenContent, local: toAdd, newestServerTs, atLiveTail: !hasMoreBelow, normalize: normalizePendingContent }));
    // Nothing of this transcript is in the window yet (a send made from another
    // window, or an evicted cache): the row's last message paints now.
    if (toAdd.length === 0 && provisionalUserRow && !base.some((item) => item.type === 'message')) toAdd.push(provisionalUserRow);
    return mergeTimelineMessages(base as Parameters<typeof mergeTimelineMessages>[0], toAdd) as TimelineItem[];
  }, [messages, allCommits, allPullRequests, conversationExternalEvents, pendingMsgs, serverPending, pendingConvId, hasMoreAbove, hasMoreBelow, provisionalUserRow]);
  // Nothing of the transcript is loaded, yet something stands in for it (the
  // row's last message, a pending send) and the row counts more: say the rest
  // is on the way.
  const provisionalLoading = messages.length === 0 && (conversation?.message_count ?? 0) > 1
    && messageTimeline.some((item) => item.type === 'message');
  // Live replies: the reply Claude Code is writing gets a row of its own, drawn
  // by ReplyStreamTail as the assistant text row it will become, in the place
  // its message will sort (by when it began: after what came before it, ahead
  // of what the person sent while it was being written). The row exists while
  // the reply is open and fresh (useReplyStreamSlot), so the feed's item count
  // changes when a reply opens, lands or goes stale, never on a push.
  // Drawn only when the rows on screen are the store's live tail, which the
  // hand-off reads, and in the feeds that draw every reply as its own row:
  // compact folds a turn to its last reply and clean shows only what the
  // agent said or its latest reply, so a partial reply there would draw beside
  // the row it replaces. Story and summary have no feed rows.
  const replyStreamDrawable = liveTail && !hasMoreBelow && !!convexConvId && !foldWorkingTurns && !foldTurns && density !== "story" && density !== "summary";
  const replyStream = useReplyStreamSlot(convexConvId, replyStreamDrawable);
  // The semantic readers (turn folding, the composer's waiting state) read
  // messageTimeline; everything indexed like the feed reads this.
  const timeline: TimelineItem[] = useMemo(() => {
    if (!replyStream) return messageTimeline;
    const item: TimelineItem = { type: 'reply_stream', data: { _id: replyStream.key, messageId: replyStream.messageId }, timestamp: replyStream.startedAt };
    const at = messageTimeline.findIndex((it) => it.timestamp > replyStream.startedAt);
    return at === -1 ? [...messageTimeline, item] : [...messageTimeline.slice(0, at), item, ...messageTimeline.slice(at)];
  }, [messageTimeline, replyStream]);
  // The message that replaces a reply drawn while it was written takes over
  // that row's key (rowKeys), so the virtualizer keeps the row, its measured
  // height and its place: the hand-off moves nothing and slides nothing in.
  // message _id → the reply row's key, for this conversation's visit.
  const replyStreamHandoffKeysRef = useRef<{ conv: string | undefined; keys: Map<string, string> }>({ conv: undefined, keys: new Map() });
  if (replyStreamHandoffKeysRef.current.conv !== convexConvId) replyStreamHandoffKeysRef.current = { conv: convexConvId, keys: new Map() };
  // The reply last drawn here, until a message takes its row.
  // A reply that left by going stale, or a switch away, leaves no row to take.
  const lastReplyStreamRef = useRef<{ conv: string; messageId: string } | null>(null);
  if (replyStream && convexConvId) lastReplyStreamRef.current = { conv: convexConvId, messageId: replyStream.messageId };
  else if (lastReplyStreamRef.current) {
    const last = lastReplyStreamRef.current;
    const st = useInboxStore.getState();
    const row = st.replyStreams[last.conv];
    if (last.conv !== convexConvId || !row || row.message_id !== last.messageId || !replyStreamHandedOff(row, st.messages[last.conv])) lastReplyStreamRef.current = null;
  }
  timelineRef.current = timeline;
  scrollCtxRef.current = { messageCount: conversation?.message_count || messages.length, messagesLen: messages.length, timelineLen: timeline.length, loadedStartIndex: conversation?.loaded_start_index ?? 0 };

  // Index of the first timeline item that arrived while you were away — newer
  // than your last leave (`unreadAnchorAt`) but no newer than your last focus
  // (`enteredAt`). The "New" divider renders above this row; -1 = nothing new
  // (first-ever visit, or everything unseen actually arrived live this visit).
  const firstUnseenIndex = useMemo(
    () => computeNewDividerIndex(timeline, unreadAnchorAt, enteredAt, (item) => {
      if (item.type !== 'message') return false;
      const m = item.data as Message;
      if (m.role !== 'user') return false;
      const me = (currentUser as any)?._id;
      if (!me) return false;
      return resolveMsgSender(m, directUserOf((m.content ?? "").trim())?.from).key === String(me);
    }),
    [timeline, unreadAnchorAt, enteredAt, currentUser, resolveMsgSender],
  );
  // Handoff markers, drawn the same way: each transfer sits above the first
  // row at or after the moment it happened, with the assigner's note under
  // the rule. A session handed over after its last message (the usual case:
  // a finished thread passed on) anchors below the final row instead — index
  // timeline.length. Every viewer sees every handoff; the assignee's own
  // "Got it" strip is the header banner.
  const ownersApi = useOwnersFromStore(pendingConvId);
  // The owners model's read (session_owners): fed while open.
  useSyncSessionOwners(pendingConvId);
  useSyncOpenSessionLiveness(pendingConvId);
  // The owners menu as a sheet, from the session menu on a narrow header.
  const [ownersSheetOpen, setOwnersSheetOpen] = useState(false);
  const handoffMeId = ownersApi.currentUser?._id?.toString?.();
  const handoffsByIndex = useMemo(() => {
    const byIndex = new Map<number, HandoffInfo[]>();
    if (timeline.length === 0) return byIndex;
    for (const h of ownersApi.handoffs) {
      const idx = timeline.findIndex((it) => it.timestamp >= h.at);
      const at = idx === -1 ? timeline.length : idx;
      byIndex.set(at, [...(byIndex.get(at) ?? []), h]);
    }
    return byIndex;
  }, [timeline, ownersApi.handoffs]);
  const stopped = useStoppedHereRule(guest ? undefined : convexConvId, timeline, !!hasMoreAbove, handoffsByIndex, handoffMeId);

  const populateInputRef = useRef<((text: string, opts?: { append?: boolean }) => void) | null>(null);
  // `/goal` in the composer (shared/contracts/sessionGoal parseGoalCommand):
  // setting or resuming opens the consequential review, and the typed text
  // stays in the composer until the person confirms; pause, clear and show
  // act at once.
  const clearComposerRef = useRef<(() => void) | null>(null);
  const [goalReview, setGoalReview] = useState<{ objective: string; resume: boolean } | null>(null);
  const goalConversationId = conversation?._id ? String(conversation._id) : "";
  const handleGoalCommand = useCallback((text: string): boolean => {
    const cmd = parseGoalCommand(text);
    if (!cmd || !goalConversationId) return false;
    const st = useInboxStore.getState();
    const goal = sessionGoalOf(st.sessionGoals, goalConversationId);
    const live = goal && goal.status !== "cleared" ? goal : null;
    if (cmd.op === "set") {
      const problem = goalObjectiveProblem(cmd.objective);
      if (problem) toast(problem);
      else setGoalReview({ objective: cmd.objective, resume: false });
      return true;
    }
    if (cmd.op === "resume") {
      if (live && goalCanResume(live)) setGoalReview({ objective: live.objective, resume: true });
      else toast(live ? `The goal is ${live.status === "done" ? "met" : "running"}` : "No goal on this session");
      return true;
    }
    if (!live) toast("No goal on this session");
    else if (cmd.op === "show") toast(`Goal ${live.status === "active" ? "running" : live.status === "done" ? "met" : live.status}, round ${live.rounds}/${live.max_rounds}`, { description: live.reason || live.objective });
    else if (cmd.op === "pause") {
      if (goalCanPause(live)) st.pauseSessionGoal(goalConversationId);
      else toast(`The goal is ${live.status}`);
    } else if (cmd.op === "clear") st.clearSessionGoal(goalConversationId);
    clearComposerRef.current?.();
    return true;
  }, [goalConversationId]);
  const confirmGoal = useCallback(() => {
    const review = goalReview;
    setGoalReview(null);
    if (!review || !goalConversationId) return;
    const st = useInboxStore.getState();
    if (review.resume) st.resumeSessionGoal(goalConversationId);
    else st.setSessionGoal(goalConversationId, review.objective, `goal-${goalConversationId}-${Date.now().toString(36)}`);
    clearComposerRef.current?.();
  }, [goalReview, goalConversationId]);
  const { handleForkFromMessage, forkHandler, handleForkFromBranch, handleForkReply, forkTailHandler } = useForkActions({ injectSession, conversation, addOptimisticFork, currentUser, hasMoreAbove, convCommand, timelineRef, populateInputRef, addOptimisticMsg, sendInlineMessage });
  // Bridge for the quote/comment review UI: lets MessageReview, the selection
  // toolbar, and the review bar push text into the composer without prop-drilling.
  const { dropFilesRef, isDragging, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useConversationFileDrop({ anyFile: true });

  // Rewind/fork navigator reads the same cached list (populated by
  // useConversationMessages), gated to owners of an active session since
  // rewinding only applies there.
  const cachedUserMessages = useInboxStore(
    (s) => (conversation?._id ? s.userMessages[conversation._id] : undefined)
  );
  // Escape in an empty composer interrupts the agent. Every press on an owned,
  // active conversation is forwarded and paints the "user interrupted" line at
  // once (convCommand's optimistic branch). The web does NOT judge whether the
  // agent is mid-turn: its live status is a windowed overlay that goes stale,
  // and a press dropped on a stale "idle" never reached the agent at all. The
  // daemon holds the facts and decides (cli/src/escapeInterrupt.ts); the press
  // time rides along so an Escape aimed at the previous turn cannot cancel the
  // one a queued message started after the press (the 2026-08-28 race).
  const sendEscape = useSessionEscape(convexConvId, { active: conversation?.status === "active", isOwner: effectiveIsOwner });
  const handleSendEscape = useCallback(() => {
    if (!sendEscape()) return;
    setUserScrolled(false);
    requestAnimationFrame(() => scrollToBottomFnRef.current());
  }, [sendEscape, setUserScrolled]);

  const sentRouter = useRouter();
  const handleMessageSent = useCallback(() => {
    // A send that starts a new project opens the project's page.
    const projectKey = conversation?._id ? newProjectStartedBy(conversation._id) : null;
    if (projectKey) sentRouter.push(newProjectHref(projectKey));
    setUserScrolled(false);
    requestAnimationFrame(() => scrollToBottomFnRef.current());
  }, [setUserScrolled, conversation?._id, sentRouter]);

  // Double-Esc opens the unified branch map drilled straight into the current
  // branch's messages (the old standalone navigator is retired into the map).
  const mapClosedAtRef = useRef(0);
  const closeMap = useCallback(() => {
    mapClosedAtRef.current = Date.now();
    setTreePopoverOpen(false);
  }, []);
  // The map belongs to the session it was opened on: moving to another
  // session closes it, or it would sit over that one listing the last
  // session's messages.
  useWatchEffect(() => { setTreePopoverOpen(false); }, [stableConvKey]);
  const handleOpenNavigator = useCallback(() => {
    if (!isOwner || !conversation?._id) return;
    // Escape pressed again and again to get out closes the map on the first
    // press; the presses after it are still leaving, never a new double press
    // that opens it again.
    if (Date.now() - mapClosedAtRef.current < 600) return;
    // Always open — even a disconnected/finished session or one with no user
    // messages yet drills into its (possibly empty) message list. The drilled
    // view fetches its own messages, so it doesn't depend on session status.
    setMapDrill(conversation._id.toString());
    setTreePopoverOpen(true);
  }, [isOwner, conversation?._id]);

  // Branch map rewind (Enter in the drilled current-branch messages): fork at
  // that point and rewind the live session.
  const handleRewindCurrent = useCallback((messageUuid: string, indexFromEnd: number) => {
    if (!conversation) return;
    handleForkFromMessage(messageUuid);
    if (effectiveIsOwner && conversation.status === "active" && convexConvId) {
      void convCommand(convexConvId, "rewindSession", { steps_back: indexFromEnd + 1 }).catch((err) => {
        if (isParkedDispatchError(err)) return;
        toastWriteError(err, "Failed to rewind session");
      });
    }
  }, [handleForkFromMessage, conversation, effectiveIsOwner, convCommand, convexConvId]);
  const { userMsgKindMap, turnAggregates, cleanRows, awaitingReplyTo, commandExpansionMap, hiddenRows, nudgeRuns, passRuns, isThinking: tailIsThinking, isWaitingForResponse } = useTimelineTurns({ messages, conversation, hasMoreAbove, timeline: messageTimeline, messageAuthors, hasMoreBelow, foldWorkingTurns });
  // A turn that is over leaves its last message in place for good: the process stopped, or the
  // settle check read the session as stalled and no running status has replaced that since.
  const processStopped = managedSession?.agent_status === "stopped";
  const stalled = useInboxStore((s) => !!(conversation?._id && s.sessions[conversation._id]?.settle_ask?.stalled));
  const turnOver = processStopped || (stalled && !isActiveAgentStatus(managedSession?.agent_status as LiveAgentStatus | undefined));
  const isThinking = tailIsThinking && !turnOver;
  const { getPreviousNonToolResultMessage, nextMessage, retryFold, isRecoveryContinue, drawsNothing, gitRuns } = useRowVisibility({
    timeline, agentType: conversation?.agent_type, userMsgKindMap, turnAggregates, cleanRows, hiddenRows, nudgeRuns, passRuns, foldWorkingTurns, feedDensity, foldTurns, expandedGroups, showThinking, runLoaded: !!workflowRun,
  });
  // How a jump finds the row that stands for a folded message (jumpRowForMessage).
  const jumpAggregates = useMemo(() => ({ ...turnAggregates, nudgeHeadOf: nudgeRuns.headOf, passRuns }), [turnAggregates, nudgeRuns, passRuns]);
  // The fork chips' origin line: named by its next prompt after the fork point
  // and sized by its messages since, or, in a clean thread, by what that
  // thread draws there (cleanMainLines).
  const mainLineByAnchor = useMemo((): Record<string, MainLine> => {
    const previews = conversation?.main_divergent_previews_by_fork ?? {};
    if (!cleanRows) return Object.fromEntries(Object.entries(previews).map(([uuid, preview]) => [uuid, { preview }]));
    return cleanMainLines({ timeline: messageTimeline, anchors: Object.keys(forkPointMap), rows: cleanRows, userKindOf: (id) => userMsgKindMap.get(id), complete: !hasMoreBelow });
  }, [conversation?.main_divergent_previews_by_fork, cleanRows, messageTimeline, forkPointMap, userMsgKindMap, hasMoreBelow]);
  const { sessionSkills, sessionFilePaths, mentionItemsRef, handleMentionQuery } = useSessionMentions({ conversation, managedSession });
  // The owner composer runs /goal itself, so it offers it beside the agent's commands.
  const composerSkills = useMemo(() => [GOAL_COMMAND, ...(sessionSkills ?? []).filter((k) => k.name !== GOAL_COMMAND.name)], [sessionSkills]);
  const { serverUserMessages, stickyEligibleServerIds, stickyUserMsgIndices, navigatorTimelineIndices, timelineMessageIds, loadedMessageIds } = useNavigatorIndex({ cachedUserMessages, messages, timeline, userMsgKindMap });

  const [activeStickyMsg, setActiveStickyMsgRaw] = useState<{ index: number; content: string; id: string; fromUserId?: string } | null>(null);
  const [navigatorCurrentId, setNavigatorCurrentId] = useState<string | null>(null);
  const setActiveStickyMsg = useCallback((val: { index: number; content: string; id: string; fromUserId?: string } | null) => {
    setActiveStickyMsgRaw(prev => {
      if (prev === val) return prev;
      if (prev === null || val === null) return val;
      if (prev.index === val.index && prev.id === val.id && prev.content === val.content) return prev;
      return val;
    });
  }, []);

  const stickyMessageId = activeStickyMsg?.id;
  const stickyImages = useMemo(() => {
    if (!stickyMessageId) return undefined;
    return messages.find(message => message._id === stickyMessageId)?.images
      ?? serverUserMessages?.find(message => message._id === stickyMessageId)?.images;
  }, [stickyMessageId, messages, serverUserMessages]);

  // Collapse and re-measure clamping whenever the sticky switches to a different message.
  useWatchEffect(() => {
    setStickyExpanded(false);
  }, [activeStickyMsg?.id]);
  // Read in the next frame, where the browser lays the page out anyway: read
  // here, right after the commit that swapped the text, it forced one more.
  useWatchEffect(() => {
    const frame = requestAnimationFrame(() => {
      const el = stickyTextRef.current;
      setStickyClamped(el ? el.scrollHeight > el.clientHeight + 1 : false);
    });
    return () => cancelAnimationFrame(frame);
  }, [activeStickyMsg?.id, activeStickyMsg?.content, stickyMsgVisible, stickyExpanded]);

  // Track the sticky prompt card's height (stickyHeightRef, read by the sticky
  // scroll check and by the render's insets, which must never read layout)
  // and publish it as --conv-sticky-h on the header, for overlays anchored
  // under it, and on the feed, for what sticks to the feed's top (a decision
  // review's tabs). Imperative write: no re-render on resize.
  useWatchEffect(() => {
    const publish = (h: number) => {
      for (const at of [headerRef.current, containerRef.current]) at?.style.setProperty("--conv-sticky-h", `${h}px`);
    };
    const el = stickyElRef.current;
    if (!stickyMsgVisible || !el) { publish(0); return; }
    // From the observer's entries alone: its first one arrives after this
    // frame's layout and before its paint, so the height costs no forced read.
    const ro = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1]?.borderBoxSize?.[0];
      const h = Math.round(box ? box.blockSize : el.offsetHeight);
      stickyHeightRef.current = h;
      publish(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [stickyMsgVisible, activeStickyMsg?.id]);

  useWatchEffect(() => {
    const currentIds = new Set(timeline.map(item => {
      if (item.type === 'message') return (item.data as Message)._id;
      if (item.type === 'commit') return `commit-${(item.data as any).sha || (item.data as any)._id}`;
      // The same ids the row renderer checks against (itemId in the feed below).
      if (item.type === 'external_event') return `event-${(item.data as any)._id}`;
      if (item.type === 'reply_stream') return item.data._id;
      return `pr-${(item.data as any)._id}`;
    }));

    // Suppress animation during initial hydration — IDB delivers cached messages first,
    // then Convex syncs the latest. Without this window, the Convex delta would
    // trigger slide-in animations for messages that aren't actually new.
    const isSettling = Date.now() - mountTimeRef.current < 1500;

    if (knownItemIdsRef.current.size > 0 && !isPaginatingRef.current && !isSettling) {
      const fresh = new Set<string>();
      for (const id of currentIds) {
        if (!knownItemIdsRef.current.has(id)) {
          if (isConvexId(id)) {
            const item = timeline.find(i => {
              if (i.type === 'message') return (i.data as Message)._id === id;
              if (i.type === 'commit') return `commit-${(i.data as any).sha || (i.data as any)._id}` === id;
              return `pr-${(i.data as any)._id}` === id;
            });
            if (item?.type === 'message' && (item.data as Message).role === 'user') continue;
            // A reply drawn while it was written keeps its row (rowKeys), and
            // slid in when that row first appeared.
            if (replyStreamHandoffKeysRef.current.keys.has(id)) continue;
          }
          fresh.add(id);
        }
      }
      if (fresh.size > 0 && fresh.size <= 20) {
        newItemIdsRef.current = fresh;
        knownItemIdsRef.current = currentIds;
        const timer = setTimeout(() => { newItemIdsRef.current = new Set(); }, 400);
        return () => clearTimeout(timer);
      }
    }

    knownItemIdsRef.current = currentIds;
  }, [timeline]);

  // Ref of loaded message IDs for fast membership checks during navigation.
  const loadedIdsRef = useRef<Set<string>>(new Set());
  loadedIdsRef.current = useMemo(() => new Set(messages.map((m: Message) => m._id)), [messages]);
  const matchInstancesRef = useRef(matchInstances);
  matchInstancesRef.current = matchInstances;
  const currentMatchIndexRef = useRef(currentMatchIndex);
  currentMatchIndexRef.current = currentMatchIndex;

  const [activationTick, setActivationTick] = useState(0);
  const navigateToHit = useCallback((index: number, dir: 1 | -1, instances: MatchInstance[]) => {
    const target = instances[index];
    if (!target) return;
    setCurrentMatchIndex(index);
    pendingHitRef.current = { ...target, dir, startedAt: Date.now(), jumped: false, skipped: 0 };
    setActivationTick((t) => t + 1);
  }, []);
  const goToNextMatch = useCallback(() => {
    if (matchInstances.length === 0) return;
    navigateToHit(stepIndex(currentMatchIndex, 1, matchInstances.length), 1, matchInstances);
  }, [matchInstances, currentMatchIndex, navigateToHit]);
  const goToPrevMatch = useCallback(() => {
    if (matchInstances.length === 0) return;
    navigateToHit(stepIndex(currentMatchIndex, -1, matchInstances.length), -1, matchInstances);
  }, [matchInstances, currentMatchIndex, navigateToHit]);

  // Every hit across the whole conversation, one bounded server page at a
  // time (messages.findAllMessagesByContent), so a match outside the loaded
  // window still counts. A one-shot walk, not a live subscription: a live
  // query over a long transcript re-ran the full scan on every new message
  // and yanked the counter back to hit 1 each time. The first page that
  // carries a hit shows it at once; later pages only grow the counter.
  const cleanedHighlight = highlightQuery?.trim();
  const searchGenRef = useRef(0);
  useWatchEffect(() => {
    const gen = ++searchGenRef.current;
    pendingHitRef.current = null;
    setActiveHit(null);
    setMatchInstances(EMPTY_MATCH_INSTANCES);
    setCurrentMatchIndex(0);
    if (!convexConvId || !cleanedHighlight) {
      setSearchStatus("idle");
      return;
    }
    setSearchStatus("searching");
    let shown = false;
    walkSearchPages(
      (after) => convex.query(api.messages.findAllMessagesByContent, {
        conversation_id: convexConvId,
        search_term: cleanedHighlight,
        after_ts: after,
        ...shareTokenArg(convexConvId),
      }),
      (all, done) => {
        const instances = instancesFromMatches(all);
        setMatchInstances(instances);
        if (done) setSearchStatus("done");
        if (!shown && instances.length > 0) {
          shown = true;
          navigateToHit(0, 1, instances);
        }
      },
      () => gen !== searchGenRef.current,
    ).catch((err: unknown) => {
      if (gen !== searchGenRef.current) return;
      console.warn("[ConversationView] conversation search failed", { conversationId: convexConvId, err });
      setSearchStatus("error");
    });
  }, [convexConvId, cleanedHighlight]);

  const jumpToStoryMessage = useCallback((messageId: string, timestamp: number) => {
    setDensity("full");
    setHighlightedMessageId(messageId);
    let jumped = false;
    const attempt = (tries: number) => {
      const el = containerRef.current?.querySelector(`#msg-${CSS.escape(messageId)}`);
      if (el) { el.scrollIntoView({ block: "center" }); return; }
      if (!jumped && tries >= 2 && !loadedIdsRef.current.has(messageId) && onJumpToTimestamp) {
        jumped = true;
        onJumpToTimestamp(timestamp);
      }
      if (tries < 16) setTimeout(() => attempt(tries + 1), 150);
    };
    setTimeout(() => attempt(0), 60);
  }, [onJumpToTimestamp, setDensity]);

  const handleCopyAll = () => {
    if (!convexConvId) {
      toast.error("No messages to copy");
      return;
    }

    const loadFormatted = async (): Promise<string> => {
      const allMessages: any[] = [];
      let cursor: string | null = null;
      // Safety cap: stop after ~100k messages so a corrupt cursor can't infinite-loop.
      for (let i = 0; i < 500; i++) {
        const result: any = await convex.query(api.conversations.copyAllMessages, {
          conversation_id: convexConvId,
          paginationOpts: { numItems: 200, cursor },
          ...shareTokenArg(convexConvId),
        });
        if (!result) break;
        if (result.page?.length) allMessages.push(...result.page);
        if (result.isDone) break;
        cursor = result.continueCursor;
      }
      return allMessages
        .filter((msg: any) => msg.role !== "system" && msg.subtype !== "compact_boundary")
        .map((msg: any) => {
          const ts = new Date(msg.timestamp).toLocaleString();
          const label = msg.role === "user" ? "User" : "Assistant";
          const text = formatMessagePartsForCopy(msg.content, msg.tool_calls, msg.tool_results);
          if (!text) return null;
          return `[${ts}] ${label}:\n${text}\n`;
        })
        .filter(Boolean)
        .join("\n");
    };

    toast.info("Loading all messages...");

    // Pagination requires multiple awaits, which lose transient user activation
    // and cause both execCommand("copy") and navigator.clipboard.writeText to
    // fail. ClipboardItem with a Promise is the one clipboard API that keeps
    // the write bound to the original gesture across async work.
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      const item = new ClipboardItem({
        "text/plain": loadFormatted().then((text) => {
          if (!text) throw new Error("empty");
          return new Blob([text], { type: "text/plain" });
        }),
      });
      navigator.clipboard
        .write([item])
        .then(() => toast.success("Conversation copied to clipboard"))
        .catch((err: unknown) => {
          if (err instanceof Error && err.message === "empty") {
            toast.error("No messages to copy");
          } else {
            toast.error("Failed to copy to clipboard");
          }
        });
      return;
    }

    loadFormatted()
      .then((text) => {
        if (!text) {
          toast.error("No messages to copy");
          return;
        }
        return copyToClipboard(text).then(() =>
          toast.success("Conversation copied to clipboard"),
        );
      })
      .catch(() => toast.error("Failed to copy to clipboard"));
  };

  const buildResumeCommand = useCallback((targetAgent: "claude" | "codex"): string | null => {
    if (!conversation) return null;
    const projectDir = conversation.project_path || conversation.git_root;
    const cdPrefix = projectDir ? `cd ${projectDir} && ` : "";
    const sourceAgent = conversation.agent_type === "codex" ? "codex" : "claude";
    if (targetAgent === sourceAgent && targetAgent === "codex") {
      const codexId = managedSession?.session_id || conversation.session_id;
      if (!codexId) return null;
      return `${cdPrefix}codex resume ${codexId}`;
    }
    const resumeId = conversation.short_id || managedSession?.session_id || conversation.session_id;
    if (!resumeId) return null;
    return `${cdPrefix}cast resume ${resumeId}${targetAgent !== sourceAgent ? ` --as ${targetAgent}` : ""}`;
  }, [conversation?.short_id, managedSession?.session_id, conversation?.session_id, conversation?.agent_type, conversation?.project_path, conversation?.git_root]);

  const handleCopyResumeCommand = useCallback(async (targetAgent: "claude" | "codex") => {
    try {
      const cmd = buildResumeCommand(targetAgent);
      if (!cmd) {
        toast.error("No session to resume");
        return;
      }
      await copyToClipboard(cmd);
      toast.success(`Resume command copied (${targetAgent})`);
    } catch {
      toast.error("Failed to copy");
    }
  }, [buildResumeCommand]);

  // Extract usage from loaded messages (local)
  const latestUsage = useMemo(() => {
    if (!messages || messages.length === 0) return undefined;
    return latestUsageOf(messages as any);
  }, [messages]);

  // Tool/task stats live in ConversationTaskProgress / ...MenuItem so this
  // monolith does not re-render when a streaming TodoWrite updates the store.
  // (See useConversationTaskStats.)

  // Key a message row by its STABLE client id (present on both the optimistic
  // copy as `_clientId` and the server echo as `client_id`, equal by
  // construction) so the pending→synced handoff reuses the SAME DOM node
  // instead of unmounting the optimistic row and mounting a fresh server row.
  // The `_id` flips at that handoff (clientId → Convex id); keying on it makes
  // the virtualizer destroy+recreate+re-measure the row — a one-frame blank
  // that, in a brand-new session where this is the only row, reads as the
  // message disappearing for a beat before it "syncs in".
  // uniqueRowKeys then de-collides the full set: synced data CAN carry the same
  // client_id on two messages (a delivery ack once stamped it on the harness's
  // boot <task-notification> turn AND on the real echo), and rows sharing a key
  // garble the virtualizer — overlapping ghost copies accreting on re-renders.
  const knownMessageIdsRef = useRef<Set<string>>(new Set());
  // The row a message has just taken from a reply, held from scroll
  // adjustment until its first re-measure settles: the message can be taller
  // than the last push (its closing paragraph), and a reader scrolled up
  // inside it must not be moved (the hold itself is installed below).
  const replyStreamTakenRef = useRef<{ key: string; until: number } | null>(null);
  const rowKeys = useMemo(() => {
    const handoffKeys = replyStreamHandoffKeysRef.current.keys;
    // The reply drawn here last has left the feed: the message that arrived
    // with it leaving and hands it off (the oldest such) takes its row's key.
    const last = lastReplyStreamRef.current;
    const stream = last && !timeline.some((it) => it.type === 'reply_stream') ? useInboxStore.getState().replyStreams[last.conv] : undefined;
    if (last && stream && stream.message_id === last.messageId) {
      const known = knownMessageIdsRef.current;
      const taker = timeline.find((it) => it.type === 'message' && (it.data as Message).role === 'assistant' && !known.has((it.data as Message)._id) && replyStreamHandedOff(stream, [it.data as Message]));
      if (taker) {
        handoffKeys.set((taker.data as Message)._id, replyStreamRowKey(last.messageId));
        replyStreamTakenRef.current = { key: replyStreamRowKey(last.messageId), until: Date.now() + 800 };
        lastReplyStreamRef.current = null;
      }
    }
    knownMessageIdsRef.current = new Set(timeline.flatMap((it) => (it.type === 'message' ? [(it.data as Message)._id] : [])));
    return uniqueRowKeys(timeline.map((item) => {
      if (item.type === 'message') return handoffKeys.get((item.data as Message)._id) ?? messageRowKey(item.data as Message);
      if (item.type === 'commit') return `commit-${(item.data as any).sha || (item.data as any)._id}`;
      if (item.type === 'external_event') return `event-${(item.data as any)._id}`;
      if (item.type === 'reply_stream') return item.data._id;
      return `pr-${(item.data as any)._id}`;
    }));
  }, [timeline]);
  const getItemKey = useCallback((index: number) => rowKeys[index] ?? index, [rowKeys]);

  // Height-cache discriminator. In compact and condensed a row's height depends
  // on its disclosure state (compact: card vs full turn; condensed: the owner
  // row grows by its opened tool group), so the key must flip with that —
  // otherwise a toggled row reads a stale cached height and the virtualizer
  // mis-lays the list. The Modern style draws every row at other heights (its
  // type, its rows, whole images), so its heights are cached apart: switching
  // styles never reuses the other style's measurements.
  const rowDensityKey = useCallback((index: number): string => {
    const base = `${foldWorkingTurns ? `${feedDensity}:fold` : feedDensity}${modernStyle ? ":m" : ""}`;
    const item = timeline[index];
    if (item && isGitItem(item)) {
      const id = item.data._id;
      const drawn = gitRuns.folded.has(id) ? "folded" : !gitRuns.runs.has(id) ? "one" : expandedGroups.has(id) ? "e" : "c";
      return `${base}:${drawn}`;
    }
    if (feedDensity === "full") return base;
    if (item?.type !== "message") return base;
    const msg = item.data as Message;
    const groupKey = passRuns.headOf.get(msg._id) ?? (foldTurns ? turnAggregates.turnKeyOf.get(msg._id) : msg._id);
    const expanded = groupKey ? expandedGroups.has(groupKey) : false;
    return `${base}:${expanded ? "e" : "c"}`;
  }, [feedDensity, foldWorkingTurns, foldTurns, timeline, turnAggregates, gitRuns, passRuns, expandedGroups, modernStyle]);

  const estimateUncachedSize = useCallback((index: number) => {
    const item = timeline[index];
    if (!item) return 100;

    // A git event is one line plus its pill row. Everything below this point
    // reads item.data as a Message, so a non-message type must return here.
    if (isGitItem(item)) {
      const id = item.data._id;
      if (gitRuns.folded.has(id)) return 0;
      const run = gitRuns.runs.get(id);
      if (!run) return item.type === 'commit' ? 80 : item.type === 'pull_request' ? 120 : 44;
      return expandedGroups.has(id) ? 36 + run.events.length * 44 : 36;
    }
    // The reply being written: an assistant text row.
    if (item.type === 'reply_stream') return 200;

    const msg = item.data as Message;
    const passHead = passRuns.headOf.get(msg._id);
    if (passHead && (!expandedGroups.has(passHead) || passRuns.replies.has(msg._id))) return passHead === msg._id ? 28 : 0;
    if (cleanRows && msg.role === "assistant") return cleanRows.has(msg._id) ? 120 : 0;
    if (cleanRows && msg.role === "system" && !cleanKeepsSystemRow(msg.content, msg.subtype)) return 0;
    // Compact: a collapsed turn is one card on the first assistant message; the
    // rest of the turn is height 0 until expanded.
    if (foldTurns && msg.role === "assistant") {
      const turnKey = turnAggregates.turnKeyOf.get(msg._id);
      if (turnKey && !expandedGroups.has(turnKey)) {
        const lastText = turnAggregates.lastTextOf.get(turnKey);
        if (lastText) return msg._id === lastText ? COMPACT_TAIL_HEIGHT : 0;
        return turnAggregates.firstAssistOf.get(turnKey) === msg._id ? 64 : 0;
      }
    }
    if (feedDensity === "condensed" && msg.role === "assistant") {
      // Tool-only messages folded into an earlier segment's receipt never
      // render: their tools show inside the owner's opened group.
      if (turnAggregates.absorbed.has(msg._id)) return 0;
      const hasTextContent = msg.content && msg.content.trim().length > 0;
      const receiptToolCount = turnAggregates.receiptOf.get(msg._id)?.reduce((n, e) => n + e.tools.length, 0) ?? 0;
      const groupHeight = receiptToolCount > 0 && expandedGroups.has(msg._id) ? Math.min(receiptToolCount * 36, 400) : 0;
      if (msg.tool_calls?.some((tc) => isAlwaysVisibleToolCall(tc))) return 200 + groupHeight;
      // A tool-only receipt owner is just the one receipt row (plus its open group).
      if (!hasTextContent && receiptToolCount > 0 && !msg.images?.some((img) => !img.tool_use_id)) return 28 + groupHeight;
      if (groupHeight) return 200 + groupHeight;
    }

    if (msg.role === "system") return 8;
    if (msg.role === "user") {
      const kind = userMsgKindMap.get(msg._id);
      if (foldWorkingTurns && !FOLD_KEPT_USER_KINDS.has(kind?.kind ?? 'normal')) return 0;
      switch (kind?.kind) {
        case 'command': return 120;
        case 'bash_input': return 130;
        case 'bash_output': return commandExpansionMap.consumed.has(msg._id) ? 0 : 110;
        case 'interrupt': return 30;
        case 'machine_move': return commandExpansionMap.consumed.has(msg._id) ? 0 : 40;
        case 'agent_switch': return commandExpansionMap.consumed.has(msg._id) ? 0 : 40;
        case 'session_escalation': return kind.escalation.line ? 110 : 40;
        case 'continuation': return 30;
        case 'screen_recording': return 480;
        case 'normal':
          if (nudgeRuns.folded.has(msg._id)) return 0;
          if (nudgeRuns.runs.has(msg._id)) return 36;
          break;
        case 'skill_expansion': return commandExpansionMap.consumed.has(msg._id) ? 0 : 44;
        case 'task_notification': return 40;
        case 'scheduled_task': return 56;
        case 'goal_round': return 44;
        case 'role_brief': return 44;
        case 'task_wait': return 56;
        case 'workflow_frame': return kind.frame === 'user request' ? 44 : 56;
        case 'teammate_events': return 80;
        case 'task_prompt': return 0;
        case 'compaction_prompt': return 0;
        case 'compaction_summary': return 60;
        case 'noise': return 0;
        case 'tool_results_only': return 0;
        case 'empty': return 0;
        case 'poll_response': return 0;
      }
      return 100;
    }
    if (msg.role === "assistant") {
      const hasTextContent = msg.content && msg.content.trim().length > 0;
      const toolCount = msg.tool_calls?.length || 0;
      if (!hasTextContent && !msg.thinking && !msg.images?.length && toolCount === 0) return 8;
      if (!hasTextContent && toolCount > 0) return Math.min(toolCount * 20, 200);
      return 200;
    }
    return 40;
  }, [timeline, feedDensity, foldTurns, foldWorkingTurns, cleanRows, userMsgKindMap, commandExpansionMap, nudgeRuns, gitRuns, passRuns, turnAggregates, expandedGroups]);

  const estimateSize = useCallback((index: number) => {
    const estimate = estimateUncachedSize(index);
    if (estimate === 0) return 0;
    return VIRT_HEIGHT_CACHE.get(virtHeightKey(getItemKey(index), rowDensityKey(index))) ?? estimate;
  }, [estimateUncachedSize, getItemKey, rowDensityKey]);

  // Mirror @tanstack/virtual-core's default measureElement, but persist every
  // measured height into VIRT_HEIGHT_CACHE keyed by the stable item key so a
  // future mount (conversation switch, recycled scroll row) gets an accurate
  // estimateSize and skips the reflow cascade. Keyed by collapse mode because a
  // collapsed row renders different content (and height) than an expanded one.
  //
  // The element's index comes from its own data-vkey stamp
  // (attributeMeasurementsByKey after the virtualizer), so the key here is
  // always the row's own, even mid deferred switch or prepend.
  const measureElement = useCallback((element: Element, entry: ResizeObserverEntry | undefined, instance: any) => {
    const horizontal = instance.options.horizontal;
    const index = instance.indexFromElement(element);
    if (index < 0) return 0;
    const key = instance.options.getItemKey(index);
    const stampedKey = (element as HTMLElement).dataset?.vkey;
    if (VLIST_LEGACY && stampedKey !== undefined && stampedKey !== String(key)) {
      return instance.itemSizeCache.get(key) ?? instance.options.estimateSize(index);
    }
    const box = entry?.borderBoxSize?.[0];
    let size: number;
    if (isUnrenderedBox(box)) {
      // The pane went display:none (a background tab): the row has no box, and
      // its height is whatever it was. Returning that leaves the virtualizer's
      // cache and VIRT_HEIGHT_CACHE as they are.
      return instance.itemSizeCache.get(key) ?? VIRT_HEIGHT_CACHE.get(virtHeightKey(key, rowDensityKey(index))) ?? instance.options.estimateSize(index);
    }
    if (box) {
      size = Math.round(horizontal ? box.inlineSize : box.blockSize);
    } else {
      // The mount-time call has no observer entry, and is never answered by a
      // layout read: rows are placed by writing `top` straight into the DOM,
      // so each read laid the whole page out again, once per mounted row. The
      // row's known height (this mount, an earlier visit, else the estimate)
      // stands in; the observer's first entry arrives after this frame's
      // layout and before its paint, with the real size.
      return instance.itemSizeCache.get(key) ?? VIRT_HEIGHT_CACHE.get(virtHeightKey(key, rowDensityKey(index))) ?? instance.options.estimateSize(index);
    }
    // A fast-scroll placeholder reports its believed height back; keep that
    // out of the cache, where it would pass for a measurement.
    if (index >= 0 && (element as HTMLElement).dataset?.seek === undefined) recordVirtHeight(virtHeightKey(key, rowDensityKey(index)), size);
    return size;
  }, [rowDensityKey]);

  const updateScrollProgress = useCallback((instance: Virtualizer<HTMLDivElement, Element>) => {
    if (!scrollProgressRef.current || jumpPendingRef.current) return;
    const ctx = scrollCtxRef.current;
    let progress: number;
    if (ctx.messageCount > 150) {
      const items = instance.getVirtualItems();
      if (items.length === 0) return;
      const centerIdx = items[Math.floor(items.length / 2)].index;
      progress = Math.max(0, Math.min(1, (ctx.loadedStartIndex + (centerIdx / Math.max(ctx.timelineLen, 1)) * ctx.messagesLen) / ctx.messageCount));
    } else {
      const maxScroll = instance.getTotalSize() - (instance.scrollRect?.height ?? 0);
      progress = maxScroll > 0 ? Math.max(0, Math.min(1, (instance.scrollOffset ?? 0) / maxScroll)) : 1;
    }
    scrollProgressRef.current.style.height = `${progress * 100}%`;
    navScrollProgress.set(progress);
  }, [navScrollProgress]);

  // The one pending programmatic scroll target (lib/virtualList/scrollHold).
  const holdRef = useRef<ScrollHold | null>(null);
  // The reader's scroll, the virtualizer's offset and the rows in the DOM kept
  // in step (lib/virtualList/scrollSync), for the three hooks below.
  const seekRef = useRef<{ wrote: (top: number) => void; reader: () => boolean } | null>(null);
  const mountedRowsRef = useRef<MountedRows | null>(null);
  const [, commitRows] = useReducer((n: number) => n + 1, 0);
  const scrollSyncRef = useRef<ScrollSync | null>(null);
  const iosMaskRef = useRef<(() => void) | null>(null);
  const scrollSync = (scrollSyncRef.current ??= createScrollSync({
    seek: () => seekRef.current,
    mounted: () => mountedRowsRef.current,
    commit: commitRows,
  }));
  const virtualizer = useVirtualizer({
    directDomUpdates: true,
    // Rows placed by `top`, not translate3d: a 3D transform makes every row a
    // compositor layer, and the browser re-layers the whole page on each frame
    // that moves the caret, so each keystroke paid for every visible row.
    directDomUpdatesMode: "position",
    onChange: (instance, sync) => {
      updateScrollProgress(instance);
      holdRef.current?.onChange();
      if (!VLIST_LEGACY) scrollSync.changed(instance, sync);
      // Rows are positioned right here (directDomUpdates), so the mask is too.
      iosMaskRef.current?.();
    },
    // A measurement re-renders with the next batch, not synchronously inside
    // the ref or resize callback: synchronous re-renders turned the first
    // paint of a conversation into a chain of commits, each forcing the next
    // row's layout read against a freshly changed page. The exceptions, both
    // under a reader's scroll only, are scrollSync's.
    useFlushSync: false,
    ...(VLIST_LEGACY ? {} : { observeElementOffset: scrollSync.observeElementOffset, scrollToFn: scrollSync.scrollToFn }),
    count: timeline.length,
    getScrollElement: () => containerRef.current,
    getItemKey,
    estimateSize,
    measureElement,
    // Rows past the viewport kept mounted on each side. Transcript rows are
    // tall, so six still hold more than a screen either way, and a fast fling
    // past them draws placeholders (scrollSeek); every extra row is DOM a
    // conversation switch builds, styles and tears down.
    overscan: 6,
    paddingStart: 16,
    paddingEnd: VIRTUAL_PADDING_END,
    isScrollingResetDelay: 150,
    // Native chat anchoring (virtual-core 3.17+). The virtualizer itself owns
    // bottom-pinning because it's the only thing that knows whether *it* moved
    // the scroll or the user did — a question the old code guessed at from
    // outside with isVirtualizerCorrectingRef and got wrong (the "parked at the
    // bottom, then yanked up a page" jump).
    //   anchorTo:'end'      — when within scrollEndThreshold of the bottom, any
    //                         size change (streaming growth OR an off-screen
    //                         message above re-measuring) re-pins to the bottom;
    //                         and older-message prepends keep the visible item
    //                         stable by key (replaces the manual scrollTop+=delta
    //                         restore — running both double-shifted the view).
    //   followOnAppend:auto — follow a newly appended message ONLY if already at
    //                         the tail; a reader scrolled up is left in place.
    //   scrollEndThreshold  — the pin/follow tolerance; 8px matches the old
    //                         hand-tuned epsilon so a small real scroll-up unpins
    //                         instead of snapping back down.
    // The virtualizer's own proximity heuristic is not enough: streaming row
    // growth and re-measurements can move the geometry without user intent.
    // Gate both mechanisms on our real upward-scroll latch so a reader who left
    // the tail is never pulled back down by a newly rendered chunk.
    anchorTo: shouldFollowStreaming(userScrolled, guestStayAtTop) ? "end" : undefined,
    followOnAppend: shouldFollowStreaming(userScrolled, guestStayAtTop) ? "auto" : false,
    scrollEndThreshold: 8,
  });
  if (!VLIST_LEGACY) attributeMeasurementsByKey(virtualizer);
  holdRef.current ??= createScrollHold(virtualizer, () => containerRef.current);
  // iOS holds scroll corrections until momentum ends; show them as a translate
  // meanwhile (lib/virtualList/iosMask). Painted where rows are positioned:
  // in onChange above, and after each commit.
  iosMaskRef.current ??= VLIST_NO_MASK ? null : maskIosCorrections(virtualizer, () => rowsParent(containerRef.current));
  useLayoutEffect(() => { iosMaskRef.current?.(); });
  const seek = useScrollSeek(containerRef, () => virtualizer.getVirtualItems().map((v) => v.key));
  seekRef.current = seek;
  const listDrawn = density !== "story" && density !== "summary";
  useLayoutEffect(() => {
    const items = listDrawn ? virtualizer.getVirtualItems() : [];
    const first = items[0], last = items[items.length - 1];
    mountedRowsRef.current = first && last ? { firstIndex: first.index, start: first.start, lastIndex: last.index, end: last.end } : null;
  });
  // Release the previous session's hold before the next layout effect pins
  // the destination. A passive cleanup would cancel that new hold instead.
  useLayoutEffect(() => () => holdRef.current?.release(), [stableConvKey]);

  const rowLayoutsRef = useRef(new Map<string | number, string>());
  useLayoutEffect(() => {
    const previous = rowLayoutsRef.current;
    const layouts = new Map<string | number, string>();
    const corrections: { index: number; size: number }[] = [];
    // offsetParent forces a layout; ask only once a row actually needs measuring.
    let canMeasure: boolean | undefined;
    for (let index = 0; index < timeline.length; index++) {
      const key = getItemKey(index);
      const estimate = estimateUncachedSize(index);
      const layout = `${rowDensityKey(index)}:${estimate}`;
      layouts.set(key, layout);
      if (!previous.has(key) || previous.get(key) === layout) continue;
      const element = virtualizer.elementsCache.get(key) as HTMLElement | undefined;
      canMeasure ??= containerRef.current?.offsetParent != null;
      const mounted = canMeasure && element?.isConnected && element.dataset.index === String(index) && element.dataset.vkey === String(key);
      corrections.push({ index, size: estimate === 0 ? 0 : mounted ? element.offsetHeight : estimateSize(index) });
    }
    rowLayoutsRef.current = layouts;
    for (const { index, size } of corrections) virtualizer.resizeItem(index, size);
  }, [timeline.length, getItemKey, rowDensityKey, estimateUncachedSize, estimateSize, virtualizer]);

  scrollToBottomFnRef.current = () => {
    virtualizer.scrollToEnd({ behavior: "auto" });
  };

  // Opening or closing a condensed tool group resizes the CLICKED row at its
  // bottom (the group nests under the chip). Two things would otherwise move
  // the reader's spot: (1) the virtualizer's default rule treats a resize of
  // any row that starts above the viewport top as growth ABOVE the viewport
  // and shifts scrollTop by the delta — for a long, half-scrolled message that
  // throws the chip just clicked off the top; (2) with the reader parked at
  // the tail, anchorTo:'end' re-pins to the bottom on any size change, so the
  // opened tools push the chip up and away. So a toggle latches userScrolled
  // (the reader took the view; the tail-follow re-arms the moment they scroll
  // back down) and names its row for a short window during which that row's
  // resize leaves scrollTop alone. Every other row follows the rule in
  // shouldAdjustScrollForResize (the library rule minus its scroll-direction
  // clause — see there for why).
  const { scrollHoldRef, revealRowRef } = useTranscriptRowHolds(containerRef, setUserScrolled);
  // A reply being written grows at its bottom, below anything a reader inside
  // it is looking at, so its row is held for as long as it is drawn: scrolled
  // up, nothing on screen moves; at the bottom, anchorTo:'end' keeps the view
  // pinned as it grows.
  const replyStreamKeyRef = useRef<string | null>(null);
  replyStreamKeyRef.current = replyStream?.key ?? null;
  // An open decision review grows under its bar for as long as its reports
  // load. While the bar is on screen that growth is below it, so the row is
  // held; once the reader is past the bar the usual rule keeps their place.
  const reviewBarOnScreen = (key: string | number | bigint) => {
    const sc = containerRef.current;
    if (!sc || openReviews.size === 0) return false;
    const bar = virtualizer.elementsCache.get(key)?.querySelector("[data-message-decision-review][data-open]");
    return !!bar && bar.getBoundingClientRect().bottom > sc.getBoundingClientRect().top;
  };
  adjustScrollForResizeRule(virtualizer, (key) => {
    const hold = scrollHoldRef.current;
    const revealRow = revealRowRef.current;
    const taken = replyStreamTakenRef.current;
    return (!!hold && key === hold.key && Date.now() < hold.until)
      || (!!revealRow && String(key) === revealRow.key && Date.now() < revealRow.until)
      || (replyStreamKeyRef.current !== null && String(key) === replyStreamKeyRef.current)
      || (!!taken && String(key) === taken.key && Date.now() < taken.until)
      || reviewBarOnScreen(key);
  });
  const rowLookupRef = useRef({ timeline, getItemKey });
  rowLookupRef.current = { timeline, getItemKey };
  const holdRow = useCallback((ownerId: string) => {
    const { timeline: tl, getItemKey: keyOf } = rowLookupRef.current;
    const index = tl.findIndex((it) => (it.type === "message" || isGitItem(it)) && it.data._id === ownerId);
    if (index >= 0) scrollHoldRef.current = { key: keyOf(index), until: Date.now() + 800 };
    setUserScrolled(true);
  }, [setUserScrolled]);
  const toggleReceipt = useCallback((ownerId: string) => {
    holdRow(ownerId);
    toggleGroup(ownerId);
  }, [toggleGroup, holdRow]);
  const setReview = useCallback((messageId: string, review: DecisionReview | null) => {
    holdRow(messageId);
    setOpenReviews((prev) => {
      const next = new Map(prev);
      if (review) next.set(messageId, review); else next.delete(messageId);
      return next;
    });
  }, [holdRow]);
  const decisionReviews = useMemo(() => ({ open: openReviews, set: setReview }), [openReviews, setReview]);

  // Size-drift self-heal. If a measurement ever landed under the wrong key
  // (see the attribution guard in measureElement) — or a row changed height
  // without a ResizeObserver report — the virtualizer's believed size and the
  // DOM disagree indefinitely: the observer stays silent because the element's
  // real size isn't changing, and attach-measure echoes the cached belief.
  // That's the settled overlapping-rows / phantom-void state. Once a second,
  // outside active scrolling, feed any diverging real height back through
  // resizeItem — the same entry point an observer report uses — so the list
  // converges to DOM truth within a tick instead of staying broken until a
  // remount.
  useWatchEffect(() => {
    const tick = () => {
      // Resolve the container per-tick: at effect time (mount) the ref may not
      // be attached yet, and the [virtualizer] dep never changes identity, so
      // an early return here would disable the reconciler for good. Skip while
      // this pane is hidden (keepalive tab under display:none): every rect
      // reads 0 there, and feeding those through resizeItem would zero out the
      // hidden pane's whole layout. A hidden tab (backgrounded, or occluded)
      // skips too, and the pass runs on visibilitychange instead, so the
      // layout is right the moment the user comes back.
      //
      // The cheap gates come first, ahead of any layout read: a key press
      // leaves layout dirty, so a read here would force a full synchronous
      // layout between two keystrokes. While the person types the pass waits
      // for a pause (typing budget, lib/inputQuiet).
      if (msUntilInputQuiet(TYPING_QUIET_MS) > 0) return;
      if (document.visibilityState === "hidden") return;
      if (virtualizer.isScrolling) return;
      const container = containerRef.current;
      if (!container || container.offsetParent === null) return;
      const byIndex = new Map(virtualizer.getVirtualItems().map((v) => [v.index, v]));
      if (byIndex.size === 0) return;
      const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 100;
      const corrections: { index: number; size: number }[] = [];
      for (const el of container.querySelectorAll<HTMLElement>("[data-index]")) {
        const v = byIndex.get(Number(el.dataset.index));
        if (!v || el.dataset.vkey !== String(v.key)) continue; // mid-commit row — skip
        // offsetHeight, NOT getBoundingClientRect: rect heights are screen px,
        // scaled by the in-app CSS zoom. Feeding scaled heights into resizeItem
        // shrank every row's believed size at zoom-out (rows overlapped into
        // garble) and the tick re-poisoned them every second. offsetHeight is
        // the same layout-px border box the virtualizer's own measurements use.
        const real = el.offsetHeight;
        if (Math.abs(real - v.size) > 1) {
          if ((window as any).__RECON_DEBUG) (((window as any).__RECON_LOG) ??= []).push({ i: v.index, from: v.size, to: real });
          corrections.push({ index: v.index, size: real });
        }
      }
      for (const { index, size } of corrections) virtualizer.resizeItem(index, size);
      // A correction while the reader sits at the tail must keep them there
      // (same contract as followOnAppend) — without this, healing the sizes
      // under a bottom-pinned view leaves the last message's tail cut off.
      if (corrections.length > 0 && nearBottom && !userScrolledRef.current && !guestStayAtTopRef.current) virtualizer.scrollToEnd({ behavior: "auto" });
    };
    // Each second's pass waits for an idle moment after a frame, where the
    // page is already laid out: its reads (every row's height) then cost
    // nothing, where a timer landing after a DOM change paid a full layout.
    let idle: number | null = null;
    const ric = typeof requestIdleCallback === "function" ? requestIdleCallback : null;
    const id = setInterval(() => {
      if (!ric) return tick();
      if (idle === null) idle = ric(() => { idle = null; tick(); }, { timeout: 1000 });
    }, 1000);
    const onVisible = () => { if (document.visibilityState === "visible") tick(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      if (idle !== null) cancelIdleCallback(idle);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [virtualizer]);

  // Scroll to absolute top or bottom of the loaded list with retries to handle
  // virtualizer height-estimation drift. Reassigned every render so closures
  // always capture the latest timeline/virtualizer. bailOnUserScroll stops the
  // retry ladder as soon as the user scrolls somewhere on purpose (wheel latch)
  // — used by the initial open-at-bottom pin, where later retries must never
  // fight a reader who already started moving.
  const scrollToEdgeRef = useRef<(edge: 'top' | 'bottom', opts?: { bailOnUserScroll?: boolean; holdMs?: number }) => void>(() => {});
  scrollToEdgeRef.current = (edge, opts) => {
    const sc = containerRef.current;
    if (!sc) return;
    if (!VLIST_LEGACY) {
      holdRef.current?.set(edge, {
        holdMs: opts?.holdMs ?? 1000,
        bail: opts?.bailOnUserScroll ? () => userScrolledRef.current : undefined,
      });
      return;
    }
    const pull = () => {
      if (opts?.bailOnUserScroll && userScrolledRef.current) return;
      if (edge === 'top') {
        if (timeline.length > 0) virtualizer.scrollToIndex(0, { align: 'start' });
        sc.scrollTop = 0;
      } else {
        if (timeline.length > 0) virtualizer.scrollToIndex(timeline.length - 1, { align: 'end' });
        sc.scrollTop = sc.scrollHeight;
      }
      // Force the virtualizer to recompute its visible range against the offset
      // we just wrote. Programmatic scrollTop writes don't reliably emit a
      // scroll event (same-value writes, batching), so without this the list can
      // paint one frame showing the items from the *previous* offset.
      queueMicrotask(() => {
        if (sc.isConnected) sc.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
    };
    pull();
    requestAnimationFrame(pull);
    [100, 300, 600].forEach((ms) => setTimeout(pull, ms));
  };

  // Fork navigation: message selection (Option+j/k to navigate, Option+f to fork)
  const [selectedMessageContent, setSelectedMessageContent] = useState<string | null>(null);
  const [selectedMessageUuid, setSelectedMessageUuid] = useState<string | null>(null);
  const handleSelectMessage = useCallback((uuid: string | null, content: string | null) => {
    setSelectedMessageUuid(uuid);
    setSelectedMessageContent(content);
  }, []);
  const handleClearSelection = useCallback(() => {
    forkSetSelectedIndex(null);
    setSelectedMessageContent(null);
    setSelectedMessageUuid(null);
  }, [forkSetSelectedIndex]);
  // Selection is scoped to its conversation, and ConversationView stays
  // mounted across session switches — without this, a rewrite preview left
  // active while switching would inject the old conversation's message into
  // the next composer.
  useWatchEffect(() => () => handleClearSelection(), [conversation?._id, handleClearSelection]);
  const forkSelectionIdx = useForkNavigationStore((s) => s.selectedIndex);
  const { selectedIndex: _forkSelIdx } = useMessageSelection({
    timeline: timeline as any,
    virtualizer,
    onForkFromMessage: forkHandler,
    onSelectMessage: handleSelectMessage,
    enabled: isOwner,
  });

  // One-shot anchor for a scroll-stable branch switch: captured at chip-click
  // time, consumed when the target branch renders. Lives in a ref because
  // ConversationView stays mounted across session switches (no key remount).
  const branchAnchorRef = useRef<{
    sourceId: string;
    targetId: string;
    messageUuid: string;
    timestamp: number;
    offset: number;
    at: number;
    jumped: boolean;
  } | null>(null);

  // Browser back or forward onto this conversation lands where the reader
  // left it (lib/transcriptReadingSpot). The remembered spot rides the branch
  // anchor, which already places a message at an offset, holds off the
  // snap to the tail, and pages the window to the message when it is not loaded.
  const openedConvId = conversation?._id ? String(conversation._id) : null;
  const openedConvIdRef = useRef<string | null>(null);
  if (openedConvId && openedConvIdRef.current !== openedConvId) {
    openedConvIdRef.current = openedConvId;
    const spot = targetMessageId || propHighlightQuery ? null : readingSpotForOpen(openedConvId);
    if (spot && onJumpToTimestamp) {
      branchAnchorRef.current = { sourceId: openedConvId, targetId: openedConvId, ...spot, at: Date.now(), jumped: false };
    }
  }

  // BranchSelector / tree panel: switching branches is a local, store-driven switch —
  // the same instant path the sidebar uses. navigateToSession sets currentSessionId, the
  // inbox re-renders from cache, and QueuePageClient's URL-sync effect updates the address
  // bar via history.replaceState. Routing through `/conversation/{id}` here would instead
  // bounce through the redirector page (server resolveConversation + loading skeleton +
  // redirect back to /inbox) — a full reload for data the store already has.
  // null = switch to the conversation's parent (back to "main"); otherwise switch to that fork.
  const handleBranchSwitch = useCallback((messageUuid: string, convId: string | null) => {
    let targetId: string | undefined;
    if (convId === null) {
      const parentId = conversation?.forked_from;
      if (parentId) targetId = parentId.toString();
    } else {
      targetId = convId;
    }
    if (!targetId) return;
    if (targetId === conversation?._id?.toString()) return;
    // Scroll-stable switch: branches share an identical message prefix (fork
    // copy preserves message_uuid + timestamp), so remember where the fork
    // point sits in the viewport and put its twin back at the same offset
    // after the switch, instead of opening the target at its live tail.
    branchAnchorRef.current = null;
    const tl = timelineRef.current;
    const anchorIdx = tl.findIndex((it) => it.type === "message" && it.data?.message_uuid === messageUuid);
    if (anchorIdx >= 0 && conversation?._id) {
      const container = containerRef.current;
      let offset = 96;
      if (container) {
        const el = container.querySelector(`[data-index="${anchorIdx}"]`);
        if (el) {
          const rect = el.getBoundingClientRect();
          const raw = (rect.top - container.getBoundingClientRect().top) / cssZoomOf(container);
          // Negative offsets are normal — a tall fork-point message often has
          // its top above the fold while its chips sit in view; restoring the
          // raw value is what keeps the visible part stable. Only clamp so the
          // anchor row keeps a sliver in the viewport (a navigator-driven
          // switch can anchor on a fully off-screen message).
          offset = Math.min(Math.max(raw, Math.min(80 - (el as HTMLElement).offsetHeight, 0)), Math.max(container.clientHeight - 160, 0));
        }
      }
      branchAnchorRef.current = {
        sourceId: conversation._id.toString(),
        targetId,
        messageUuid,
        timestamp: tl[anchorIdx].data.timestamp,
        offset,
        at: Date.now(),
        jumped: false,
      };
    }
    // Branches are normally preloaded into the store by the effect above, so this
    // is an instant local switch. Belt-and-suspenders: if the target somehow isn't
    // cached yet (a click landing before the seed flushed), seed it from the chip's
    // own metadata so we still avoid the getConversation fetch-and-spin.
    if (!useInboxStore.getState().sessions[targetId]) {
      if (convId === null) {
        const ffd = conversation?.forked_from_details;
        if (ffd?.conversation_id && ffd.inbox_dismissed_at !== undefined) preloadForkSessions([{
          _id: ffd.conversation_id.toString(),
          title: ffd.title || "Parent session",
          inbox_dismissed_at: ffd.inbox_dismissed_at,
          inbox_stashed_at: ffd.inbox_stashed_at,
          inbox_killed_at: ffd.inbox_killed_at,
          inbox_pinned_at: ffd.inbox_pinned_at,
        }]);
      } else {
        const child = (conversation?.fork_children || []).find(f => f._id === targetId);
        const sibling = child ? undefined : (conversation?.fork_siblings || []).find(f => f._id === targetId);
        if (child) preloadForkSessions([child as ForkChild], conversation?._id?.toString());
        else if (sibling) preloadForkSessions([sibling as ForkChild], conversation?.forked_from?.toString());
      }
    }
    // The spinner is now a rare fallback (only if the switch can't resolve locally);
    // it clears when the conversation changes, or via the safety timeout below.
    setLoadingBranchId(convId === null ? "main" : targetId);
    navigateToSession(targetId);
  }, [conversation?.forked_from, conversation?._id, conversation?.fork_children, conversation?.fork_siblings, conversation?.forked_from_details, navigateToSession, preloadForkSessions]);

  // Clear the branch-switch spinner once we've landed on a new conversation, and
  // guard against a switch that never resolves (e.g. a teammate's private fork
  // the resolver denies) by timing the spinner out instead of hanging forever.
  useWatchEffect(() => {
    if (loadingBranchId) setLoadingBranchId(null);
  }, [conversation?._id]);
  useWatchEffect(() => {
    if (!loadingBranchId) return;
    const t = setTimeout(() => setLoadingBranchId(null), 8000);
    return () => clearTimeout(t);
  }, [loadingBranchId]);

  const handleTreeSwitchConversation = useCallback((convId: string) => {
    if (convId === conversation?._id?.toString()) return;
    navigateToSession(convId);
  }, [conversation?._id, navigateToSession]);

  // Open/close the branch map. Shared by the header icon, the menu item, and
  // the Ctrl+B shortcut. Always available — even a single-branch session opens
  // the map (its own branch + drillable message list); only suppressed while a
  // message-fork selection is active.
  // The fork family this session belongs to, from its own details payload
  // (no store sub); null when it has no forks. Names the header chip and the
  // composer's branch control.
  const forkFamily = useMemo(
    () => (conversation ? forkFamilyOf(conversation as any) : null),
    [conversation?.forked_from, conversation?.fork_children, conversation?.fork_siblings, conversation?.agent_type, conversation?.session_id],
  );
  const toggleMap = useCallback(() => {
    if (!isOwner || forkSelectionIdx !== null) return;
    setMapDrill(null); // open at the branch tree
    setTreePopoverOpen((o) => !o);
  }, [isOwner, forkSelectionIdx]);

  useShortcutContext('conversation');
  usePaneShortcutAction('conv.toggleTree', useCallback(() => {
    if (!isOwner || forkSelectionIdx !== null) return false;
    setMapDrill(null); // open at the branch tree
    setTreePopoverOpen((o) => !o);
    return true;
  }, [isOwner, forkSelectionIdx]));

  // A viewer who came in on a share link passes on that link: the bare
  // conversation URL denies anyone without the token.
  // A regulated team's audit log gets one entry per open (lib/accessLogOpen).
  useRecordConversationOpen(conversation?._id ? String(conversation._id) : null, (conversation as any)?.team_id ?? null);
  const copyConversationLink = useCallback(() => {
    const token = getShareTokenScope(conversation?._id);
    const url = token ? `${shareOrigin()}/share/${token}` : `${shareOrigin()}/conversation/${conversation?._id}`;
    copyToClipboard(url).then(() => toast.success("Link copied")).catch(() => toast.error("Failed to copy"));
  }, [conversation?._id]);
  // A row verb: a session menu's Copy link advertises this chord, so an open
  // menu or a hovered row is the target ahead of this conversation.
  usePaneShortcutAction('conv.copyLink', useCallback(() => {
    const own = conversation?._id ? String(conversation._id) : null;
    const ids = rowVerbIds(own, { foreignOk: true });
    if (ids.length !== 1) return;
    if (ids[0] === own) copyConversationLink();
    else copyToClipboard(`${shareOrigin()}/conversation/${ids[0]}`).then(() => toast.success("Link copied")).catch(() => toast.error("Failed to copy"));
    noteRowVerbActed(false);
  }, [conversation?._id, copyConversationLink]));
  // A share-link viewer resolves this conversation's session references
  // through it, so its shared workers name and open (ReferenceScopeContext).
  const scopeConvId = conversation?._id ? String(conversation._id) : null;
  const scopeToken = getShareTokenScope(scopeConvId);
  const viaShare = !!scopeToken || conversation?.access_level === "shared";
  // The owner shares this session with the viewer as a summary: the summary
  // replaces the transcript, whatever rows this window still holds locally.
  const summaryOnly = (conversation as any)?.content_access === "summary";
  const referenceScope = useMemo(
    () => (scopeConvId && viaShare ? { conversationId: scopeConvId, shareToken: scopeToken } : null),
    [scopeConvId, viaShare, scopeToken],
  );

  // The header's session menu advertises the rename, favorite and copy-link
  // chords for this conversation; open, it holds them (MenuTarget; for a
  // teammate or a guest only copy link, which changes nothing), and a chord
  // pressed from it closes it as its own item would.
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);

  // A row verb: a row's star advertises this chord, so an open session menu
  // or a hovered row is the target ahead of this conversation (lib/hoverTarget).
  usePaneShortcutAction('conv.favorite', useCallback(() => {
    const own = conversation && isOwner ? String(conversation._id) : null;
    const ids = rowVerbIds(own);
    if (!ids.length) return;
    toggleSessionsLikeFirst(ids, "favorite");
    noteRowVerbActed(false);
  }, [conversation, isOwner]));

  // `r` = quote. With text selected inside a reply it quotes THAT selection (the
  // key behind the floating "Quote into reply" button); with nothing selected it
  // enters inline review on the assistant reply nearest the viewport center, so a
  // keyboard-only user can start quoting/commenting without a mouse.
  usePaneShortcutAction('conv.review', useCallback(() => {
    if (!conversation) return;
    if (quoteSelectionIntoReply(conversation._id)) return;
    enterReviewNearCenter();
  }, [conversation]));

  usePaneShortcutAction('conv.toggleDiff', useCallback(() => {
    if (!conversation?.git_branch) return;
    setDiffExpanded((s) => !s);
  }, [conversation?.git_branch]));

  usePaneShortcutAction('conv.toggleThinking', useCallback(() => {
    if (!hasAnyThinking) return;
    setShowThinking((s) => !s);
  }, [hasAnyThinking]));

  // Alt+. / Alt+, (Codex's keys): this session's effort one level up or down,
  // the blank launch and a live session alike.
  useEffortKeys(conversation?._id, { blank: (conversation?.message_count ?? 0) === 0, enabled: !guest && isOwner, focusOnly: false });

  usePaneShortcutAction('conv.ask', useCallback(() => {
    if (guest || !conversation?._id) return;
    openAskPanel();
  }, [guest, conversation?._id, openAskPanel]));

  // The header's height anchors everything that floats under it (the pinned
  // prompt bubble, the files pill, the jump toast). Bound through a callback
  // ref, not a mount effect: an effect observes whichever node the ref held at
  // mount, and once that node is replaced the observer reports the detached
  // node's height, zero, forever. The pinned bubble then sat under the header
  // with its first line cut. The ref callback follows the element instead and
  // disconnects when it leaves. The height is the fractional border box:
  // offsetHeight rounds (minimal's header is 44.6px, read as 45), and the
  // sub-pixel strip it leaves under the header shows the scrolled text.
  const bindHeader = useCallback((el: HTMLElement | null) => {
    headerRef.current = el;
    if (!el) return;
    // The entry's border box is the same fractional height, and the first one
    // lands after layout and before paint: no forced read on bind.
    if (typeof ResizeObserver === "undefined") { setHeaderHeight(el.getBoundingClientRect().height); return; }
    const ro = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1]?.borderBoxSize?.[0];
      setHeaderHeight(box ? box.blockSize : el.getBoundingClientRect().height);
    });
    ro.observe(el, { box: "border-box" });
    return () => ro.disconnect();
  }, []);

  const [deskClass, setDeskClass] = useState("");
  useMountEffect(() => {
    setDeskClass(desktopHeaderClass());
  });

  useWatchEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    return setupDesktopDrag(el);
  }, [deskClass]);

  useMountEffect(() => {
    // The floating scroll buttons sit just above everything below the feed —
    // composer, pinned state panel, a docked decision card — so measure that
    // whole band (pane bottom minus feed bottom), not the composer alone.
    // The feed is the flex-1 column child, so any change in the band resizes
    // it; observing feed + pane catches every case.
    const feed = containerRef.current;
    const pane = feed?.closest("main");
    if (!feed || !pane) return;
    const measure = () =>
      setMessageInputHeight(Math.max(0, Math.round(pane.getBoundingClientRect().bottom - feed.getBoundingClientRect().bottom)));
    // Measured in the observer's first callback (after layout, before paint);
    // a read on mount laid out the conversation the mount had just changed.
    if (typeof ResizeObserver === "undefined") { measure(); return; }
    const ro = new ResizeObserver(measure);
    ro.observe(feed);
    ro.observe(pane);
    return () => ro.disconnect();
  });


  useWatchEffect(() => {
    const el = containerRef.current;
    if (!el) {
      if (stickyUserMsgIndices.length === 0 && !fallbackStickyContent) {
        setActiveStickyMsg(null);
        setStickyMsgVisible(false);
        setNavigatorCurrentId(null);
      }
      return;
    }
    let ticking = false;
    const check = () => {
      ticking = false;
      if ((window as any).__STICKY_DEBUG) { (((window as any).__STICKY_TOP) ??= []).push({ scrollTop: el.scrollTop, headerHeight, stickyDisabled, jumpPending: !!jumpPendingRef.current, idxCount: stickyUserMsgIndices.length, svrLen: (serverUserMessages?.length ?? -1), hasMoreAbove: paginationPropsRef.current.hasMoreAbove, fb: !!fallbackStickyContent }); }
      // Frozen during a pending jump — the sticky header must not flip to the
      // target edge before the view actually moves there.
      if (jumpPendingRef.current) return;
      const scrollTop = el.scrollTop;
      const containerRect = el.getBoundingClientRect();
      const virtualItems = virtualizer.getVirtualItems();
      // The virtualizer holds each mounted row by key; a selector walk over the
      // feed per row per frame cost more than the boxes themselves.
      const rowEl = (v: { key: string | number | bigint; index: number }) => {
        const node = virtualizer.elementsCache.get(v.key) as HTMLElement | undefined;
        return node?.isConnected && node.dataset.index === String(v.index) ? node : null;
      };
      const rects = [];
      for (const v of virtualItems) {
        const domEl = rowEl(v);
        if (!domEl) continue;
        const r = domEl.getBoundingClientRect();
        rects.push({ index: v.index, top: r.top, bottom: r.bottom });
      }
      const { topVisibleIndex, visible } = topVisibleIndexFromRects(rects, containerRect.top, containerRect.bottom);
      // Follow mode, and anyone else in this session's composer (reading
      // marks): its place in the transcript rides the same measurement the
      // sticky prompt takes. Read off the store without subscribing; a window
      // nobody follows and nobody shares writes nothing here.
      {
        const st = useInboxStore.getState();
        if (conversation?._id && (st.followedBy.length > 0 || hasCoPresent(String(conversation._id)))) {
          const a = anchorFromRects(rects, topVisibleIndex, containerRect.top, timelineMessageIds);
          st.setViewAnchor(a ? { conversationId: String(conversation._id), ...a } : null);
        }
      }
      // A prompt the window does not hold wins over the one it resolved when
      // it is later and still above the top visible row (pickStickyFallback).
      const topTs = timeline[Math.max(topVisibleIndex, 0)]?.timestamp ?? Infinity;
      const laterUnloaded = (resolvedIndex: number | undefined) => pickStickyFallback(
        serverUserMessages, loadedMessageIds, topTs,
        resolvedIndex === undefined ? -Infinity : timeline[resolvedIndex]?.timestamp ?? -Infinity,
        stickyEligibleServerIds,
      );
      // At the end: the last row is mounted and its bottom sits within 100px of
      // the feed's, read off the rects measured above (scrollHeight and
      // clientHeight would read layout again on every scroll frame).
      const lastRect = rects[rects.length - 1];
      const atEnd = !paginationPropsRef.current.hasMoreBelow && !!lastRect
        && lastRect.index === virtualizer.options.count - 1 && lastRect.bottom - containerRect.bottom < 100;
      const navIndex = navigatorReferenceIndex(topVisibleIndex, visible, atEnd);
      const navAbove = navIndex === topVisibleIndex
        ? laterUnloaded(resolveStickyPrompt(navigatorTimelineIndices, topVisibleIndex, new Set())?.index)
        : null;
      const navId = navAbove?.id ?? resolveNavigatorCurrentId(
        navigatorTimelineIndices,
        timelineMessageIds,
        navIndex,
        null,
      );
      setNavigatorCurrentId(navId);

      const bannerOff = stickyDisabled && !STICKY_FORCE;
      const stickyInWindow = resolveStickyPrompt(stickyUserMsgIndices, topVisibleIndex, visible);
      const stickyAbove = laterUnloaded(stickyInWindow?.index);
      const stickyResolved = stickyAbove ? null : stickyInWindow;
      if ((window as any).__STICKY_DEBUG) { (((window as any).__STICKY_LOG) ??= []).push({ scrollTop, headerHeight, stickyDisabled, idxCount: stickyUserMsgIndices.length, topVisibleIndex, navId, stickyIdx: stickyResolved?.index ?? null, fb: !!fallbackStickyContent, clientHeight: el.clientHeight, hasMoreAbove: paginationPropsRef.current.hasMoreAbove, svrLen: (serverUserMessages?.length ?? -1) }); }

      if (bannerOff) {
        setActiveStickyMsg(null);
        setStickyMsgVisible(false);
        return;
      }

      if (stickyResolved) {
        const item = timeline[stickyResolved.index];
        if (item?.type !== 'message') return;
        const msg = item.data as Message;
        const msgId = msg._id;
        if (dismissedStickyIdsRef.current.has(msgId)) {
          setActiveStickyMsg(null);
          setStickyMsgVisible(false);
          return;
        }
        let hideForNextMsg = false;
        const stickyBottom = headerHeight + stickyHeightRef.current;
        const nextArrayIdx = stickyUserMsgIndices.indexOf(stickyResolved.index) + 1;
        if (nextArrayIdx > 0 && nextArrayIdx < stickyUserMsgIndices.length) {
          const nextTlIdx = stickyUserMsgIndices[nextArrayIdx];
          const nextVItem = virtualItems.find(v => v.index === nextTlIdx);
          if (nextVItem) {
            const nextDom = rowEl(nextVItem);
            const nextTop = nextDom
              ? nextDom.getBoundingClientRect().top - containerRect.top
              : nextVItem.start - scrollTop;
            if (nextTop < stickyBottom) hideForNextMsg = true;
          }
        }
        const prevId = prevStickyMsgIdRef.current;
        if (msgId !== prevId) {
          if (prevId !== null && prevId !== '__fallback__' && prevStickyIdxRef.current !== null) {
            stickyGapRef.current = { prevIdx: prevStickyIdxRef.current };
          }
          prevStickyMsgIdRef.current = msgId;
          prevStickyIdxRef.current = stickyResolved.index;
        }
        let inGap = false;
        if (stickyGapRef.current) {
          const gapVItem = virtualItems.find(v => v.index === stickyGapRef.current!.prevIdx);
          if (gapVItem) {
            const prevMsgTopVisual = gapVItem.start - scrollTop;
            if (prevMsgTopVisual < headerHeight + 200) {
              inGap = true;
            } else {
              stickyGapRef.current = null;
            }
          } else {
            stickyGapRef.current = null;
          }
        }
        setActiveStickyMsg({ index: stickyResolved.index, content: msg.content!, id: msgId, fromUserId: msg.from_user_id });
        setStickyMsgVisible(!stickyResolved.hidden && !inGap && !hideForNextMsg);
      } else if (stickyAbove) {
        prevStickyMsgIdRef.current = stickyAbove.id;
        prevStickyIdxRef.current = null;
        stickyGapRef.current = null;
        setActiveStickyMsg({ index: -1, content: stickyAbove.content, id: stickyAbove.id, fromUserId: stickyAbove.fromUserId });
        setStickyMsgVisible(true);
      } else if (fallbackStickyContent && scrollTop > el.clientHeight) {
        prevStickyMsgIdRef.current = '__fallback__';
        prevStickyIdxRef.current = null;
        stickyGapRef.current = null;
        setActiveStickyMsg({ index: -1, content: fallbackStickyContent, id: '__fallback__' });
        setStickyMsgVisible(true);
      } else {
        prevStickyMsgIdRef.current = null;
        prevStickyIdxRef.current = null;
        stickyGapRef.current = null;
        setActiveStickyMsg(null);
        setStickyMsgVisible(false);
      }
    };
    // Once per frame, never synchronously in the commit that changed an input:
    // these inputs move on every streamed message, and each check reads the
    // boxes of every rendered row.
    let frame = 0;
    const schedule = () => { if (!ticking) { ticking = true; frame = requestAnimationFrame(check); } };
    schedule();
    el.addEventListener('scroll', schedule, { passive: true });
    return () => { el.removeEventListener('scroll', schedule); cancelAnimationFrame(frame); };
  }, [stickyUserMsgIndices, navigatorTimelineIndices, timelineMessageIds, virtualizer, timeline, fallbackStickyContent, serverUserMessages, stickyEligibleServerIds, loadedMessageIds, headerHeight, stickyDisabled]);

  const scrollToMessageById = useCallback((messageId: string, timestamp?: number) => {
    // Open whatever group hides the message: walk the jump until nothing more
    // needs opening, and open it all at once.
    const opened = new Set(expandedGroups);
    let jump = jumpRowForMessage(messageId, feedDensity, jumpAggregates);
    while (jump.expandKey && !opened.has(jump.expandKey)) {
      opened.add(jump.expandKey);
      jump = jumpRowForMessage(messageId, feedDensity, jumpAggregates);
    }
    if (opened.size !== expandedGroups.size) setExpandedGroups((prev) => new Set([...prev, ...opened]));
    const itemIndex = timeline.findIndex(item =>
      item.type === 'message' && item.data._id === jump.scrollToId
    );

    if (itemIndex >= 0) {
      setUserScrolled(true);
      virtualizer.scrollToIndex(itemIndex, { align: "start", behavior: "auto" });
      setHighlightedMessageId(jump.scrollToId);
      setTimeout(() => setHighlightedMessageId(null), 2000);
    } else if (conversation?._id) {
      // A known timestamp lets the jump fetch its window straight away.
      useInboxStore.getState().requestNavigate(conversation._id, { scrollToMessageId: messageId, scrollToMessageTimestamp: timestamp ?? null });
    }
  }, [timeline, virtualizer, conversation?._id, feedDensity, jumpAggregates, expandedGroups]);

  useImperativeHandle(ref, () => ({
    scrollToMessage: scrollToMessageById,
  }), [scrollToMessageById]);

  const onReviewNavigate = useCallback(() => setUserScrolled(true), []);
  const reviewNavigation = useReviewNavigation(containerRef, virtualizer, scrollToMessageById, onReviewNavigate, stickyElRef);
  // The composer's send, attached by MessageInput while it is mounted, so a
  // proposal ledger in the thread can press it (S39).
  // Whether one is attached is state, so a ledger reading the bridge draws
  // its controls only while a composer can send (a guest, a non-owner of a
  // shared session, a view with no input: read only).
  const composerSendRef = useRef<(() => void) | null>(null);
  const [composerCanSend, setComposerCanSend] = useState(false);
  // Stable, so the composer's attach effect runs once per mount, not once per bridge value.
  const attachSend = useCallback((send: (() => void) | null) => { composerSendRef.current = send; setComposerCanSend(!!send); }, []);
  const reviewComposer = useMemo(() => {
    const populate = (t: string, o?: { append?: boolean }) => populateInputRef.current?.(t, o);
    return {
      quote: (text: string) => quoteToComposer(text, populate),
      populate,
      submit: () => submitReview(conversation?._id ?? "", populate),
      conversationId: conversation?._id,
      canSend: composerCanSend,
      ...(composerCanSend ? { send: () => composerSendRef.current?.() } : {}),
      attachSend,
      ...reviewNavigation,
    };
  }, [conversation?._id, reviewNavigation, composerCanSend, attachSend]);

  useMountEffect(() => {
    const scrollContainer = containerRef.current;
    if (!scrollContainer) return;

    // The reading spot for back/forward: the first message row still showing
    // below the top edge, and where its top sits. At most every 100ms, so a
    // click right after a scroll still leaves with the spot it scrolled to.
    let spotTimer: ReturnType<typeof setTimeout> | undefined;
    const recordSpot = (convId: string) => {
      spotTimer = undefined;
      if (convId !== openedConvIdRef.current || scrollContainer.clientHeight === 0) return;
      if (!userScrolledRef.current || isNearBottomRef.current) { rememberReadingSpot(convId, null); return; }
      const top = scrollContainer.getBoundingClientRect().top;
      const tl = timelineRef.current;
      for (const v of virtualizer.getVirtualItems()) {
        const item = tl[v.index];
        if (item?.type !== "message" || !item.data?.message_uuid) continue;
        const el = virtualizer.elementsCache.get(v.key) as HTMLElement | undefined;
        if (!el?.isConnected) continue;
        const rect = el.getBoundingClientRect();
        if (rect.bottom <= top + 40) continue;
        rememberReadingSpot(convId, { messageUuid: item.data.message_uuid, timestamp: item.data.timestamp, offset: (rect.top - top) / cssZoomOf(scrollContainer) });
        return;
      }
    };

    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = scrollContainer;
      // A hidden tab pane (display:none ancestor) has zero geometry: every
      // metric reads 0, which computes as "at the bottom" and would overwrite
      // the latches that remember the real reading position. Those events are
      // noise — ignore them until the pane is visible again.
      if (clientHeight === 0) return;
      const convId = openedConvIdRef.current;
      if (convId && spotTimer === undefined) spotTimer = setTimeout(() => recordSpot(convId), 100);
      const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
      const isAtBottom = distanceFromBottom < 100;
      isNearBottomRef.current = isAtBottom;

      setIsScrollable(scrollHeight > clientHeight + 10);
      // 200px edge bands hiding the jump buttons; wider than the 100px pin band.
      setIsNearTop(scrollTop < 200);
      setIsNearBottom(distanceFromBottom < 200);

      const inFlight = pageAnchorRef.current;
      if (inFlight && Date.now() <= inFlight.until) capturePageAnchor(scrollContainer, inFlight.dir, inFlight.until);

      const scrolledDown = scrollTop > lastScrollTopRef.current + 2;
      const scrolledUp = scrollTop < lastScrollTopRef.current - 2;
      lastScrollTopRef.current = scrollTop;

      // Latch on ANY genuine upward scroll, not only >100px ones, so a small
      // nudge inside the 100px buffer still registers. The virtualizer owns
      // bottom-pinning natively now (anchorTo:'end'), so we no longer special-
      // case library scroll corrections here; the pagination cooldown below
      // already masks the prepend-driven offset adjustment.
      if (scrolledUp && Date.now() >= paginationCooldownRef.current) {
        setUserScrolled(true);
      }

      const readerMovingDown = scrollbarHeldRef.current || Date.now() - readerDownAtRef.current < READER_SCROLL_WINDOW_MS;
      if (shouldResumeFollow({ nearBottom: isAtBottom, scrolledDown, readerMovingDown })) {
        setUserScrolled(false);
      }

      if (scrollProgressRef.current && !jumpPendingRef.current) {
        const ctx = scrollCtxRef.current;
        const totalMessages = ctx.messageCount;
        const isPaginated = totalMessages > 150;
        let progress: number;
        if (isPaginated) {
          const items = virtualizer.getVirtualItems();
          if (items.length > 0) {
            const centerIdx = items[Math.floor(items.length / 2)].index;
            const tLen = Math.max(ctx.timelineLen, 1);
            progress = totalMessages > 0 ? Math.max(0, Math.min(1, (ctx.loadedStartIndex + (centerIdx / tLen) * ctx.messagesLen) / totalMessages)) : 1;
          } else {
            progress = 0;
          }
        } else {
          const maxScroll = scrollHeight - clientHeight;
          progress = maxScroll > 0 ? scrollTop / maxScroll : 1;
        }
        scrollProgressRef.current.style.height = `${progress * 100}%`;
      }

      // Pagination in BOTH directions is owned by the wheel handler (one page
      // per scroll gesture — see maybeLoadOlderRef/maybeLoadNewerRef below).
      // Position-based triggers here proved forgeable: the virtualizer's own
      // anchor corrections re-cross any band with no user input and rip through
      // every remaining page (older: ct-33523; newer: end-anchor snap-to-bottom
      // after each append did the same on the way down).
    };

    scrollContainer.addEventListener("scroll", handleScroll);
    requestAnimationFrame(handleScroll);

    return () => {
      scrollContainer.removeEventListener("scroll", handleScroll);
      clearTimeout(spotTimer);
    };
  });

  // Freeze the reading position across a hidden spell. A background tab pane
  // is display:none, so this container's geometry collapses to zero; on
  // re-show the browser restores scrollTop, but the virtualizer treats the
  // 0→height resize as a size change and — "at the end" being trivially true
  // at zero geometry — re-pins the view to the bottom. Save the last visible
  // offset when the pane hides and re-assert it when it shows, keeping the
  // tail-follow latch off unless the reader really was at the bottom.
  const hiddenFreezeRef = useRef<{ scrollTop: number; pinned: boolean } | null>(null);
  useMountEffect(() => {
    const sc = containerRef.current;
    if (!sc) return;
    let lastHeight = sc.clientHeight;
    const ro = new ResizeObserver(() => {
      const h = sc.clientHeight;
      if (h === 0 && lastHeight > 0) {
        hiddenFreezeRef.current = { scrollTop: lastScrollTopRef.current, pinned: isNearBottomRef.current };
      } else if (h > 0 && lastHeight === 0 && hiddenFreezeRef.current) {
        const frozen = hiddenFreezeRef.current;
        hiddenFreezeRef.current = null;
        if (frozen.pinned) {
          scrollToBottomFnRef.current();
        } else {
          setUserScrolled(true);
          // Re-assert across a few ticks: the virtualizer's own resize
          // handling lands on its own schedule and must not win.
          const reassert = () => { if (Math.abs(sc.scrollTop - frozen.scrollTop) > 1) sc.scrollTop = frozen.scrollTop; };
          reassert();
          requestAnimationFrame(reassert);
          setTimeout(reassert, 80);
        }
      }
      lastHeight = h;
    });
    ro.observe(sc);
    return () => ro.disconnect();
  });

  // Load the previous (older) page when the user scrolls the content near the top.
  // The trigger is the WHEEL handler (below), not a scroll/position observer:
  // every load consumes an "arm" that only a genuine wheel-up sets, so a page is
  // pulled once per scroll-up to the top and never again on its own. This is what
  // tamed the runaway — the virtualizer re-estimates item heights after each
  // prepend, jerking scrollTop back across any position band with no user input;
  // the old rAF pump rode that thrash and ripped through every remaining page
  // from a single scroll. A wheel event is the one signal the virtualizer can't
  // forge, so loading now tracks the user's hand: stop scrolling and it stops.
  const TOP_LOAD_TRIGGER_PX = 600;
  const BOTTOM_LOAD_TRIGGER_PX = 600;
  // Pixel-perfect pagination: remember the topmost visible message and its exact
  // viewport offset; the layout effect below pins it right back after the page
  // mounts (above or below), so the text on screen never moves.
  // The anchor lives until its load ends (below); `until` only covers a load
  // that never starts, so it can't be misapplied to a later streaming append.
  // A page on a long session can take several seconds to arrive.
  const capturePageAnchor = (sc: HTMLElement, dir: 'older' | 'newer', until = Date.now() + 15_000) => {
    const scTop = sc.getBoundingClientRect().top;
    let anchorEl: Element | null = null;
    for (const m of sc.querySelectorAll('[id^="msg-"]')) {
      if (m.getBoundingClientRect().bottom > scTop + 1) { anchorEl = m; break; }
    }
    pageAnchorRef.current = anchorEl
      ? { id: anchorEl.id, relTop: (anchorEl.getBoundingClientRect().top - scTop) / cssZoomOf(sc), scrollHeight: sc.scrollHeight, scrollTop: sc.scrollTop, dir, until, loading: pageAnchorRef.current?.loading }
      : null;
  };
  // A load that ended without rows (an empty page, a failure) drops its anchor.
  // Rows are merged into the store before the flag clears, so a page that did
  // land was already pinned by the layout effect below.
  useWatchEffect(() => {
    const a = pageAnchorRef.current;
    if (!a) return;
    if (isLoadingOlder || isLoadingNewer) a.loading = true;
    else if (a.loading) pageAnchorRef.current = null;
  }, [isLoadingOlder, isLoadingNewer]);
  // Whether the virtual rows alone are taller than the viewport, from the
  // virtualizer's own numbers (its observed viewport, its measured rows).
  const virtualListOverfills = () => {
    const viewport = virtualizer.scrollRect?.height ?? 0;
    return viewport > 0 && virtualizer.getTotalSize() > viewport;
  };
  const maybeLoadOlderRef = useRef<() => void>(() => {});
  maybeLoadOlderRef.current = () => {
    const sc = containerRef.current;
    const pp = paginationPropsRef.current;
    // The conditions that need no layout first: this runs on every scroll
    // event, and a read of scrollHeight against a changed page is a full layout.
    if (!sc || !pp.onLoadOlder || !pp.hasMoreAbove || pp.isLoadingOlder || pp.isLoadingNewer || Date.now() < paginationCooldownRef.current) return;
    // Answered from the virtualizer's own numbers wherever they settle it: a
    // hidden pane, an unarmed list whose rows overflow the viewport (the
    // scroller is at least as tall as the virtual rows), and an armed load
    // whose reader is nowhere near the top (conversationScroll.ts). This runs
    // on every measurement while a window loads and on every streamed chunk.
    const observed = virtualizer.scrollRect;
    if (observed && loadOlderNeedsNoRead({
      armed: loadOlderArmedRef.current,
      viewport: observed.height,
      totalSize: virtualizer.getTotalSize(),
      scrollOffset: virtualizer.scrollOffset ?? 0,
      triggerPx: TOP_LOAD_TRIGGER_PX,
    })) return;
    if (sc.clientHeight === 0) return;
    const underfilled = sc.scrollHeight <= sc.clientHeight;
    if (!loadOlderArmedRef.current && !underfilled) return;
    if (!shouldLoadOlder({
      underfilled,
      nearTop: sc.scrollTop < TOP_LOAD_TRIGGER_PX,
      // A failed read is asked for again by a gesture, one for one.
      userScrolled: pp.olderFailed ? loadOlderArmedRef.current : userScrolledRef.current,
      failed: pp.olderFailed,
      hasMoreAbove: pp.hasMoreAbove,
      isLoadingOlder: pp.isLoadingOlder,
      isLoadingNewer: pp.isLoadingNewer,
      cooldownActive: Date.now() < paginationCooldownRef.current,
    })) return;
    loadOlderArmedRef.current = false; // consume — one page per scroll-up to the top
    capturePageAnchor(sc, 'older');
    isPaginatingRef.current = true;
    // Bridge the render gap: isLoadingOlder (a prop derived from paginationStatus)
    // only flips true on the next render, so a burst of wheel events could
    // otherwise re-enter loadMore before it lands. The restore effect clears this
    // cooldown when the page settles; it also self-expires if the load stalls.
    paginationCooldownRef.current = Date.now() + 700;
    pp.onLoadOlder();
  };

  // The newer-direction mirror (reachable only in target mode — a deep-linked
  // window with content below). Same wheel-armed, anchor-pinned shape as older:
  // without it, the virtualizer's end-anchor snapped the view to the new bottom
  // after each append and the position trigger looped through every page.
  const maybeLoadNewerRef = useRef<() => void>(() => {});
  maybeLoadNewerRef.current = () => {
    const sc = containerRef.current;
    const pp = paginationPropsRef.current;
    if (!sc || !pp.onLoadNewer || !pp.hasMoreBelow || pp.isLoadingOlder || pp.isLoadingNewer || Date.now() < paginationCooldownRef.current) return;
    // A hidden pane has no geometry to read.
    if (virtualizer.scrollRect?.height === 0) return;
    if (!loadNewerArmedRef.current && virtualListOverfills()) return;
    if (sc.clientHeight === 0) return;
    if (!loadNewerArmedRef.current && sc.scrollHeight > sc.clientHeight) return;
    if (!shouldLoadNewer({
      nearBottom: sc.scrollHeight - sc.scrollTop - sc.clientHeight < BOTTOM_LOAD_TRIGGER_PX,
      hasMoreBelow: pp.hasMoreBelow,
      isLoadingOlder: pp.isLoadingOlder,
      isLoadingNewer: pp.isLoadingNewer,
      cooldownActive: Date.now() < paginationCooldownRef.current,
    })) return;
    loadNewerArmedRef.current = false; // consume — one page per scroll-down to the bottom
    capturePageAnchor(sc, 'newer');
    isPaginatingRef.current = true;
    paginationCooldownRef.current = Date.now() + 700;
    pp.onLoadNewer();
  };

  const totalSize = virtualizer.getTotalSize();
  useWatchEffect(() => {
    updateScrollProgress(virtualizer);
  }, [conversation?.message_count, messages.length, timeline.length, conversation?.loaded_start_index, totalSize, virtualizer, updateScrollProgress]);

  // A window shorter than the viewport fills itself, in both directions: no
  // wheel can arm a load on a list that cannot scroll (a share link opening on
  // a first page of folded tool calls sat on "Later messages" until the reader
  // wheeled again, one page per gesture). Re-checked as rows land and loads
  // end. A landed page holds a short cooldown, so check again once it lapses.
  useWatchEffect(() => {
    if (!initialScrollDone) return;
    const fill = () => { maybeLoadOlderRef.current(); maybeLoadNewerRef.current(); };
    fill();
    const wait = paginationCooldownRef.current - Date.now();
    if (wait <= 0) return;
    const timer = setTimeout(fill, wait + 16);
    return () => clearTimeout(timer);
  }, [initialScrollDone, timeline.length, totalSize, hasMoreAbove, hasMoreBelow, isLoadingOlder, isLoadingNewer]);

  // Pixel-perfect page mount, both directions. The virtualizer's own
  // anchorTo:'end' is estimate-based and doesn't hold the scroll when a page
  // mounts above (we measured the view snapping to the freshly-loaded content)
  // — and actively snaps it to the new bottom when a page mounts below while
  // the user sits at the tail of the window. So we finalize it ourselves: pin
  // the message captured at trigger time back to the EXACT viewport offset it
  // had before the load — visible text must not move a pixel.
  // It runs in a layout effect (after the virtualizer's own anchor write, before
  // paint) and targets an ABSOLUTE position, so it's idempotent: it composes with
  // the library anchor instead of fighting it (an additive scrollTop+=delta would
  // double-compensate). The rAF re-pin catches any late virtualizer/measure write.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const a = pageAnchorRef.current;
    if (!a) return;
    pageAnchorRef.current = null;
    if (Date.now() > a.until) return;
    const sc = containerRef.current;
    if (!sc) return;
    paginationCooldownRef.current = Date.now() + 500;
    // The pin writes scrollTop past the virtualizer, which would learn of it
    // from the scroll event a frame later and until then render the range of
    // the offset it knew: with a page of older messages above, that is the top
    // of the new page, thousands of px from the view (measured: up to three
    // blank frames on each page). The reader's wheel is still turning, so the
    // same jump also read as a fling and drew the landing as placeholders.
    // Both hear of the write here, as the list's own corrections report theirs.
    const told = () => {
      const top = sc.scrollTop;
      lastScrollTopRef.current = top;
      if (!VLIST_LEGACY) scrollSyncRef.current?.wrote(top);
    };
    const pinExact = () => {
      const el = sc.querySelector(`#${CSS.escape(a.id)}`);
      if (!el) return false;
      const correction = (el.getBoundingClientRect().top - sc.getBoundingClientRect().top) / cssZoomOf(sc) - a.relTop;
      // On iOS mid-fling a scrollTop write stops the fling: the mask takes it.
      if (correction !== 0 && !holdIosCorrection(virtualizer, correction)) { sc.scrollTop += correction; told(); }
      else lastScrollTopRef.current = sc.scrollTop;
      return true;
    };
    if (!pinExact()) {
      // Anchor scrolled out of the render window (the estimate-based virtualizer
      // didn't hold position): coarse-restore to pull it back into view, then pin
      // it exactly on the next frame. Older pages mount ABOVE, so position shifts
      // by how much the content grew; newer pages mount BELOW, so the pre-load
      // scrollTop is still the right offset (the end-anchor snap is what moved us).
      if (a.dir === 'older') {
        const grew = sc.scrollHeight - a.scrollHeight;
        if (grew > 0 && !holdIosCorrection(virtualizer, grew)) { sc.scrollTop += grew; told(); }
      } else if (!holdIosCorrection(virtualizer, a.scrollTop - sc.scrollTop)) {
        sc.scrollTop = a.scrollTop;
        told();
      }
    }
    requestAnimationFrame(() => { pinExact(); paginationCooldownRef.current = 0; });
  }, [timeline.length]);

  // Pagination bookkeeping only. A timeline growth from loading an older/newer
  // page must NOT be seen as a fresh append by other effects (the new-item
  // settle gate at knownItemIdsRef reads isPaginatingRef), so clear the flag
  // here. Scrolling the tail into view on a genuine new message is handled
  // natively by the virtualizer (followOnAppend) — no manual scroll.
  useWatchEffect(() => {
    const hasNewMessages = timeline.length > prevTimelineLengthRef.current;
    prevTimelineLengthRef.current = timeline.length;
    if (!initialScrollDone) return;
    if (hasNewMessages && isPaginatingRef.current) {
      isPaginatingRef.current = false;
    }
  }, [timeline.length, initialScrollDone]);

  // Initial scroll: authed viewers snap to the live tail; unsigned share-link
  // visitors stay at the top so the thread reads from the beginning.
  useLayoutEffect(() => {
    if (timeline.length === 0 || initialScrollDone) return;
    const edge = initialScrollEdge({
      guest: guest || openAtTop,
      hasExplicitTarget: !!(window.location.hash || highlightQuery),
    });
    if (edge === null) {
      setInitialScrollDone(true);
      return;
    }
    // A branch switch carries its own scroll anchor (placed by the effect
    // below) — opening at the live tail would yank the view away from it.
    if (branchAnchorRef.current?.targetId === conversation?._id?.toString()) {
      setInitialScrollDone(true);
      return;
    }
    const sc = containerRef.current;
    if (sc && edge === "top") {
      // Stay at offset 0. Do not run scrollToEdge's retry ladder: that would
      // keep writing scrollTop=0 for 600ms and fight a guest who started
      // reading downward. End-follow is already off (guestStayAtTop).
      paginationCooldownRef.current = Date.now() + 1000;
      if (timeline.length > 0) virtualizer.scrollToIndex(0, { align: "start" });
      sc.scrollTop = 0;
      lastScrollTopRef.current = 0;
      navScrollProgress.set(0);
      setTimeout(() => {
        paginationCooldownRef.current = 0;
        sc.dispatchEvent(new Event("scroll"));
      }, 1000);
      setInitialScrollDone(true);
      return;
    }
    if (sc) {
      paginationCooldownRef.current = Date.now() + 1000;
      // One shot is not enough: the target offset is computed from believed
      // sizes, which on a cold open are still estimates — as rows measure in,
      // the "end" moves down by whole screens and a single scrollToIndex
      // strands the view mid-conversation (anchorTo:'end' can't rescue it
      // because the tracked offset lags the programmatic write). Re-pin on
      // the settle ladder, then keep pulling while heights keep settling —
      // stopping the moment the reader scrolls somewhere on purpose.
      if (!VLIST_LEGACY) {
        // Held for a while rather than trusted once: height settling has a long
        // tail (late images, fonts), and the hold re-aims on each size change
        // until the reader takes the view.
        scrollToEdgeRef.current('bottom', { bailOnUserScroll: true, holdMs: 8000 });
        lastScrollTopRef.current = sc.scrollTop;
        setTimeout(() => {
          paginationCooldownRef.current = 0;
          sc.dispatchEvent(new Event('scroll'));
        }, 1000);
        setInitialScrollDone(true);
        return;
      }
      scrollToEdgeRef.current('bottom', { bailOnUserScroll: true });
      lastScrollTopRef.current = sc.scrollTop;
      // Height settling has a long tail (late images, fonts, the drift
      // reconciler's 1s ticks), and the virtualizer's own end-anchor misses
      // growth that lands right after a programmatic pull — so hold the pin
      // for a while rather than trusting one ladder pass. Bails permanently
      // the moment the reader scrolls somewhere on purpose.
      const settleStart = Date.now();
      const settleId = setInterval(() => {
        const el = containerRef.current;
        if (!el || userScrolledRef.current || Date.now() - settleStart > 8000) { clearInterval(settleId); return; }
        if (el.scrollHeight - el.scrollTop - el.clientHeight > 20) scrollToEdgeRef.current('bottom', { bailOnUserScroll: true });
      }, 350);
      // Fallback: clear cooldown after virtualizer has had time to measure,
      // then re-run scroll handler so pagination fires if we're already near top.
      setTimeout(() => {
        paginationCooldownRef.current = 0;
        sc.dispatchEvent(new Event('scroll'));
      }, 1000);
    }
    setInitialScrollDone(true);
  }, [timeline.length, highlightQuery, initialScrollDone, virtualizer, guest, openAtTop]);

  // Detect user scroll-up via wheel events (fires synchronously, no race condition
  // with the async scroll event). This ensures userScrolledRef is set before any
  // re-render or auto-correct effect can run. A real wheel-up is also the only
  // thing that arms an older-page load (consumed per load below) — the signal the
  // virtualizer can't forge, which is what keeps loading from running away.
  // Any reader input also cancels the virtualizer's in-flight scroll target
  // (releaseScrollTarget), which would otherwise pull them back to it. Input
  // toward the tail is stamped so the scroll handler can tell the reader's
  // return to the bottom from the virtualizer moving the view.
  useWatchEffect(() => {
    const sc = containerRef.current;
    if (!sc) return;
    const release = () => { releaseScrollTarget(virtualizer); holdRef.current?.release(); };
    const readerEvents = ["touchmove", "pointerdown", "keydown"] as const;
    for (const ev of readerEvents) sc.addEventListener(ev, release, { passive: true });
    const movingDown = () => { readerDownAtRef.current = Date.now(); };
    let touchY: number | null = null;
    const onTouchStart = (e: TouchEvent) => { touchY = e.touches[0]?.clientY ?? null; };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (y == null) return;
      if (touchY != null && y < touchY) movingDown();
      touchY = y;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.isContentEditable || t?.closest?.("input, textarea, select")) return;
      if (["ArrowDown", "PageDown", "End", " "].includes(e.key)) movingDown();
    };
    // A press in the scrollbar gutter (outside the client box) is a drag or a
    // track click; either may end at the bottom.
    const onPointerDown = (e: PointerEvent) => {
      if (e.target !== sc || e.offsetX <= sc.clientWidth) return;
      scrollbarHeldRef.current = true;
      const up = () => {
        scrollbarHeldRef.current = false;
        movingDown();
        window.removeEventListener("pointerup", up, true);
        window.removeEventListener("pointercancel", up, true);
      };
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", up, true);
    };
    sc.addEventListener("touchstart", onTouchStart, { passive: true });
    sc.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("keydown", onKeyDown, true);
    sc.addEventListener("pointerdown", onPointerDown);
    const onWheel = (e: WheelEvent) => {
      release();
      if (e.deltaY > 0) movingDown();
      if (e.deltaY < 0) {
        setUserScrolled(true);
        loadOlderArmedRef.current = true;
        maybeLoadOlderRef.current(); // load older if this scroll-up reached the top
      } else if (e.deltaY > 0) {
        loadNewerArmedRef.current = true;
        maybeLoadNewerRef.current(); // load newer if this scroll-down reached the bottom
      }
    };
    sc.addEventListener('wheel', onWheel, { passive: true });
    return () => {
      sc.removeEventListener('wheel', onWheel);
      sc.removeEventListener("touchstart", onTouchStart);
      sc.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("keydown", onKeyDown, true);
      sc.removeEventListener("pointerdown", onPointerDown);
      for (const ev of readerEvents) sc.removeEventListener(ev, release);
    };
  }, [setUserScrolled, virtualizer]);

  // Bottom-pinning during streaming/new content is native now: anchorTo:'end'
  // re-pins on every item size change when within scrollEndThreshold of the
  // bottom, so the hand-rolled ResizeObserver auto-pin (and its shouldPinToBottom
  // "was I at the bottom?" heuristic) is gone.

  // After a jump (jumpToStart/jumpToEnd) the target page loads and the timeline
  // swaps to the new window. We scroll to the target edge in a *layout* effect —
  // the same commit as the swap, before the browser paints — so the user sees a
  // single jump (old position → edge), never the freshly-loaded content sitting
  // at the old scroll offset. The jumpDirectionRef guard ensures this fires only
  // for a real jump (not the button click or normal pagination); the isLoading
  // guard waits for the real data (the timeline transiently holds stale
  // normal-mode fallback messages while the first page is loading).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (!isJumpReadyToScroll({
      direction: jumpDirectionRef.current,
      hasTimeline: timeline.length > 0,
      isLoadingOlder: paginationPropsRef.current.isLoadingOlder,
      isLoadingNewer: paginationPropsRef.current.isLoadingNewer,
    })) return;
    const dir = jumpDirectionRef.current!;
    jumpDirectionRef.current = null;
    paginationCooldownRef.current = Date.now() + 900;
    setUserScrolled(dir === 'start');
    if (dir === 'end') setGuestStayAtTop(false);

    scrollToEdgeRef.current(dir === 'start' ? 'top' : 'bottom');

    // Indicators were frozen for the whole pending window; snap them to the edge
    // we just landed on so they move in lockstep with this single jump rather
    // than lying ("at the top") while the content was still elsewhere.
    const edgeProgress = dir === 'start' ? 0 : 1;
    if (scrollProgressRef.current) scrollProgressRef.current.style.height = `${edgeProgress * 100}%`;
    navScrollProgress.set(edgeProgress);

    // Release the freeze NOW, in this same commit. The scroll above is
    // synchronous, so the paint that shows the edge also shows the spinner
    // gone and the indicators snapped — truly atomic. Do NOT defer this to a
    // requestAnimationFrame: a hidden/occluded tab never fires one (macOS
    // occlusion tracking), so the jump would land but jumpPending stayed set
    // — stuck spinner, frozen indicators — until the tab was next visible;
    // and under timeline churn a canceled rAF left it stuck forever. The
    // pagination cooldown set above self-expires, which also keeps the
    // scrollToEdge retry tail (100-600ms) from triggering an auto-load.
    setJumpPending(null);
  }, [timeline, virtualizer]);

  // Cancel an in-flight jump (clicking the spinner) — leave the user exactly
  // where they are. Clear jumpDirectionRef FIRST so the completion effect above
  // won't fire a scroll, hide the spinner, then exit target mode (onJumpToEnd).
  // We deliberately do NOT scroll: during a start-jump the on-screen content is
  // still the pre-jump window (the normal subscription is kept alive across the
  // jump — see useConversationMessages — so that window never collapsed), so
  // simply dropping the target overlay leaves scrollTop pointing at the same
  // content. Releasing the freeze lets the indicators recompute to match.
  const handleCancelJump = useCallback(() => {
    jumpDirectionRef.current = null;
    setJumpPending(null);
    paginationCooldownRef.current = Date.now() + 500;
    onJumpToEnd?.();
  }, [onJumpToEnd, setJumpPending]);

  const scrollToHash = useCallback(() => {
    if (!timeline.length || !window.location.hash) return;
    if (targetMessageId && !hasScrolledToTarget.current) return;
    const targetId = window.location.hash.slice(1);
    const itemIndex = timeline.findIndex(item => {
      if (item.type === 'message') {
        return `msg-${item.data._id}` === targetId;
      } else if (item.type === 'commit') {
        return `commit-${item.data.sha}` === targetId;
      }
      return false;
    });
    if (itemIndex >= 0) {
      setUserScrolled(true);
      const item = timeline[itemIndex];
      const msgId = item.type === 'message' ? item.data._id : null;
      // A commit folded into a git row: open the row, then find its card inside.
      const run = item.type === 'commit' ? [...gitRuns.runs].find(([, r]) => r.events.some((e) => e._id === item.data._id))?.[0] : undefined;
      if (run) setExpandedGroups((prev) => (prev.has(run) ? prev : new Set(prev).add(run)));
      const showCard = (tries: number) => {
        const card = containerRef.current?.querySelector(`#${CSS.escape(targetId)}`);
        if (card) card.scrollIntoView({ block: "center" });
        else if (tries < 16) setTimeout(() => showCard(tries + 1), 100);
      };
      setTimeout(() => {
        const row = run ? timeline.findIndex((i) => i.data._id === run) : itemIndex;
        virtualizer.scrollToIndex(row, { align: "center", behavior: run ? "auto" : "smooth" });
        if (run) showCard(0);
        if (msgId) {
          setHighlightedMessageId(msgId);
          setTimeout(() => setHighlightedMessageId(null), 3000);
        }
        history.replaceState(null, "", window.location.pathname + window.location.search);
      }, 100);
    }
  }, [timeline, virtualizer, targetMessageId, gitRuns, setUserScrolled]);

  useWatchEffect(() => {
    scrollToHash();
  }, [timeline.length, virtualizer, targetMessageId]);

  useEventListener("hashchange", () => scrollToHash());

  // Bring the pending search hit into view. One owner for the whole motion:
  // ask the server for the window when the message is not loaded, open the
  // fold it sits in at this density, scroll the virtualizer to its row, then
  // scroll the mark itself into view once the row has rendered its text. A
  // short poll rather than fixed timers, so a slow mount (a long transcript
  // under load) still lands; a hit that never renders a mark (a row the
  // transcript hides, text inside a tag the renderer strips) is skipped in
  // the direction of travel. planActivation (lib/conversationSearch) decides
  // each step; this effect only reads the DOM and acts.
  useWatchEffect(() => {
    void activationTick; void messages; void expandedGroups;
    if (!pendingHitRef.current) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = () => {
      if (cancelled) return;
      const hit = pendingHitRef.current;
      const container = containerRef.current;
      if (!hit || !container) return;
      const jump = jumpRowForMessage(hit.messageId, feedDensity, jumpAggregates);
      const rowIndex = timeline.findIndex((item) => item.type === 'message' && item.data._id === jump.scrollToId);
      // The virtualizer's wrapper, not `#msg-<id>`: command cards, plan and
      // skill blocks and system rows carry no message id, but their marks
      // live inside the wrapper all the same.
      const rowEl = rowIndex >= 0 ? container.querySelector(`[data-index="${rowIndex}"]`) : null;
      const marks = searchMarksIn(rowEl, hit.messageId);
      const loaded = loadedIdsRef.current.has(hit.messageId);
      const now = Date.now();
      if (loaded && hit.loadedAt === undefined) hit.loadedAt = now;
      const step = planActivation(hit, {
        loaded,
        rowIndex,
        expandKey: jump.expandKey,
        expanded: jump.expandKey ? expandedGroups.has(jump.expandKey) : false,
        mounted: !!rowEl,
        markCount: marks.length,
        canJump: !!onJumpToTimestamp,
        elapsedMs: now - hit.startedAt,
        sinceLoadedMs: hit.loadedAt === undefined ? 0 : now - hit.loadedAt,
      });
      switch (step.kind) {
        case "jump":
          hit.jumped = true;
          onJumpToTimestamp?.(hit.timestamp);
          break;
        case "expand":
          setExpandedGroups((prev) => {
            if (prev.has(step.key)) return prev;
            const next = new Set(prev);
            next.add(step.key);
            return next;
          });
          return; // the effect re-runs on expandedGroups
        case "scrollRow":
          setUserScrolled(true);
          virtualizer.scrollToIndex(step.index, { align: "start", behavior: "auto" });
          container.dispatchEvent(new Event('scroll', { bubbles: true }));
          break;
        case "wait":
          break;
        case "dead": {
          const next = skipDeadHit(hit, currentMatchIndexRef.current, matchInstancesRef.current, Date.now());
          if (!next) { pendingHitRef.current = null; return; }
          pendingHitRef.current = next.hit;
          setCurrentMatchIndex(next.index);
          break;
        }
        case "activate": {
          const target = marks[step.markIndex];
          markActive(container, target);
          setActiveHit({ messageId: hit.messageId, localIndex: step.markIndex });
          setUserScrolled(true);
          // Scroll the feed itself (not every ancestor, as scrollIntoView
          // would) so the mark sits in the band the reader can actually see:
          // below the sticky prompt that floats over the top of the feed.
          const placeInBand = () => {
            const c = container.getBoundingClientRect();
            const top = Math.max(c.top, stickyElRef.current?.getBoundingClientRect().bottom ?? c.top);
            const r = target.getBoundingClientRect();
            if (r.top >= top + 8 && r.bottom <= c.bottom - 8) return;
            const goal = top + (c.bottom - top) * 0.4;
            container.scrollTop += r.top + r.height / 2 - goal;
          };
          placeInBand();
          pendingHitRef.current = null;
          // The virtualizer re-measures rows as their content mounts (code
          // blocks, images), and a server jump scrolls to its own center a
          // beat later; either can shove the mark out of view. Look again,
          // until a newer hit takes over or the reader moves the feed
          // themselves. Its own token, not the effect's cancel flag: this
          // effect re-runs on every new message.
          const seq = ++activationSeqRef.current;
          let readerMoved = false;
          const onReader = () => { readerMoved = true; };
          const readerEvents = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
          for (const ev of readerEvents) container.addEventListener(ev, onReader, { passive: true, once: true });
          const settle = (last: boolean) => {
            if (last) for (const ev of readerEvents) container.removeEventListener(ev, onReader);
            if (readerMoved || seq !== activationSeqRef.current || !target.isConnected) return;
            placeInBand();
          };
          for (const ms of [250, 700, 1500, 3000]) setTimeout(() => settle(ms === 3000), ms);
          return;
        }
      }
      // A jump in flight resolves through `messages`, which re-runs this
      // effect; polling it fast only burns the main thread.
      timer = setTimeout(tick, step.kind === "wait" && !loadedIdsRef.current.has(hit.messageId) ? 500 : 100);
    };
    tick();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [activationTick, messages, expandedGroups, timeline, feedDensity]);

  // Keep the active hit painted. Runs after every render while a hit is
  // active (two selector lookups): a row that scrolled out and back, or a
  // message that re-rendered, comes back with plain marks.
  const activeRowIndex = useMemo(() => {
    if (!activeHit) return -1;
    const rowId = jumpRowForMessage(activeHit.messageId, feedDensity, jumpAggregates).scrollToId;
    return timeline.findIndex((item) => item.type === 'message' && item.data._id === rowId);
  }, [activeHit, timeline, feedDensity, jumpAggregates]);
  useWatchEffect(() => {
    const container = containerRef.current;
    if (!activeHit || activeRowIndex < 0 || !container) return;
    const marks = searchMarksIn(container.querySelector(`[data-index="${activeRowIndex}"]`), activeHit.messageId);
    const target = marks[Math.min(activeHit.localIndex, marks.length - 1)];
    if (target && !target.hasAttribute('data-search-active')) markActive(container, target);
  });

  useWatchEffect(() => {
    if (!targetMessageId || timeline.length === 0 || hasScrolledToTarget.current) {
      return;
    }

    const jump = jumpRowForMessage(targetMessageId, feedDensity, jumpAggregates);
    // A target folded inside a turn or a receipt group opens its group, and
    // the settle below lands on the row in the same pass: the row exists
    // folded too, the opening only grows what sits under its head, and the
    // settle re-measures for a while anyway. Waiting for the opened render
    // instead left the jump stranded whenever the groups were reset under
    // it (a window of rows landing at the same moment).
    if (jump.expandKey && !expandedGroups.has(jump.expandKey)) {
      setExpandedGroups((prev) => {
        if (prev.has(jump.expandKey!)) return prev;
        const next = new Set(prev);
        next.add(jump.expandKey!);
        return next;
      });
    }

    const itemIndex = timeline.findIndex(item => {
      if (item.type === 'message') {
        return item.data._id === jump.scrollToId;
      }
      return false;
    });

    if (itemIndex >= 0) {
      hasScrolledToTarget.current = true;
      setUserScrolled(true);
      const container = containerRef.current;
      if (!container) return;

      const targetItem = timeline[itemIndex];
      const scrollToId = jump.scrollToId;
      settleTimelineItemAtOffset(container, virtualizer, itemIndex, 50, {
        // A same-session jump starts on the tail timeline and the target-mode
        // window then replaces it — identity + re-resolution keep the settle
        // on the target row across that swap.
        // The row's own key (rowKeys): a reply drawn while it was written
        // keeps that row's key.
        itemKey: targetItem?.type === "message" ? String(getItemKey(itemIndex)) : undefined,
        resolveIndex: () =>
          timelineRef.current.findIndex(
            (item: any) => item.type === "message" && item.data._id === scrollToId,
          ),
        onSettled: () => {
          setHighlightedMessageId(scrollToId);
          setTimeout(() => setHighlightedMessageId(null), 3000);
          if (window.location.hash) {
            history.replaceState(null, "", window.location.pathname + window.location.search);
          }
          onTargetSettledRef.current?.(targetMessageId, targetNonce);
        },
      });
    }
  }, [targetMessageId, targetNonce, timeline, getItemKey, virtualizer, feedDensity, jumpAggregates, expandedGroups]);

  // Land a branch switch scroll-stable: once the target conversation renders,
  // find the fork-point message (same message_uuid — fork copies preserve it)
  // and restore it to the viewport offset captured at click time. Everything
  // above the fork point is identical between branches, so the switch reads as
  // "only the content below the fork changed". If the fork point is outside
  // the target's loaded window, jump the window to the fork point's timestamp
  // (also preserved by the copy) and place the anchor when that window lands.
  // Layout effect so the placement happens in the same commit that gated the
  // initial snap-to-bottom above — no bottom-flash in between.
  useLayoutEffect(() => {
    const anchor = branchAnchorRef.current;
    if (!anchor) return;
    if (Date.now() - anchor.at > 15000) {
      // Stale capture from a switch that never landed — don't ambush a later visit.
      branchAnchorRef.current = null;
      return;
    }
    const convId = conversation?._id?.toString();
    if (!convId) return;
    if (convId !== anchor.targetId) {
      // Wandered off to an unrelated conversation — drop the anchor.
      if (convId !== anchor.sourceId) branchAnchorRef.current = null;
      return;
    }
    const itemIndex = timeline.findIndex(
      (item) => item.type === "message" && item.data.message_uuid === anchor.messageUuid
    );
    if (itemIndex >= 0) {
      branchAnchorRef.current = null;
      const container = containerRef.current;
      if (!container) return;
      setUserScrolled(true);
      settleTimelineItemAtOffset(container, virtualizer, itemIndex, anchor.offset, { initialDelayMs: 0 });
    } else if (!timeline.some((item) => item.type === "message")) {
      // The target's window has not loaded yet (a branch never opened here):
      // wait for it. A jump is a fixed window with no live tail, so jumping now
      // froze a branch whose fork point its own window holds.
      return;
    } else if (!anchor.jumped) {
      anchor.jumped = true;
      // No window-jump available (embedded views) — fall back to the default landing.
      if (onJumpToTimestamp) onJumpToTimestamp(anchor.timestamp);
      else branchAnchorRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation?._id, timeline, virtualizer, onJumpToTimestamp, setUserScrolled]);

  // Cycle the three local feed densities; the LLM views stay dropdown-only.
  // Bound through the shortcut registry (not a raw keydown) so the key combo, this
  // handler, and every tooltip / help-panel mention all read from one definition —
  // rebind 'conv.cycleDensity' once and the binding and its docs move together.
  usePaneShortcutAction('conv.cycleDensity', useCallback(() => {
    if (!foldWorkingTurns) setDensity(FEED_DENSITY_CYCLE[(FEED_DENSITY_CYCLE.indexOf(feedDensity) + 1) % FEED_DENSITY_CYCLE.length]);
  }, [feedDensity, foldWorkingTurns, setDensity]));

  // A hosted conversation is called by the hosted rule (its ask until the
  // assistant names it), so a turn that failed before naming it never reads
  // "New Session".
  const title = isHostedAgentType(conversation?.agent_type)
    ? hostedTitle(conversation as any, null, () => firstUserPromptOf(messages)) || conversationTitle(null)
    : cleanTitle(conversation?.title || untitledSessionName({}, firstUserPromptOf(messages)) || "New Session");
  const truncatedTitle = title.length > 60 ? title.slice(0, 57) + "..." : title;
  const latestMessageTimestamp = useMemo(() => {
    for (let i = timeline.length - 1; i >= 0; i--) {
      const item = timeline[i];
      if (item.type === 'message' && (item.data as Message).role !== 'system') {
        return item.timestamp;
      }
    }
    return undefined;
  }, [timeline]);
  // ConversationView stays mounted across session switches. Stamp the last
  // moment we saw this row producing so a mid-turn session whose loaded tail
  // is days old is not labeled "3d ago" under a response that just landed.
  const lastLiveAtRef = useRef({ id: "", at: 0 });
  const convIdForLive = conversation?._id ? String(conversation._id) : "";
  if (lastLiveAtRef.current.id !== convIdForLive) lastLiveAtRef.current = { id: convIdForLive, at: 0 };
  if (isProducingAgentStatus(managedSession?.agent_status)) lastLiveAtRef.current.at = Date.now();
  const lastActivityAt = Math.max(latestMessageTimestamp ?? 0, lastLiveAtRef.current.at)
    || conversation?.updated_at
    || conversation?.started_at
    || 0;
  const lastMessageRole = useMemo(() => {
    for (let i = timeline.length - 1; i >= 0; i--) {
      const item = timeline[i];
      if (item.type === 'message' && (item.data as Message).role !== 'system') {
        return (item.data as Message).role;
      }
    }
    return undefined;
  }, [timeline]);
  // What is in flight, for the "working" status line: a multi-minute deploy
  // reads as "Working · 3:14 · running deploy.sh". The composer prefers the
  // row's server side activity stamp; this is its fallback from the loaded
  // timeline. See deriveRunningPhrase.
  // A hosted conversation says its step in the assistant's own words, and a
  // step parked on an approval as waiting for the person's go-ahead.
  // Read from the transcript and the decision row (lib/hostedApproval), never
  // the lagging permission_blocked status alone: once the store holds an
  // answer the step reads in progress, not "Waiting for your go-ahead".
  const isHostedConv = isHostedAgentType(conversation?.agent_type);
  // The selector runs on every store write: derive only when one of its two
  // inputs changed identity, never on a heartbeat.
  const hostedApprovalMemoRef = useRef<{ msgs: unknown; decisions: unknown; id: string; out: HostedApprovalState } | null>(null);
  const hostedApproval = useInboxStore((st): HostedApprovalState => {
    if (!isHostedConv || !conversation?._id) return "none";
    const id = String(conversation._id);
    const msgs = st.messages[id];
    const decisions = st.sessionDecisions;
    const memo = hostedApprovalMemoRef.current;
    if (memo && memo.msgs === msgs && memo.decisions === decisions && memo.id === id) return memo.out;
    const out = hostedApprovalState(msgs as Message[] | undefined, Object.values(decisions) as any[], id);
    hostedApprovalMemoRef.current = { msgs, decisions, id, out };
    return out;
  });
  const hostedStatusParked = managedSession?.agent_status === "permission_blocked";
  const hostedAsking = isHostedConv ? hostedAsks(hostedApproval, hostedStatusParked) : null;
  // The parked turn's decision row has not landed yet: hold the card's place.
  const hostedCardPending = hostedApproval === "pending" && hostedStatusParked;
  // The answer to this conversation's parked approval, while the transcript
  // still ends on the parked call: the card was answered (the store's row
  // says so at once) and the turn has not moved on yet. The settled card
  // holds its place meanwhile. Its label is the stored one (APPROVAL_ANSWERS).
  const hostedSettledAnswer = hostedApprovalAnswer(hostedApproval);
  // A hosted conversation's own approval, drawn in the transcript right
  // after the step it belongs to rather than docked above the composer, where
  // a short transcript left a screen of empty paper between the two and the
  // card read as a second input. The queue's stepper keeps the decision sheet.
  const hostedOwnCard = !!decisionItem && isHostedAgentType(conversation?.agent_type) && !decisionStepper && decisionItem.source === "decide";
  // A permission ask (`cast decide --run`) is the same inline approval in any
  // conversation: the question and Yes / Not now, never a docked sheet.
  const runAsk = useInboxStore((st) => !!decisionItem?.decisionId && !!st.sessionDecisions[decisionItem.decisionId]?.run);
  const inlineApproval = hostedOwnCard || (runAsk && !decisionStepper && decisionItem?.source === "decide");
  const runningPermission = useRunningPermission(conversation?._id ? String(conversation._id) : undefined);
  const hostedTailCard = !conversation || onSendOverride ? null
    : inlineApproval ? (runAsk ? <PermissionAskCard key={decisionItem!.key} item={decisionItem!} /> : <HostedApprovalCard key={decisionItem!.key} item={decisionItem!} keys />)
    // A Yes still running: one line holds the card's place until the result lands.
    : runningPermission ? <PermissionRecordLine question={runningPermission.question} outcome="running" className="pt-4" />
    // The turn parked on an approval before its decision row arrived: hold
    // the card's place in one quiet line.
    : !decisionItem && hostedSettledAnswer ? <HostedApprovalSettled label={hostedSettledAnswer} />
    : !decisionItem && hostedCardPending ? <HostedApprovalPending />
    : null;
  const workingPhrase = useMemo(
    () => (hostedAsking === null ? deriveRunningPhrase(timeline) : deriveHostedRunningPhrase(timeline, hostedAsking)),
    [timeline, hostedAsking],
  );
  // Clock for the liveness booleans below. Re-renders THIS whole view only when
  // one of them would flip (45s / 5min since last activity; 30s / 120s of age),
  // not on every tick — an unconditional 10s ticker re-rendered the entire
  // conversation view (60–250ms) forever, for three booleans.
  const startedAtForClock = conversation?.started_at ?? 0;
  const now = useNowWhen(
    (t) => {
      const idle = t - lastActivityAt;
      const age = t - startedAtForClock;
      return `${idle < 45 * 1000 ? 1 : 0}${idle < 5 * 60 * 1000 ? 1 : 0}${age < SESSION_STARTING_GRACE_MS ? 1 : 0}${age < 120_000 ? 1 : 0}`;
    },
    10_000,
  );
  const relativeTime = useRelativeTime();
  const isSessionConnected = !!conversation && conversation.status === "active" && (now - lastActivityAt) < 5 * 60 * 1000;
  const isWorking = !processStopped && isSessionConnected && (now - lastActivityAt) < 45 * 1000 && lastMessageRole === "assistant";
  const isConversationLive = isWorking;
  // Only a row that says it is not connected (sessionRowFromSummary), and
  // never a hosted conversation (sessionDisconnected).
  const isSessionDisconnected = sessionDisconnected({
    active: !!conversation && conversation.status === "active",
    isConnected: managedSession?.is_connected,
    recentlyMoved: isSessionConnected,
    agentType: conversation?.agent_type,
  });
  const sessionAge = now - (conversation?.started_at ?? 0);
  const isNewEmptySession = !!conversation && conversation.status === "active" && (conversation.message_count ?? 0) === 0;
  // A fresh fork has messages but no daemon yet — give it the same
  // "Starting session…" → "Ready" lifecycle above the input as a new session.
  const isFreshFork = !!conversation && conversation.status === "active" && !!conversation.forked_from && sessionAge < 120_000;
  // Same Starting…/Ready rule the inbox row renders, so the two never disagree
  // (see lib/sessionLifecycle). The < 120_000 visibility gate keeps the affordance
  // off an old-but-still-empty session — past it, it's just a normal live session.
  // The fresh-launch landing blank starts nothing until its first send.
  const idleLandingStub = useInboxStore((st) => isIdleLandingStub(st, conversation?._id));
  const isFreshSession = (isNewEmptySession && !idleLandingStub) || isFreshFork;
  const sessionStartup = sessionStartupState({ isConnected: managedSession?.is_connected, ageMs: sessionAge });
  const isSessionStarting = isFreshSession && sessionStartup === "starting";
  const isSessionReady = isFreshSession && sessionStartup === "ready" && sessionAge < 120_000;

  // The header dropdown's single "Restart session" action. One click drives both
  // recovery codepaths (resume-first, then a forced rebuild if it doesn't come
  // live) so a session is never left dead — see useSessionRestart. "Live" is any
  // authoritative sign the session is up: daemon-connected, the agent active, or
  // recent assistant activity.
  const restartLive =
    !!managedSession?.is_connected ||
    isConversationLive ||
    isThinking ||
    isActiveAgentStatus(managedSession?.agent_status as LiveAgentStatus | undefined);
  const restartGhostContext = useCallback(
    () => (conversation?._id ? ghostRestartContextFor(conversation._id) : {}),
    [conversation?._id],
  );
  const onRestartRestored = useCallback(
    (res: unknown) => (conversation?._id ? followRestoredConversation(res, conversation._id) : false),
    [conversation?._id],
  );
  const restartNotify = useCallback((kind: "success" | "error" | "info", message: string) => {
    if (kind === "error") toast.error(message);
    else if (kind === "success") toast.success(message);
    else toast(message);
  }, []);
  const {
    restart: handleRestartSession,
    isRestarting: isHeaderRestarting,
    phase: restartPhase,
    stage: restartStripStage,
    failure: restartFailure,
    startedAt: restartStartedAt,
  } = useSessionRestart({
    conversationId: conversation?._id ?? "",
    isLive: restartLive,
    ghostContext: restartGhostContext,
    onRestored: onRestartRestored,
    notify: restartNotify,
  });

  const togglePublicProfilePin = () => {
    if (!conversation || !isOwner) return;
    const pinned = !!conversation.profile_pinned_at;
    void (pinned ? unpinFromProfile({ conversation_id: conversation._id as any }) : pinToProfile({ conversation_id: conversation._id as any }))
      .then(() => toast.success(pinned ? "Removed from your public profile" : "Pinned — this session is now public on your profile"))
      .catch((error) => { captureException(error); toast.error(error instanceof Error ? error.message : "Failed to update profile pin"); });
  };

  const codeRouter = useRouter();
  const codeRepository = conversation ? sessionRepository(conversation) : null;
  // A cloud agent session's actions (Create PR, Apply, Archive), in the palette as in the header and the session menu.
  const cloudAgentActions = useCloudAgentActions(conversation?._id, effectiveIsOwner);
  // A session with an agent process of its own (not a cloud agent's): the one a restart or a resume command reaches.
  // A share guest has no machine for a resume command to run on, and the hosted assistant has no process at all.
  const hasLocalAgent = !guest && !!conversation?.session_id && !cloudAgentActions.cloud && !isHostedAgentType(conversation?.agent_type);
  const { turnRunning: headerTurnRunning, stopTurn: stopTurnFromHeader, canFinish, requestDone, dialogs: stopDialogs } = useSessionStopControls({ conversationId: conversation?._id, owner: !!isOwner && hasLocalAgent, canEscape: !!effectiveIsOwner && hasLocalAgent, active: conversation?.status === "active", agentStatus: managedSession?.agent_status, disconnected: isSessionDisconnected, isThinking, isConversationLive, sendEscape: handleSendEscape });
  const knownPrIds = useKnownPullRequestIds(codeRepository, messages as any, pullRequests, linkedPullRequests, transcriptOutcomes);
  const { globalToolResultMap, globalImageMap, globalFileMap, filePathBase, filePathCtx } = useToolResultMaps({ conversation, codeRepository, pullRequestIds: knownPrIds, foreign: !effectiveIsOwner || guest });
  const t = useT();
  const cleanChatOffered = canSetCleanChat(conversation, isOwner && !guest);
  const toggleCleanChat = () => { if (conversation?._id) useInboxStore.getState().setSessionCleanChat(String(conversation._id), !cleanChatOn); };
  usePaletteSessionCommands(conversation?._id, [
    { key: "view_stop", label: "Stop turn", icon: PaletteStop, available: headerTurnRunning, run: stopTurnFromHeader },
    ...cloudAgentActions.palette,
    { key: "view_restart", label: "Restart session", icon: PaletteRestart, available: !!isOwner && hasLocalAgent, run: handleRestartSession },
    { key: "view_profile_pin", label: conversation?.profile_pinned_at ? "Unpin from public profile" : "Pin to public profile", icon: PalettePin, available: !!isOwner, run: togglePublicProfilePin },
    { key: "view_header_pin", label: headerPinned ? "Unpin from header" : "Pin to header", icon: headerPinned ? PinOff : PalettePin, available: headerPinsOn && !guest, run: () => toggleHeaderPin("session", String(conversation!._id)) },
    { key: "view_huddle", label: "Huddle with this session", icon: Headphones, available: !guest && callsAvailable, run: huddleWithSession },
    { key: "view_owners", label: "Owners…", icon: Users, available: !guest && ownersModel, run: () => setOwnersSheetOpen(true) },
    { key: "view_editor", label: "Open project in editor", icon: FolderTree, available: !guest && !!filePathBase, run: () => openInEditor({ path: filePathBase!, ctx: filePathCtx }) },
    { key: "view_handed_from", label: "Open the session this was handed off from", icon: ArrowRightLeft, available: !guest && !!handedOffFrom, run: () => navigateToSession(handedOffFrom!.conversation_id) },
    { key: "view_handed_to", label: "Open the session this continued in", icon: ArrowRightLeft, available: !guest && !!handedOffTo, run: () => navigateToSession(handedOffTo!.conversation_id) },
    { key: "view_forked_from", label: "Open the session this was forked from", icon: PaletteBranch, available: !guest && !!conversation?.forked_from_details, run: () => navigateToSession(conversation!.forked_from_details!.conversation_id) },
    { key: "view_copy_all", label: "Copy all messages", icon: PaletteCopy, run: handleCopyAll },
    { key: "view_resume_claude", label: "Copy Claude resume command", icon: PaletteCopy, available: hasLocalAgent, run: () => { void handleCopyResumeCommand("claude"); } },
    { key: "view_resume_codex", label: "Copy Codex resume command", icon: PaletteCopy, available: hasLocalAgent, run: () => { void handleCopyResumeCommand("codex"); } },
    { key: "view_tmux", label: "Copy tmux attach command", icon: PaletteCopy, available: !!managedSession?.tmux_session, run: copyTmuxAttach },
    { key: "view_ask", label: "Ask this session…", icon: PaletteAsk, shortcutAction: "conv.ask", available: !guest, run: openAskPanel },
    { key: "view_search", label: "Search in conversation", icon: PaletteSearch, run: () => { setIsLocalSearchOpen(true); setLocalSearchQuery(""); setTimeout(() => localSearchInputRef.current?.focus(), 0); } },
    { key: "view_clean_chat", label: cleanChatOn ? t("Turn off clean chat") : t("Turn on clean chat"), icon: PaletteChat, available: cleanChatOffered, run: toggleCleanChat },
    { key: "view_thinking", label: showThinking ? "Hide thinking" : "Show thinking", icon: PaletteEye, shortcutAction: "conv.toggleThinking", available: hasAnyThinking, run: () => setShowThinking(s => !s) },
    { key: "view_context", label: showSessionContext ? "Hide schedule and plan" : "Show schedule and plan", icon: PaletteEye, available: minimalStyle, run: () => updateUI({ show_session_context: !showSessionContext }) },
    { key: "view_sticky", label: stickyDisabled ? "Enable sticky headers" : "Disable sticky headers", icon: PalettePin, run: () => { updateUI({ sticky_headers_disabled: !stickyDisabled }); setStickyMsgVisible(false); setActiveStickyMsg(null); } },
    { key: "view_source", label: "Browse repository source", icon: PaletteBranch, available: !!codeRepository, run: () => { if (codeRepository) codeRouter.push(repoTreeHref(codeRepository, conversation?.git_branch || "HEAD")); } },
    { key: "view_history", label: "Browse commit history", icon: PaletteBranch, available: !!codeRepository, run: () => { if (codeRepository) codeRouter.push(repoCommitsHref(codeRepository, conversation?.git_branch || "HEAD")); } },
    { key: "view_diff", label: diffExpanded ? "Hide git diff" : "Show git diff", icon: PaletteBranch, available: !!conversation?.git_branch, run: () => setDiffExpanded(s => !s) },
    { key: "view_branches", label: "Branch map", icon: PaletteBranch, shortcutAction: "conv.toggleTree", available: !!isOwner, run: toggleMap },
    { key: "view_density", label: "Cycle message density", icon: PaletteRows, shortcutAction: "conv.cycleDensity", available: !foldWorkingTurns, run: () => setDensity(DENSITY_OPTIONS[(DENSITY_OPTIONS.findIndex(o => o.value === density) + 1) % DENSITY_OPTIONS.length].value) },
  ]);
  // What this transcript is nested in, plus itself: the bound a reveal band
  // in it checks before showing a conversation (lib/revealHost).
  const revealAncestry = useRevealAncestryWith(conversation?._id ?? "");
  const inRevealBand = useContext(RevealInBandCtx);
  const [bandComposerOpen, openBandComposer] = useBandComposer(!!conversation?.draft_message, messageInputRef);
  // Which conversation this transcript draws, for the voice that reads in it (lib/readAloud/transcripts).
  const transcriptRef = useTranscriptShows(effectiveConversationId);
  // Keyed on the conversation as well as the band: one instance of this view
  // serves every session the inbox selects, and a fold left over from the
  // session that hosted a band used to follow the reader to the next one.
  const hostingReveal = useHostsReveal(headerRef, "[data-cc-conversation]", effectiveConversationId);
  // The pinned prompt floats over the top of the transcript; while a band is
  // open here it would cover the band's close strip, so it steps aside.
  const showSticky = stickyMsgVisible && !!activeStickyMsg && !hostingReveal;
  const stickyCmd = activeStickyMsg ? stickyCommand(activeStickyMsg.content) : null;
  const { browserRowMap, lastBrowserPage, browserSession, chatWakeMap } = useBrowserAndWakeRows({ conversation, globalToolResultMap, managedSession, userMsgKindMap });
  const { sessionGalleryItems } = useSessionImages({ deferredQueriesEnabled, conversation });
  const { taskSubjectMap, taskRecordMap } = useConversationTaskMaps({ conversation, deferredQueriesEnabled });

  // Whether the agent's turn after a row ended without a word: it started
  // working and the next row that starts a turn came before any assistant
  // text. Rows delivered together before it started are one batch, answered
  // by the same turn. False while nothing has followed yet.
  const turnEndedSilent = (index: number): boolean => {
    let started = false;
    for (let i = index + 1; i < timeline.length; i++) {
      const item = timeline[i];
      if (item?.type !== "message") continue;
      const m = item.data as Message;
      if (m.role === "assistant") {
        if (m.content?.trim()) return false;
        started = true;
      } else if (m.role === "user" && started && userMsgKindMap.get(m._id)?.kind !== "tool_results_only") return true;
    }
    return false;
  };
  // The person's own words before a row: what a hosted notice's Try again sends.
  const lastPersonWords = (index: number): string | undefined => {
    for (let i = index - 1; i >= 0; i--) {
      const item = timeline[i];
      if (item?.type !== "message") continue;
      const m = item.data as Message;
      if (m.role !== "user") continue;
      const kind = userMsgKindMap.get(m._id)?.kind ?? "normal";
      if (kind !== "normal" && kind !== "direct_user") continue;
      const text = m.content?.trim();
      if (text) return text;
    }
    return undefined;
  };

  // Caches for renderItem's per-row derived props (see the assistant branch).
  // Keyed by the message row object, which the store keeps identity-stable
  // until the message itself changes; entries validate against the inputs
  // they were derived from, and reuse the previous array when its contents
  // did not change (a new timeline array from an unrelated append must not
  // hand every row a fresh runMessageIds).
  const assistantRowCacheRef = useRef(new WeakMap<Message, { timeline: TimelineItem[]; messageAuthors: typeof messageAuthors; showThinking: boolean; isFirstInSequence: boolean; runMessageIds: string[] }>());
  // The message an assistant row at `index` continues: the previous VISIBLE
  // non-commit item, skipping invisible assistant messages (content only
  // system tags, no tool calls/thinking/images). Null when that item is not a
  // message.
  const previousVisibleMessage = (index: number): Message | null => {
    let prevIdx = index - 1;
    while (prevIdx >= 0) {
      const checkItem = timeline[prevIdx];
      if (checkItem.type === 'commit') { prevIdx--; continue; }
      if (checkItem.type !== 'message') break;
      const checkMsg = checkItem.data as Message;
      if (checkMsg.role !== 'assistant') break;
      if (assistantParts({ ...checkMsg, toolCalls: checkMsg.tool_calls }, showThinking).visible) break;
      prevIdx--;
    }
    const prevItem = prevIdx >= 0 ? timeline[prevIdx] : null;
    return prevItem?.type === 'message' ? (prevItem.data as Message) : null;
  };
  const assistantRowDerived = (msg: Message, index: number) => {
    const cache = assistantRowCacheRef.current;
    const hit = cache.get(msg);
    if (hit && hit.timeline === timeline && hit.messageAuthors === messageAuthors && hit.showThinking === showThinking) return hit;
    // Find previous VISIBLE non-commit assistant item to determine if this is first in assistant sequence
    const prevMsg = previousVisibleMessage(index);
    const isFirstInSequence = !prevMsg || prevMsg.role !== "assistant" || !sameMessageAuthor(prevMsg, msg, messageAuthors) || msg.timestamp - prevMsg.timestamp > GROUP_WINDOW_MS;
    // Compute all message IDs in the current run (for sharing)
    let runMessageIds: string[] = [];
    for (let i = index; i >= 0; i--) {
      const checkItem = timeline[i];
      if (!checkItem) break;
      if (checkItem.type !== 'message') continue;
      const checkMsg = checkItem.data as Message;
      if (checkMsg.role === "user") break;
      if (checkMsg.role === "assistant") runMessageIds.unshift(checkMsg._id);
    }
    for (let i = index + 1; i < timeline.length; i++) {
      const checkItem = timeline[i];
      if (!checkItem) break;
      if (checkItem.type !== 'message') continue;
      const checkMsg = checkItem.data as Message;
      if (checkMsg.role === "user") break;
      if (checkMsg.role === "assistant") runMessageIds.push(checkMsg._id);
    }
    if (hit && sameStringArray(hit.runMessageIds, runMessageIds)) runMessageIds = hit.runMessageIds;
    const entry = { timeline, messageAuthors, showThinking, isFirstInSequence, runMessageIds };
    cache.set(msg, entry);
    return entry;
  };
  // The reply being written, drawn as the assistant text row its message will
  // be: that message's author and model are the turn's, so the newest
  // assistant message's; the header follows assistantRowDerived's rule.
  const replyStreamAuthor = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "assistant") return messages[i];
    return null;
  }, [messages]);
  const renderReplyStream = (item: Extract<TimelineItem, { type: 'reply_stream' }>, index: number) => {
    const agentType = replyStreamAuthor ? messageAuthors.get(replyStreamAuthor._id) : conversation?.agent_type;
    const model = replyStreamAuthor?.model;
    const prevMsg = previousVisibleMessage(index);
    const isFirstInSequence = !prevMsg || prevMsg.role !== "assistant" || messageAuthors.get(prevMsg._id) !== agentType || prevMsg.model !== model || item.timestamp - prevMsg.timestamp > GROUP_WINDOW_MS;
    return (
      <ReplyStreamTail
        key={item.data._id}
        conversationId={convexConvId!}
        density={feedDensity === "condensed" ? "condensed" : "full"}
        showHeader={isFirstInSequence}
        agentType={agentType}
        model={model}
        agentNameToChildMap={agentNameToChildMap}
      />
    );
  };
  const toolResultsCacheRef = useRef(new WeakMap<Message, { globalToolResultMap: typeof globalToolResultMap; results: ToolResult[] | undefined }>());
  const relevantToolResultsFor = (msg: Message): ToolResult[] | undefined => {
    const cache = toolResultsCacheRef.current;
    const hit = cache.get(msg);
    if (hit && hit.globalToolResultMap === globalToolResultMap) return hit.results;
    let results = msg.tool_calls
      ?.map(tc => msg.tool_results?.find((tr) => tr.tool_use_id === tc.id) || globalToolResultMap[tc.id])
      .filter((tr): tr is ToolResult => tr !== undefined);
    if (hit && hit.results && results && hit.results.length === results.length && hit.results.every((r, i) => r === results![i])) results = hit.results;
    cache.set(msg, { globalToolResultMap, results });
    return results;
  };

  // Same identity discipline for the condensed/compact per-row objects: a fresh
  // `{entries, expanded, onToggle}` per render re-rendered every visible row on
  // every virtualizer pass in condensed view.
  const receiptCacheRef = useRef(new WeakMap<Message, { entries: ReceiptEntry[]; expanded: boolean; toggleReceipt: typeof toggleReceipt; value: CondensedReceipt | undefined }>());
  const condensedReceiptFor = (msg: Message, entries: ReceiptEntry[], expanded: boolean): CondensedReceipt | undefined => {
    if (!entries.length) return undefined;
    const cache = receiptCacheRef.current;
    const hit = cache.get(msg);
    if (hit && hit.entries === entries && hit.expanded === expanded && hit.toggleReceipt === toggleReceipt) return hit.value;
    const value = { entries, expanded, onToggle: () => toggleReceipt(msg._id) };
    cache.set(msg, { entries, expanded, toggleReceipt, value });
    return value;
  };
  const collapseHandlerCacheRef = useRef(new WeakMap<Message, { turnKey: string; toggleGroup: typeof toggleGroup; fn: () => void }>());
  const collapseTurnHandlerFor = (msg: Message, turnKey: string) => {
    const cache = collapseHandlerCacheRef.current;
    const hit = cache.get(msg);
    if (hit && hit.turnKey === turnKey && hit.toggleGroup === toggleGroup) return hit.fn;
    const fn = () => toggleGroup(turnKey);
    cache.set(msg, { turnKey, toggleGroup, fn });
    return fn;
  };

  // A client that forks natively copies its whole context (grok), so its fork
  // control is offered on the latest message only; rebuild/API clients fork
  // from any message. The tip is the last timeline message carrying a uuid.
  const forkAnyMessage = agentForksFromAnyMessage(conversation?.agent_type);
  const forkTipUuid = useMemo(() => {
    if (forkAnyMessage) return undefined;
    for (let i = timeline.length - 1; i >= 0; i--) {
      const it = timeline[i];
      if (it.type === 'message' && it.data.message_uuid) return it.data.message_uuid;
    }
    return undefined;
  }, [forkAnyMessage, timeline]);
  // One agent-feature offer per thread, under the newest assistant message that
  // makes the case for a feature the viewer has off everywhere: the agent
  // stopping on a question, drawing a chart in text, pointing at a local HTML
  // file, or another agent's canvas or page showing what the feature makes.
  // Read from the messages themselves (lib/featureMoments); no model call.
  const offeredFeatures = useOfferedFeatures(MOMENT_FEATURES);
  const momentAwaitsHuman = !!managedSession?.agent_status && AWAITING_HUMAN.has(managedSession.agent_status);
  const momentWorking = managedSession?.agent_status === "working" || managedSession?.agent_status === "thinking";
  const featureMoment = useMemo(() => {
    if (!offeredFeatures || isHostedAgentType(conversation?.agent_type)) return null;
    const messages: { id: string; text: string }[] = [];
    for (const it of timeline) {
      if (it.type === 'message' && it.data.role === 'assistant' && typeof it.data.content === 'string') {
        messages.push({ id: it.data._id, text: it.data.content });
      }
    }
    const offered = new Set(offeredFeatures.split(" "));
    return pickFeatureMoment(messages, { needsInput: momentAwaitsHuman, working: momentWorking }, (slug) => offered.has(slug));
  }, [offeredFeatures, timeline, momentAwaitsHuman, momentWorking, conversation?.agent_type]);
  const forkHandlerFor = (messageUuid: string | undefined) =>
    forkHandler && (forkAnyMessage || (!!messageUuid && messageUuid === forkTipUuid)) ? forkHandler : undefined;

  const commitCard = (commit: Commit) => (
    <CommitCard
      key={commit._id}
      sha={commit.sha}
      message={commit.message}
      timestamp={commit.timestamp}
      filesChanged={commit.files_changed}
      insertions={commit.insertions}
      deletions={commit.deletions}
      authorName={commit.author_name}
      authorEmail={commit.author_email}
      repository={commit.repository}
      files={commit.files}
    />
  );
  const prCard = (pr: PullRequest) => (
    <PRCard
      key={pr._id}
      _id={pr._id}
      number={pr.number}
      title={pr.title}
      body={pr.body}
      state={pr.state}
      repository={pr.repository}
      author_github_username={pr.author_github_username}
      head_ref={pr.head_ref}
      base_ref={pr.base_ref}
      additions={pr.additions}
      deletions={pr.deletions}
      changed_files={pr.changed_files}
      commits_count={pr.commits_count}
      files={pr.files}
      created_at={pr.created_at}
      updated_at={pr.updated_at}
      merged_at={pr.merged_at}
    />
  );
  // A commit or pull request folded into a git row keeps its card, with its files, when the row opens.
  const linkedCard = (id: string) => {
    const commit = allCommits.find((c) => c._id === id);
    if (commit) return commitCard(commit);
    const pr = allPullRequests.find((p) => p._id === id);
    return pr ? prCard(pr) : null;
  };
  const renderItem = (item: TimelineItem, index: number, insidePass = false): React.ReactNode => {
    if (!item || index < 0 || index >= timeline.length) return null;
    if (item.type === 'reply_stream') return renderReplyStream(item, index);
    if (isGitItem(item)) {
      const row = item.data;
      if (gitRuns.folded.has(row._id)) return null;
      const run = gitRuns.runs.get(row._id);
      if (!run && item.type === 'commit') return commitCard(item.data);
      if (!run && item.type === 'pull_request') return prCard(item.data);
      return (
        <div key={row._id} className="mx-auto conv-col px-2 sm:px-4 py-0.5" title="This session's own git activity, and events on the pull request it shepherds">
          {run ? (
            <ExternalEventGroupRow group={run} density="transcript" open={expandedGroups.has(row._id)} onToggle={() => toggleReceipt(row._id)} renderMember={linkedCard} />
          ) : (
            <ExternalEventRow
              event={externalEventRowToExternalEvent(row as ExternalEventRecord)}
              density="transcript"
              omitRefs={["session_id"]}
            />
          )}
        </div>
      );
    }

    const msg = item.data as Message;
    if (drawsNothing(msg, index, insidePass)) return null;
    // Turns the agent passed on: one gray line on the first wake, opening to
    // the rows it stands for, each in its own place.
    const passRun = insidePass ? undefined : passRuns.runs.get(msg._id);
    if (passRun) {
      const open = expandedGroups.has(passRun.head);
      return <PassLine key={msg._id} run={passRun} open={open} onToggle={toggleReceipt}>{open && renderItem(item, index, true)}</PassLine>;
    }
    if (msg.role === "system") {
      return <SystemBlock key={msg._id} content={msg.content || ""} subtype={msg.subtype} timestamp={msg.timestamp} messageUuid={msg.message_uuid} messageId={msg._id} conversationId={conversation?._id} onStartShareSelection={startShareSelection} />;
    }

    if (msg.role === "user") {
      const kind = userMsgKindMap.get(msg._id) ?? { kind: 'normal' as const };
      switch (kind.kind) {
        case 'session_handoff':
          return <SessionHandoffCard key={msg._id} handoff={kind.handoff} source={handedOffFrom} timestamp={msg.timestamp} convLink={convLink} navigateToSession={navigateToSession} />;
        case 'context_recovery':
          return <ContextRecoveryDivider key={msg._id} recovery={kind.recovery} timestamp={msg.timestamp} />;
        case 'tool_results_only':
        case 'compaction_prompt':
        case 'noise':
        case 'empty':
        case 'poll_response':
          return null;
        case 'command': {
          const cmdSender = resolveMsgSender(msg);
          return <CommandMessageBlock key={msg._id} messageId={msg._id} content={msg.content!} expansion={commandExpansionMap.byCommand.get(msg._id)} timestamp={msg.timestamp} userName={cmdSender.name} avatarUrl={cmdSender.image} agentType={conversation?.agent_type} />;
        }
        case 'bash_input': {
          const bashSender = resolveMsgSender(msg);
          const paired = commandExpansionMap.bashByInput.get(msg._id);
          return <BashCommandBlock key={msg._id} messageId={msg._id} command={kind.command} stdout={paired?.stdout} stderr={paired?.stderr} timestamp={msg.timestamp} userName={bashSender.name} avatarUrl={bashSender.image} />;
        }
        case 'bash_output': {
          if (commandExpansionMap.consumed.has(msg._id)) return null;
          const bashSender = resolveMsgSender(msg);
          return <BashCommandBlock key={msg._id} messageId={msg._id} stdout={kind.stdout} stderr={kind.stderr} timestamp={msg.timestamp} userName={bashSender.name} avatarUrl={bashSender.image} />;
        }
        case 'interrupt':
          if (isHostedAgentType(conversation?.agent_type)) return <InterruptStatusLine key={msg._id} label="You stopped this" />;
          return <InterruptStatusLine key={msg._id} label={kind.tone === 'amber' ? "turn aborted" : undefined} tone={kind.tone} />;
        case 'machine_move':
          if (commandExpansionMap.consumed.has(msg._id)) return null;
          return <MachineMoveDivider key={msg._id} content={msg.content || ""} destination={kind.destination} fromLabel={kind.fromLabel} why={kind.why} machineChanged={kind.machineChanged} extra={commandExpansionMap.machineMoveExtra.get(msg._id)} timestamp={msg.timestamp} />;
        case 'agent_switch':
          if (commandExpansionMap.consumed.has(msg._id)) return null;
          return <AgentSwitchDivider key={msg._id} toLabel={kind.toLabel} fromLabel={kind.fromLabel} content={msg.content || ""} timestamp={msg.timestamp} />;
        case 'session_escalation':
          return <EscalationDivider key={msg._id} escalation={kind.escalation} conversationShortId={conversation?.short_id ?? (conversation?._id ? String(conversation._id).slice(0, 7) : undefined)} timestamp={msg.timestamp} />;
        case 'background_agent_stopped':
          return <InterruptStatusLine key={msg._id} label={kind.agentName ? `background agent "${kind.agentName}" stopped` : "background agent stopped"} tone="amber" />;
        case 'continuation':
          return <InterruptStatusLine key={msg._id} label="session continued" tone="sky" />;
        case 'skill_expansion':
          if (commandExpansionMap.consumed.has(msg._id)) return null;
          return <SkillExpansionBlock key={msg._id} content={msg.content!} timestamp={msg.timestamp} cmdName={kind.cmdName} collapsed={condensedFeed} />;
        case 'task_notification':
          return <TaskNotificationLine key={msg._id} content={msg.content!} timestamp={msg.timestamp} agentNameToChildMap={agentNameToChildMap} />;
        case 'scheduled_task':
          return <ScheduledTaskBlock key={msg._id} content={msg.content!} timestamp={msg.timestamp} hosted={isHostedAgentType(conversation?.agent_type)} unanswered={turnEndedSilent(index)} messageId={msg._id} conversationId={conversation?._id} />;
        case 'goal_round': {
          const line = goalFrameLine(kind.frame);
          return <FoldedPromptBlock key={msg._id} label={line.label} preview={line.detail} content={goalMessageBody(msg.content!)} timestamp={msg.timestamp} />;
        }
        case 'role_brief':
          return <FoldedPromptBlock key={msg._id} label="Role brief" preview={stripSystemTags(msg.content!).trim().split("\n")[0].replace(/\*\*/g, "")} content={stripSystemTags(msg.content!).trim()} timestamp={msg.timestamp} />;
        case 'task_wait':
          return <AutomationBlock key={msg._id} label="Automatic update" body={kind.body} timestamp={msg.timestamp} messageId={msg._id} conversationId={conversation?._id} />;
        case 'workflow_frame':
          // The launching session's ask is context, folded; the computed task
          // is this agent's brief from the workflow script, not the person's words.
          if (kind.frame === 'user request') return <FoldedPromptBlock key={msg._id} label="Request" preview={kind.body.split("\n")[0]} content={kind.body} timestamp={msg.timestamp} />;
          return <AutomationBlock key={msg._id} label="Workflow task" body={kind.body} timestamp={msg.timestamp} messageId={msg._id} conversationId={conversation?._id} />;
        case 'session_message':
          // A hosted conversation reads a message sent into it as words in
          // the thread: no sender header, no jump to the sending turn, which
          // are a developer's provenance.
          if (isHostedAgentType(conversation?.agent_type)) {
            return <UserPrompt key={msg._id} content={kind.body} timestamp={msg.timestamp} messageId={msg._id} messageUuid={msg.message_uuid} conversationId={conversation?._id} collapsed={false} userName={conversation?.user?.name || conversation?.user?.email?.split("@")[0]} isHighlighted={highlightedMessageId === msg._id} />;
          }
          return <SessionMessageBlock key={msg._id} variant={kind.variant === 'agent' ? "agent" : "session"} from={kind.from} name={kind.name} body={kind.body} timestamp={msg.timestamp} linkToConversationId={kind.variant === 'agent' ? agentNameToChildMap?.[kind.from] : undefined} intent={kind.intent} messageId={msg._id} conversationId={conversation?._id} />;
        case 'huddle_summary':
          return <HuddleSummaryBlock key={msg._id} huddle={kind.huddle} timestamp={msg.timestamp} />;
        case 'chat_wake':
          return <ChatWakeBlock key={msg._id} wake={kind.wake} timestamp={msg.timestamp} />;
        case 'vault_ready':
          return <VaultReadyLine key={msg._id} vault={kind.vault} timestamp={msg.timestamp} />;
        case 'task_prompt':
          return null;
        case 'compaction_summary':
          return <CompactionSummaryBlock key={msg._id} content={msg.content!} />;
        case 'plan':
          return <PlanBlock key={msg._id} content={kind.planContent} timestamp={msg.timestamp} collapsed={false} messageId={msg._id} conversationId={conversation?._id} onStartShareSelection={startShareSelection} />;
        case 'teammate_events':
          return <TeammateEventsBlock key={msg._id} content={msg.content || ""} timestamp={msg.timestamp} spawnedByConversationId={(conversation as any)?.spawned_by_conversation_id} agentNameToChildMap={agentNameToChildMap} />;
        case 'direct_user':
        case 'decision_answer':
        case 'screen_recording':
        case 'normal': {
          // A direct send names its sender on the wire, so the bubble is theirs
          // even when the roster can't resolve the row (no from_user_id yet, or
          // a sender outside the viewer's team).
          const msgSender = resolveMsgSender(msg, kind.kind === 'direct_user' ? kind.from : undefined);
          // A "continue" account recovery sent after a usage limit is part of
          // that recovery, not something the person said.
          if (kind.kind === 'normal' && isMidWorkReviveNotice(msg.content)) {
            return <ReviveDivider key={msg._id} content={msg.content!} timestamp={msg.timestamp} />;
          }
          if (kind.kind === 'normal' && isMoveInterruptNotice(msg.content)) {
            return <ReviveDivider key={msg._id} content={msg.content!} timestamp={msg.timestamp} cause="move" />;
          }
          if (kind.kind === 'normal' && isRecoveryContinue(msg)) {
            return <NudgeLine key={msg._id} messageId={msg._id} text={nudgeLabel(msg.content) ?? (msg.content || "")} count={1} timestamp={msg.timestamp} recovery pending={!!msg._isOptimistic || !!msg._isQueued} />;
          }
          const nudgeRun = kind.kind === 'normal' ? nudgeRuns.runs.get(msg._id) : undefined;
          if (nudgeRun) {
            return <NudgeLine key={msg._id} messageId={msg._id} text={nudgeRun.text} count={nudgeRun.count} timestamp={msg.timestamp} userName={msgSender.name} avatarUrl={msgSender.image} />;
          }
          const userName = msgSender.name;
          // A hosted conversation's approval answer is a quiet receipt line,
          // and only when it says more than the step's own receipt, which
          // already reads "Didn't update the note (you said no)" in the step's
          // words. A plain yes or no drawn again named one action twice and
          // sat above the ask it answered.
          if (kind.kind === 'decision_answer' && isHostedAgentType(conversation?.agent_type)) {
            return <ApprovalAnswerLine key={msg._id} answer={kind.decision.answer} />;
          }
          // A decision answer is a normal user bubble whose body is the chosen
          // option; the footer carries the question and the way back to the ask.
          const decision = kind.kind === 'decision_answer' ? kind.decision : undefined;
          const forkSeedParent = isForkSeedClientId(msg.client_id) ? conversation?.forked_from : undefined;
          const userPrompt = <UserPrompt key={msg._id} bubble={foldWorkingTurns} content={kind.kind === 'direct_user' ? kind.body : kind.kind === 'screen_recording' ? kind.recording.caption : decision ? decision.answer : (msg.content || "")} screenRecording={kind.kind === 'screen_recording' ? kind.recording : undefined} decision={decision} images={msg.images} timestamp={msg.timestamp} messageId={msg._id} messageUuid={msg.message_uuid} conversationId={conversation?._id} collapsed={false} userName={userName} avatarUrl={msgSender.image} isHighlighted={highlightedMessageId === msg._id} shareSelectionMode={shareSelectionMode} isSelectedForShare={selectedMessageIds.has(msg._id)} onToggleShareSelection={handleToggleMessageSelection} onStartShareSelection={startShareSelection} onForkFromMessage={forkHandlerFor(msg.message_uuid)} forkChildren={msg.message_uuid ? forkPointMap[msg.message_uuid] : undefined} onBranchSwitch={handleBranchSwitch} activeBranchId={activeBranchId} loadingBranchId={loadingBranchId} isPending={!!msg._isOptimistic} isQueued={!!msg._isQueued} agentStatus={isSessionDisconnected || conversation?.status !== "active" ? undefined : (managedSession?.agent_status as LiveAgentStatus | undefined)} mainLine={msg.message_uuid ? mainLineByAnchor[msg.message_uuid] : undefined} />;
          // A permission ask's answer reads as its one-line record instead.
          const prompt = decision ? <PermissionAnswer key={msg._id} decision={decision}>{userPrompt}</PermissionAnswer> : userPrompt;
          // A clean thread shows the agent took the message while it works on a reply.
          if (awaitingReplyTo === msg._id && isSessionConnected) return <Fragment key={msg._id}>{prompt}<AgentWorkingBubble /></Fragment>;
          if (!forkSeedParent) return prompt;
          return (
            <Fragment key={msg._id}>
              <ForkSeedMark parentId={forkSeedParent} parentTitle={conversation?.forked_from_details?.title} parentUsername={conversation?.forked_from_details?.username} convLink={convLink} />
              {prompt}
            </Fragment>
          );
        }
      }
    }

    if (msg.role === "assistant") {
      const wfEvent = parseWorkflowEventContent(msg.content);
      if (msg.subtype === "workflow_event" || wfEvent) {
        return <WorkflowEventBlock key={msg._id} content={msg.content || ""} workflowRun={workflowRun as any} onGateChoice={handleGateChoice} />;
      }

      // A hosted turn's stop notice: one calm block with its action. Try
      // again sends the person's last words again (folded into this turn, see
      // retryFold), and only the last row's notice offers anything.
      const notice = hostedNoticeKind(msg);
      if (notice) {
        const asked = lastPersonWords(index);
        return <HostedNotice key={msg._id} kind={notice} content={msg.content || ""} conversationId={conversation?._id} retryText={asked} live={!nextMessage(index)} retries={(retryFold?.attempts.get(msg._id) ?? 1) - 1} />;
      }

      // Fold mode draws only what the agent said and the cards waiting on the
      // person, each as a bubble; the rest of the turn draws nothing.
      const clean = cleanRows?.get(msg._id);

      const prevMsgForCompaction = getPreviousNonToolResultMessage(index);
      if (prevMsgForCompaction?.role === "user" && userMsgKindMap.get(prevMsgForCompaction._id)?.kind === 'compaction_prompt') {
        const summaryContent = extractCompactionSummaryContent(msg.content || "");
        if (!summaryContent) return null;
        return <CompactionSummaryBlock key={msg._id} content={summaryContent} />;
      }

      // Per-message derived props (first-in-sequence, the run's ids), cached on
      // the message row so a re-render that changed neither the timeline nor the
      // thinking toggle hands AssistantBlock the SAME arrays — memo(AssistantBlock)
      // holds and the row is skipped. Without this every virtualizer range
      // change re-rendered every visible row (fresh arrays each pass).
      const { isFirstInSequence, runMessageIds } = assistantRowDerived(msg, index);

      // Turn-level behavior for the compact feed.
      const turnKey = turnAggregates.turnKeyOf.get(msg._id);
      const turnExpanded = turnKey ? expandedGroups.has(turnKey) : false;
      // Compact: a collapsed turn shows the bottom ~300px of its final reply with
      // the top faded out; the rest of the turn renders nothing until expanded. A
      // turn with no text (tool-only) falls back to a one-line card.
      if (foldTurns && turnKey && !turnExpanded) {
        const lastText = turnAggregates.lastTextOf.get(turnKey);
        if (lastText) {
          return <CompactCollapsedTurn key={msg._id} content={msg.content || ""} onExpand={() => toggleGroup(turnKey)} />;
        }
        const stats = turnAggregates.statsOf.get(turnKey);
        return <CompactTurnCard key={msg._id} preview={stats?.preview || ""} messageCount={stats?.messages || 0} toolCount={stats?.tools || 0} workedMs={stats ? stats.endedAt - stats.startedAt : 0} onExpand={() => toggleGroup(turnKey)} />;
      }
      // An expanded compact turn renders at full density (nothing clipped); the
      // collapse control sits on its first message. So does a row of an opened
      // pass line, which no turn or receipt holds.
      const effectiveDensity: MessageFeedDensity = feedDensity === "compact" || passRuns.headOf.has(msg._id) ? "full" : feedDensity;
      const isTurnFirst = turnKey ? turnAggregates.firstAssistOf.get(turnKey) === msg._id : false;
      // Condensed: this message's segment tools fold into one receipt rendered
      // inline right after its text — where the activity happened. Opening it
      // reveals the group under the chip, inside this same row.
      const receiptEntries = feedDensity === "condensed" ? (turnAggregates.receiptOf.get(msg._id) ?? EMPTY_RECEIPT_ENTRIES) : EMPTY_RECEIPT_ENTRIES;
      const condensedReceipt = condensedReceiptFor(msg, receiptEntries, expandedGroups.has(msg._id));
      const onCollapseTurn = foldTurns && turnKey && isTurnFirst ? collapseTurnHandlerFor(msg, turnKey) : undefined;

      const relevantToolResults = relevantToolResultsFor(msg);
      const assistantBlock = (
        <AssistantBlock
          key={msg._id}
          content={clean ? clean.text : drawnContent(msg)}
          storedContent={readAloudSourceOf(msg, clean)}
          timestamp={msg.timestamp}
          thinking={clean ? undefined : msg.thinking}
          showThinking={showThinking}
          toolCalls={clean ? clean.tools : msg.tool_calls}
          toolResults={relevantToolResults}
          images={clean ? undefined : msg.images}
          messageId={msg._id}
          messageUuid={msg.message_uuid}
          conversationId={conversation?._id}
          density={clean ? "full" : effectiveDensity}
          condensedReceipt={clean ? undefined : condensedReceipt}
          globalToolResultMap={condensedReceipt ? globalToolResultMap : undefined}
          onCollapseTurn={onCollapseTurn}
          childConversationMap={conversation?.child_conversation_map}
          childConversations={conversation?.child_conversations}
          agentNameToChildMap={agentNameToChildMap}
          showHeader={clean ? clean.header : isFirstInSequence}
          bubble={!!clean}
          toolCallChangeSelectionMap={toolCallChangeSelectionMap}
          isHighlighted={highlightedMessageId === msg._id}
          runMessageIds={runMessageIds}
          shareSelectionMode={shareSelectionMode}
          isSelectedForShare={selectedMessageIds.has(msg._id)}
          onToggleShareSelection={handleToggleMessageSelection}
          onStartShareSelection={startShareSelection}
          agentType={messageAuthors.get(msg._id)}
          taskSubjectMap={taskSubjectMap}
          taskRecordMap={taskRecordMap}
          onForkFromMessage={forkHandlerFor(msg.message_uuid)}
          forkChildren={msg.message_uuid ? forkPointMap[msg.message_uuid] : undefined}
          onBranchSwitch={handleBranchSwitch}
          activeBranchId={activeBranchId}
          loadingBranchId={loadingBranchId}
          mainLine={msg.message_uuid ? mainLineByAnchor[msg.message_uuid] : undefined}
          model={msg.model}
          onSendInlineMessage={canAnswerSession ? handleSendInlineMessage : undefined}
          isConversationActive={conversation?.status === "active"}
          globalImageMap={globalImageMap}
          globalFileMap={globalFileMap}
        />
      );
      // A hosted reply that offers to connect mail and calendar carries the
      // button to do it, as its standing instructions promise.
      // The conversation's first finished answer offers the same errand as a
      // routine, when the errand is one that repeats (HostedNotice routineOffer).
      const hostedLast = isHostedAgentType(conversation?.agent_type) && !nextMessage(index);
      const offer = hostedLast && !offersMailConnect(msg.content)
        ? routineOffer(msg.content, lastPersonWords(index), retryFold?.personTurns ?? 0, managedSession?.agent_status === "working")
        : null;
      const connectChip = !hostedLast ? null
        : offersMailConnect(msg.content) ? <MailConnectChip key={`${msg._id}:connect`} />
        : offer ? <RoutineOfferChip key={`${msg._id}:routine`} offer={offer} onAsk={handleSendInlineMessage} />
        : null;
      const featureChip = featureMoment?.id === msg._id ? (
        <FeatureUpsell
          key={`${msg._id}:feature`}
          slug={featureMoment.moment.slug}
          variant="quiet"
          reason={featureMoment.moment.reason}
          className="mb-4 mt-0.5 pl-[42px] pr-4"
        />
      ) : null;
      if (connectChip || featureChip) return <Fragment key={msg._id}>{assistantBlock}{connectChip}{featureChip}</Fragment>;
      return assistantBlock;
    }

    return null;
  };

  // The "New" rule and the stopped-here rule sit above the first row from their
  // point that draws something. A row folded into a group that started before it
  // (a tool call joining the receipt above) renders nothing, and a rule over it
  // would point at an empty tail; when every row from the point is folded away
  // there is no rule at all. Both say "from here on is new", so the "New" rule
  // goes when the stopped-here one sits at or after it.
  const draws = (i: number) => renderItem(timeline[i], i);
  const stoppedRuleIndex = firstDrawnIndex(stopped.at, timeline.length, draws);
  const unseenRuleIndex = firstDrawnIndex(firstUnseenIndex, timeline.length, draws);
  const newRuleIndex = showLocalNewRule(unseenRuleIndex, stoppedRuleIndex) ? unseenRuleIndex : -1;

  // "Continued in" chips at the feed's end. Derived per (children, inline map,
  // messages) change rather than per render — it walked all loaded messages
  // on every pass.
  const continuationChildren = useMemo(() => {
    const children = conversation?.child_conversations;
    if (!children || children.length === 0) return EMPTY_CHILD_CONVERSATIONS;
    const childMap = conversation.child_conversation_map || {};
    const messageUuids = new Set(messages.map(m => m.message_uuid).filter(Boolean));
    const renderedInlineIds = new Set(
      Object.entries(childMap)
        .filter(([uuid]) => messageUuids.has(uuid))
        .map(([, childId]) => childId)
    );
    return children.filter(c => !renderedInlineIds.has(c._id) && !c.is_subagent && c._id !== conversation._id);
  }, [conversation?.child_conversations, conversation?.child_conversation_map, conversation?._id, messages]);

  // Header menu: the subagent list. Built once per change of the child set,
  // not per render — a parent with 174 subagents otherwise re-created ~900
  // elements on every conversation re-render (a closed Radix menu never mounts
  // them, but the JSX was still evaluated each pass).
  const subagentChildren = conversation?.child_conversations;
  const subagentMenuSig = useMemo(() => {
    if (!subagentChildren) return "";
    let sig = "";
    for (const c of subagentChildren) if (c.is_subagent) sig += `${c._id}\u0000${c.title ?? ""}\n`;
    return sig;
  }, [subagentChildren]);
  const subagentMenuItems = useMemo(() => {
    if (!subagentMenuSig) return null;
    const subagents = subagentChildren!.filter((c) => c.is_subagent);
    return (
      <>
        <DropdownMenuItem disabled className="text-mark uppercase tracking-wider text-sol-text-dim">
          Subagents ({subagents.length})
        </DropdownMenuItem>
        {subagents.map((child) => (
          <DropdownMenuItem key={child._id} asChild>
            <Link href={convLink(child._id)} className="text-xs">
              <svg className="w-3 h-3 mr-1.5 text-sol-cyan flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7l5 5m0 0l-5 5m5-5H6" />
              </svg>
              <span className="truncate">{child.title}</span>
            </Link>
          </DropdownMenuItem>
        ))}
      </>
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sig stands in for the array
  }, [subagentMenuSig]);

  // The pinned thread state (`cast state`) is one node with two homes: under
  // the owner composer's status line when that composer is mounted, else in
  // the feed/composer seam (see the render below).
  // An ended run's log has nobody to read a message: the bar replaces the composer.
  const runLogEnded = isEndedRunLog(conversation as any, workflowRun);
  // The new-session page: a blank session its owner is about to start. The
  // composer leaves the bottom edge for the middle of the page, with the
  // project chips above it, the launch pickers in its foot and the project's
  // recent sessions below; NewSessionView fills the two slots by portal.
  const newSessionPage = !!conversation && timeline.length === 0 && !(leadNode && !leadPinned) && effectiveIsOwner && showMessageInput
    && conversation.fork_status !== "copying" && !(conversation.message_count ?? 0) && !firstSendOnItsWay && !runLogEnded;
  const [newSessionFootSlot, setNewSessionFootSlot] = useState<HTMLElement | null>(null);
  // The new-session page's send gate: a request to a role, or Ship it (hooks/useNewSessionGate).
  const { roleSend, gate: newSessionGate, placeholder: newSessionPlaceholder, ships: newSessionShips } = useNewSessionGate(conversation?._id, newSessionPage, (href) => codeRouter.push(href));
  // An open session that expired and is not yet deleted: the composer says what sending does (it brings the session back, still temporary).
  const expiredTemporaryWords = useTemporaryComposerWords(conversation?._id);
  const ownerComposerMounted = !!(showMessageInput && conversation && !summaryOnly && !runLogEnded && !permissionsHoldComposer && effectiveIsOwner);
  // The session control (model, effort, agent, fork, hand off) sits on the
  // composer's status row whenever that composer is up; the header strip
  // keeps a readout and takes the control back only when the composer is gone.
  // The new-session page picks these in its own foot (NewSessionView).
  const composerHostsControl = ownerComposerMounted && !(inRevealBand && !bandComposerOpen) && !newSessionPage && !isHostedConv;
  // The past-messages navigator hangs over the top of the feed, never inside
  // the header: a hidden header (hideHeader, a role seat folded at rest) must
  // not take it along. The drop clears the sticky prompt card, so a feed
  // without one keeps it near the top. z-20: over the sticky card (z-15),
  // under the Ask panel (z-25) whose close button it would otherwise cover.
  const messageNav = conversation ? (
    <div data-cc-message-nav className={`absolute top-0 right-3 z-20 ${stickyDisabled ? "mt-3" : "mt-24"}`}>
      <MessageNavButton
        conversationId={conversation._id}
        senders={senderContext}
        currentMessageId={navigatorCurrentId ?? activeStickyMsg?.id ?? null}
        loadedMessages={messages}
        scrollProgress={navScrollProgress}
        onScrollToMessage={(messageId, timestamp) => {
          setNavigatorCurrentId(messageId);
          scrollToMessageById(messageId, timestamp);
        }}
      />
    </div>
  ) : null;
  const goalPanel = conversation ? (
    <div data-cc-thread-state>
      <SessionThreadState conversationId={conversation._id.toString()} sessionTitle={conversation.title || "This session"} canSteer={effectiveIsOwner} />
      {goalReview && (
        <SwitchReview
          ledger={sessionGoalLedger({ objective: goalReview.objective, session: conversation.title || "This session", resume: goalReview.resume })}
          onClose={() => setGoalReview(null)}
          onConfirm={confirmGoal}
        />
      )}
    </div>
  ) : null;
  const continueAction = conversation && ownerComposerMounted && canAnswerSession && !guest && !decisionItem ? (
    <ContinueSession id={conversation._id.toString()} send={handleSendInlineMessage} />
  ) : null;
  const threadStatePanel = conversation ? (
    <ThreadStatePanel
      conversationId={conversation._id.toString()}
      threadState={conversation.thread_state}
      threadStateAt={conversation.thread_state_at}
      threadStateMsgCount={conversation.thread_state_msg_count}
      threadStateStatus={conversation.thread_state_status}
      messageCount={conversation.message_count}
      canClear={effectiveIsOwner}
      strip={!ownerComposerMounted}
    />
  ) : null;

  // The session's one input box. `mate`: the viewer may send but does not own
  // the session (CollabComposer), so the owner's own controls (stop, mode,
  // model, commands, the stored draft) are off and the rest is the same box.
  const sessionBox = (mate?: TeammateBox) => conversation && (
      <MessageInput key={conversation.session_id || conversation._id} conversationId={conversation._id} sharedDraft={composerPresenceEnabled(conversation) && !onSendOverride && !newSessionPage} sharedDraftSeed={!mate} status={conversation.status} embedded={embedded} hero={newSessionPage} restsOpen={!!mate} sessionControl={(mate ? !isHostedConv : composerHostsControl) && (
        <HeaderModelControl variant="composer" conversationId={conversation._id} agentType={conversation.agent_type} model={conversation.model} effort={(conversation as any).effort} messageCount={conversation.message_count} canEdit={!mate} open={sessionControlOpen} onOpenChange={setSessionControlOpen} />
      )} composerFoot={newSessionPage ? <NewSessionFoot slotRef={setNewSessionFootSlot} dropRef={dropFilesRef} /> : undefined} sendMenu={newSessionPage && !roleSend.recipient && !isHostedConv ? <NewSessionSendMenu stubId={String(conversation._id)} /> : undefined} sendWords={newSessionShips ? t("Ship it") : undefined} onSendAndAdvance={mate ? undefined : onSendAndAdvance} onSendAndDismiss={mate ? undefined : onSendAndDismiss ?? sendAndStashFallback} autoFocusInput={autoFocusInput} initialDraft={mate ? undefined : conversation.draft_message} isWaitingForResponse={isWaitingForResponse} turnOver={turnOver} isThinking={isThinking} isConversationLive={isConversationLive} workingSinceTs={workingSinceForClock(latestMessageTimestamp, now)} workingPhrase={workingPhrase} isSessionDisconnected={conversation.is_workflow_primary ? false : isSessionDisconnected} isSessionStarting={isSessionStarting} isSessionReady={isSessionReady} sessionId={conversation.session_id} agentType={conversation.agent_type} agentStatus={composerAgentStatus(managedSession?.agent_status, { active: conversation.status === "active", disconnected: isSessionDisconnected })} deliveryStatus={managedSession?.agent_status as any} pendingPermissionsCount={permissionRole === "proposer" ? 0 : pendingPermissions?.length ?? 0} hasAskUserQuestion={hasAskUserQuestion} selectedMessageContent={selectedMessageContent} selectedMessageUuid={selectedMessageUuid} onClearSelection={handleClearSelection} onForkFromMessage={forkHandler} onForkTail={forkTailHandler} onSendEscape={mate ? undefined : handleSendEscape} onOpenNavigator={mate ? undefined : handleOpenNavigator} onPopulateInput={populateInputRef} permissionMode={effectiveMode} permissionModePending={modeSwitching} onCycleMode={mate ? undefined : handleCycleMode} onMessageSent={handleMessageSent} onLightboxChange={setIsImageLightboxActive} onDropFiles={dropFilesRef} acceptFiles={!mate?.imageRefusal} onWorkflowLaunch={!mate && showWorkflow && selectedWorkflowId ? handleWorkflowLaunch : undefined} onSideQuestion={mate ? mate.onSideQuestion : !guest && !newSessionPage && !onSendOverride ? handleSideQuestion : undefined} onEscapeClose={askOpen ? closeAskPanel : undefined} onGoalCommand={mate || newSessionPage || onSendOverride ? undefined : handleGoalCommand} clearInputRef={clearComposerRef} onGateSend={onSendOverride ?? newSessionGate ?? (!mate && workflowRun?.status === "paused" ? handleGateRespond : undefined)} imageRefusal={mate?.imageRefusal} composerNode={mate ? <>{mate.node}{composerNode}</> : <>
        {/* Who else is in this box (a teammate's live draft, or "is
            here" for a share link guest with no face on the roster)
            and who asks to send into it. Inside the composer, so they
            sit on its background under the fade that dims the feed. */}
        {composerPresenceEnabled(conversation) && (
          <OwnerComposerPresence conversationId={conversation._id.toString()} showHere={!!conversation.share_token} onPopulate={(t) => populateInputRef.current?.(t)} />
        )}
        <CollabRequestBanner conversationId={conversation._id.toString()} />
        {composerNode}
      </>} composerPlaceholder={mate?.placeholder ?? newSessionPlaceholder ?? expiredTemporaryWords ?? composerPlaceholder} skills={mate ? undefined : newSessionPage || onSendOverride ? sessionSkills : composerSkills} filePaths={sessionFilePaths} mentionItemsRef={mentionItemsRef} onMentionQuery={handleMentionQuery} onSubmitWithIntent={onSubmitWithIntent} threadStateNode={mate || onSendOverride ? undefined : threadStatePanel} statusAction={mate || onSendOverride ? undefined : continueAction} goalNode={mate || onSendOverride ? undefined : goalPanel} branchControl={!mate && forkFamily && !newSessionPage && !onSendOverride ? (
        <BranchMapButton heading={forkFamily.heading} count={forkFamily.count} open={treePopoverOpen} onToggle={toggleMap} />
      ) : undefined} branchMapNode={!mate && treePopoverOpen ? (
        <ForkMapBox
          tray
          open
          className="max-h-[55vh]"
          conversation={conversation}
          conversationId={conversation._id.toString()}
          currentBranchId={conversation._id.toString()}
          initialDrillId={mapDrill}
          onClose={closeMap}
          onSwitchToConversation={handleTreeSwitchConversation}
          onForkFromBranch={handleForkFromBranch}
          forkAnyMessage={forkAnyMessage}
          onRewindCurrent={handleRewindCurrent}
        />
      ) : null} />
  );

  const el = (
    <ReferenceScopeContext.Provider value={referenceScope}>
    <HighlightContext.Provider value={highlightQuery}>
    <FilePathContext.Provider value={filePathCtx}>
    <WorktreesProvider repository={codeRepository}><ChangesProvider repository={codeRepository} BranchFeed={WebBranchFeed}>
    <CastBrowserRowContext.Provider value={browserRowMap}>
    <BrowserSessionContext.Provider value={browserSession}>
    <RevealAncestryCtx.Provider value={revealAncestry}>
    <ChatWakeContext.Provider value={chatWakeMap}>
    <DecisionReviewsContext.Provider value={decisionReviews}>
    <DecisionHomeSessionContext.Provider value={conversation?._id ?? null}>
    <HostedAskingContext.Provider value={hostedAsking === true}>
    <HostedCardShownContext.Provider value={hostedOwnCard}>
    <LiveTailContext.Provider value={liveTail}>
    <ImageGalleryProvider conversationId={conversation?._id} onJumpToMessage={scrollToMessageById} quotable={showMessageInput && effectiveIsOwner}>
    <ReviewComposerContext.Provider value={reviewComposer}>
    <TeamProposalContext.Provider value={teamProposals}>
    <main ref={transcriptRef} data-cc-conversation data-cc-context={showSessionContext ? "" : undefined} data-reveal-chrome={inRevealBand ? "band" : hostingReveal ? "host" : undefined} className="relative flex flex-col bg-sol-bg h-full overflow-x-clip" style={rightRailW ? { paddingRight: rightRailW } : undefined} onDragEnter={handleDragEnter} onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
      {isDragging && !isHostedAgentType(conversation?.agent_type) && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-sol-bg/95" style={{ animation: "fadeIn 150ms ease-out" }}>
          <div className="border-2 border-dashed border-sol-cyan rounded-xl p-12 text-center">
            <svg className="w-10 h-10 mx-auto mb-3 text-sol-cyan" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
            <p className="text-sol-cyan text-sm font-medium">Drop images or a screen recording</p>
          </div>
        </div>
      )}
      <ConversationHeaderBar
        headerRef={bindHeader}
        headRef={titlebarHeadRef}
        squeezeRowRef={squeezeRowRef}
        className={`${embedded ? "sticky top-0 z-20 bg-sol-bg-alt" : ""} ${!embedded ? deskClass : ""} ${isImageLightboxActive ? "invisible" : ""} ${hideHeader ? "hidden" : ""}`}
        lead={<>
            {/* The inbox's way back from a conversation to its home (the
                board or the feed of your sessions). Modern shows it only at
                phone width, where the session list is off screen: wider, the
                list sits beside the conversation and the top bar carries Back,
                and a named step before the title read as the session's parent
                (components/nav/BackControl). */}
            {onBack && modernStyle && <BackControl compact className="md:hidden" />}
            {onBack && !modernStyle && (
              <button type="button" onClick={onBack} aria-label="Back to all sessions" title="All sessions" data-cc-conv-back className="-ml-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-sol-text-dim hover:bg-sol-bg-highlight hover:text-sol-text">
                <ChevronLeft className="h-4 w-4" aria-hidden />
              </button>
            )}
            {headerLeft}
            {/* On a phone a hosted conversation has a plain way back to the
                inbox, rather than only the menu. */}
            {!onBack && !embedded && isHostedAgentType(conversation?.agent_type) && (
              <Link href="/inbox" aria-label="Back to Inbox" data-cc-conv-back className="sm:hidden -ml-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-sol-text-dim hover:bg-sol-bg-highlight hover:text-sol-text">
                <ChevronLeft className="h-4 w-4" aria-hidden />
              </Link>
            )}
            {/* Modern's title leads with the session's mark, which is this face. */}
            {identityRow && !modernStyle && (
              <IdentityFace
                row={identityRow}
                size={22}
                className="flex-shrink-0"
                onPick={(e) => headerCharacterPicker.open(e, [identityRow], { force: true })}
                side="bottom"
                align="start"
              />
            )}
        </>}
        title={hideHeaderTitle && !isRenaming ? null : isRenaming ? (
              <input
                ref={renameInputRef}
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onBlur={() => {
                  const trimmed = renameDraft.trim();
                  if (trimmed && trimmed !== cleanTitle(conversation?.title || "")) {
                    useInboxStore.getState().renameSession(conversation!._id, trimmed);
                  }
                  useInboxStore.setState({ renamingSessionId: null });
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { e.currentTarget.blur(); }
                  if (e.key === "Escape") { useInboxStore.setState({ renamingSessionId: null }); }
                }}
                data-cc-conv-rename
                className="text-xs sm:text-sm font-medium text-sol-text-secondary flex-1 bg-transparent border-b border-sol-cyan focus:outline-none"
              />
            ) : (
              <ConversationHeaderTitle
                lead={modernStyle && conversation ? (
                  <SessionMark
                    session={conversation as any}
                    size={20}
                    className="flex-shrink-0"
                    onPick={identityRow ? (e) => headerCharacterPicker.open(e, [identityRow], { force: true }) : undefined}
                  />
                ) : undefined}
                text={identityRow
                  ? <SessionIdentityLine row={identityRow} title={truncatedTitle} className="max-w-full align-bottom" />
                  : truncatedTitle}
                tooltip={conversation?.messages?.[0]?.content ? cleanContent(conversation.messages[0].content)?.slice(0, 200) ?? undefined : undefined}
                onRename={canAnnotate ? () => useInboxStore.setState({ renamingSessionId: conversation!._id }) : undefined}
              />
            )}
        titlePills={conversation && !guest && <SessionTitlePills conversationId={conversation._id.toString()} title={conversation.title || ""} messages={conversation.message_count ?? 0} agentRunning={agentMustStop(conversation.agent_type, headerTurnRunning || isActiveAgentStatus(managedSession?.agent_status as LiveAgentStatus | undefined))} />}

        // A hosted conversation says its state once, in the composer's status
        // line (HostedStatusLine) or its approval card, never as a header pill.
        status={isHostedAgentType(conversation?.agent_type) ? null : <><SessionStatusSlot conversationId={conversation?._id} agentStatus={managedSession?.agent_status} disconnected={isSessionDisconnected} live={isConversationLive} onRestart={handleRestartSession} onStop={headerTurnRunning ? stopTurnFromHeader : undefined} onDone={canFinish ? requestDone : undefined} /><DormantWakeChip conversationId={conversation?._id} /><RewindStagedChip conversationId={conversation?._id} forkedFrom={conversation?.forked_from} /></>}

        // The facts strip: what this session is (agent and model), where
        // its code sits, and what it is for (task, plan, workflow run),
        // as one run of dim text with dots between. The pills' own
        // colours are stripped by [data-cc-facts] in globals.css; only
        // things that are alive keep a tint on this row. Simple view
        // keeps the strip (it owns the model picker) but dims it; the
        // plan, task and workflow drop away there.
        facts={conversation && (<>
                <ConversationMetadata
                  agentType={conversation.agent_type}
                  model={conversation.model}
                  effort={(conversation as any).effort}
                  startedAt={conversation.started_at}
                  messageCount={conversation.message_count}
                  shortId={conversation.short_id}
                  conversationId={conversation._id}
                  canEditModel={effectiveIsOwner && !composerHostsControl}
                  controlOpen={sessionControlOpen}
                  onControlOpenChange={setSessionControlOpen}
                />
                {/* Ahead of the branch: on a phone the strip truncates, and what runs the session matters more than its branch.
                    A share guest gets what ran and when; the rest links into a workspace they cannot open. */}
                {!guest && <>
                <AnchorHeaderFact conversationId={conversation._id.toString()} />
                <CloudAgentLink actions={cloudAgentActions} />
                <BranchCodeLink session={conversation} />
                <SessionWorktreePills session={conversation} repository={codeRepository} className="text-meta max-w-[180px]" />
            {(conversation as any)?.active_plan && (
              <span data-simple-hide className="contents">
                <PlanBadge plan={(conversation as any).active_plan} />
              </span>
            )}
                </>}
        </>)}
        actions={conversation && (<>

                {/* Lineage chips (parent, handoffs, branch map) open sessions a share guest cannot read. */}
                {!guest && parentLinkId && (
                  <Link
                    href={convLink(parentLinkId)}
                    onClick={(e) => {
                      // Plain left-click is an instant, store-driven switch (same as the
                      // BranchSelector chips) — bypass the /conversation redirector so the
                      // parent loads from cache without the resolveConversation + skeleton
                      // bounce. Modified clicks fall through to the Link for open-in-new-tab.
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                      e.preventDefault();
                      navigateToSession(parentLinkId);
                    }}
                    className={`cq-sq6 ${HEADER_CHIP}`}
                    title="View parent conversation"
                  >
                    <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6" />
                    </svg>
                    <span className="cq-sq2">Parent</span>
                  </Link>
                )}

                {!guest && handedOffFrom && (
                  <HandoffLinkChip details={handedOffFrom} direction="from" convLink={convLink} navigateToSession={navigateToSession} />
                )}
                {!guest && handedOffTo && (
                  <HandoffLinkChip details={handedOffTo} direction="to" convLink={convLink} navigateToSession={navigateToSession} />
                )}

                {!guest && forkFamily && (
                  <button
                    data-branch-map-toggle
                    onClick={toggleMap}
                    className={`cq-sq6 ${HEADER_CHIP} ${treePopoverOpen ? "bg-sol-bg-alt text-sol-text" : ""}`}
                    title={withShortcut(`Branch map: ${forkFamily.heading}`, "conv.toggleTree")}
                  >
                    <Split className="w-3 h-3" />
                    {forkFamily.count > 1 && (
                      <span className="tabular-nums">{forkFamily.count}</span>
                    )}
                  </button>
                )}

                {/* Run this session's change through a flow of the pool (flows.md FL4). */}
                {!guest && isOwner && conversation?._id && (
                  <RunThroughFlow conversationId={String(conversation._id)} sessionTitle={conversation.title || "This session"} />
                )}

                {/* The runner: which machine, whose account, is its daemon
                    delivering, and the terminal one click away. Three pills
                    joined into one by [data-cc-runner] in globals.css, so
                    "where is this running" reads as one thing. */}
                <span data-cc-runner data-cc-keep="live" className="inline-flex items-center flex-shrink-0">
                <ConversationAssignmentBadge conversation={conversation} isOwner={isOwner} guest={guest} compact={simpleViewPref} />
                {conversation?._id && !guest && <>
                  <SessionDaemonChip conversationId={String(conversation._id)} />
                  <SessionHooksOffChip conversationId={String(conversation._id)} />
                </>}
                {/* Kept in simple view (dimmed, copy sub-button hidden inside
                    the pill): the live tmux badge is how you reach the
                    terminal split, which simple view users still want. */}
                {!guest && <span data-simple-dim className="inline-flex items-stretch">
                  <TmuxAttachPill tmuxSession={managedSession?.tmux_session} agentType={conversation?.agent_type} isLive={isSessionLive} conversationKey={conversation?._id.toString()} canSwitchBackend={isOwner} />
                </span>}
                </span>
                {/* Where a cloud session's edits land on a laptop, when mirrored (LocalMirror.tsx). */}
                {conversation?._id && !guest && <LocalMirrorChip conversationId={String(conversation._id)} compact={simpleViewPref} />}

                {/* Who has this session open right now: teammates' faces off
                    the roster's viewing field. A solo session shows nothing. */}
                {conversation?._id && !guest && <ConversationViewers conversationId={String(conversation._id)} className="cq-sq4" />}

                {/* A live huddle on this session. The idle start button is
                    hidden in the header (globals.css); the menu starts one. */}
                {conversation._id && !guest && callsAvailable && (
                  <span data-cc-keep="live" className="contents">
                    <Suspense fallback={null}>
                      <SessionHuddleButton conversationId={String(conversation._id)} />
                    </Suspense>
                  </span>
                )}

                {/* Hairline between the live pills and the plain icon
                    actions — the two families read as one soup without it. */}
                <span aria-hidden className="w-px h-3.5 bg-sol-border/60 mx-0.5 flex-shrink-0" />

                {(highlightQuery || isLocalSearchOpen) && (
                  <div data-cc-keep className="flex items-center gap-1 px-2 py-1 rounded text-xs bg-amber-200/50 dark:bg-amber-800/30 text-amber-800 dark:text-amber-200">
                    <svg className="w-3 h-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                    </svg>
                    {isLocalSearchOpen ? (
                      <input
                        ref={localSearchInputRef}
                        type="text"
                        value={localSearchQuery}
                        onChange={(e) => setLocalSearchQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") onClearHighlight();
                          if (e.key === "Enter") { e.preventDefault(); e.shiftKey ? goToPrevMatch() : goToNextMatch(); }
                        }}
                        placeholder="Search messages..."
                        data-cc-conv-search-input
                        className="bg-transparent border-none outline-none text-xs placeholder:text-amber-600/50 dark:placeholder:text-amber-400/50"
                        autoFocus
                      />
                    ) : (
                      <span className="max-w-[100px] truncate">{highlightQuery}</span>
                    )}
                    {searchStatus === "searching" && <Loader2 className="w-3 h-3 shrink-0 animate-spin opacity-70" />}
                    {matchInstances.length > 0 && (
                      <>
                        <span className="text-meta opacity-70 ml-1 tabular-nums whitespace-nowrap">
                          {currentMatchIndex + 1}/{matchInstances.length}
                        </span>
                        <button
                          onClick={goToPrevMatch}
                          className="p-0.5 hover:bg-amber-300/50 dark:hover:bg-amber-700/40 rounded transition-colors"
                          title="Previous match (Shift+Enter)"
                        >
                          <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" />
                          </svg>
                        </button>
                        <button
                          onClick={goToNextMatch}
                          className="p-0.5 hover:bg-amber-300/50 dark:hover:bg-amber-700/40 rounded transition-colors"
                          title="Next match (Enter)"
                        >
                          <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                          </svg>
                        </button>
                      </>
                    )}
                    {matchInstances.length === 0 && highlightQuery && searchStatus === "done" && (
                      <span className="text-meta opacity-70 ml-1 whitespace-nowrap">No matches</span>
                    )}
                    {searchStatus === "error" && (
                      <span className="text-meta ml-1 whitespace-nowrap text-sol-red">Search failed</span>
                    )}
                    {isLocalSearchOpen && !guest && localSearchQuery.trim().length > 2 && (
                      <button
                        onClick={() => { void askSideQuestion(askConversationId, localSearchQuery); onClearHighlight(); openAskPanel(); }}
                        className="ml-1 px-1 rounded text-meta font-medium whitespace-nowrap hover:bg-amber-300/50 dark:hover:bg-amber-700/40 transition-colors"
                        title="Ask this session instead of searching it"
                      >
                        Ask
                      </button>
                    )}
                    <button
                      onClick={onClearHighlight}
                      className="p-0.5 hover:bg-amber-300/50 dark:hover:bg-amber-700/40 rounded transition-colors ml-1"
                      title="Clear search"
                    >
                      <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  </div>
                )}

                {sessionGalleryItems.length > 0 && <SessionGalleryButton items={sessionGalleryItems} />}
                {!guest && conversation?._id && <SessionCanvasToggle conversationId={String(conversation._id)} />}


                {/* Copy link, send to chat, search, a huddle, density and the
                    project's files live in the share popover (headerExtra) and
                    in the menu below, not as bare icons: share and the menu are
                    the row's only plain actions. */}
                {headerExtra}

                {!guest && <SessionNotifyIndicator conversation={conversation as any} />}
                {/* Rows are hidden while clean chat is on, so the way back is on the page. */}
                {cleanChatOn && (
                  <ShortcutTooltip label={t("Clean chat is on: show everything")} side="bottom">
                    <button type="button" data-cc-keep data-clean-chat aria-pressed aria-label={t("Clean chat")} onClick={toggleCleanChat} className="p-1 rounded text-sol-cyan hover:bg-sol-bg-alt transition-colors">
                      <MessageCircle className="w-3.5 h-3.5" />
                    </button>
                  </ShortcutTooltip>
                )}

                <DropdownMenu open={sessionMenuOpen} onOpenChange={setSessionMenuOpen}>
                  <DropdownMenuTrigger asChild>
                    {/* data-cc-keep: the Minimal style rests the header on the
                        title, the live status and this menu; the rest of the
                        cluster fades in on hover or keyboard focus. */}
                    <button data-cc-keep aria-label="Session menu" title={modernStyle ? "Session menu" : undefined} className="p-1 rounded hover:bg-sol-bg-alt text-sol-text-dim hover:text-sol-text-secondary transition-colors modern:p-0 modern:w-7 modern:h-7 modern:inline-flex modern:items-center modern:justify-center modern:rounded-control">
                      <svg className="w-3.5 h-3.5 modern:w-4 modern:h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 5v.01M12 12v.01M12 19v.01M12 6a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2z" />
                      </svg>
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <MenuTarget ids={conversation?._id ? [String(conversation._id)] : []} foreign={!isOwner || guest} open={sessionMenuOpen} onDone={() => setSessionMenuOpen(false)} />
                    {/* The full command surface: what the header squeeze sheds
                        (globals.css, cq-sq*) stays reachable here. */}
                    {/* Under the owners model, when the header is too narrow
                        for the owners segment (a phone). */}
                    {!guest && conversation?._id && <OwnersMenuItem conversationId={String(conversation._id)} onOpen={() => setOwnersSheetOpen(true)} />}
                    <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">Copy</DropdownMenuLabel>
                    <DropdownMenuItem onSelect={copyConversationLink}>
                      <svg className="w-3 h-3 mr-1.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
                      </svg>
                      Copy link
                      <MenuKeyCaps action="conv.copyLink" />
                    </DropdownMenuItem>
                    {!guest && conversation?.short_id && (
                      <DropdownMenuItem onSelect={() => { setTimeout(() => { copyToClipboard(conversation.short_id!).then(() => toast.success("ID copied")).catch(() => toast.error("Failed to copy")); }); }}>
                        <svg className="w-3 h-3 mr-1.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 20l4-16m2 16l4-16M6 9h14M4 15h14" />
                        </svg>
                        Copy ID (<span className="modern:font-mono">{conversation.short_id}</span>)
                      </DropdownMenuItem>
                    )}
                    {/* The tmux pill's copy button is the first thing the
                        header squeeze sheds (cq-sq1), so the menu repeats it. */}
                    {!guest && managedSession?.tmux_session && (
                      <DropdownMenuItem onSelect={() => setTimeout(copyTmuxAttach)}>
                        <svg className="w-3 h-3 mr-1.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                        </svg>
                        Copy tmux attach
                      </DropdownMenuItem>
                    )}
                    {/* Simple view strips the header's branch chip — resurface
                        its copy here so the hamburger stays the full command
                        surface in that mode. */}
                    {!guest && simpleViewPref && conversation?.git_branch && (
                      <DropdownMenuItem onSelect={() => { setTimeout(() => { copyToClipboard(conversation.git_branch!).then(() => toast.success("Branch copied")).catch(() => toast.error("Failed to copy")); }); }}>
                        <svg className="w-3 h-3 mr-1.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M7 7a2 2 0 100-4 2 2 0 000 4zm0 0v6m0 0a2 2 0 100 4 2 2 0 000-4zm10-6a2 2 0 100-4 2 2 0 000 4zm0 0a5 5 0 01-5 5h-2" />
                        </svg>
                        Copy branch (<span className="modern:font-mono">{conversation.git_branch}</span>)
                      </DropdownMenuItem>
                    )}
                    {/* Run synchronously (no setTimeout) so handleCopyAll's
                        navigator.clipboard.write() fires inside the click's
                        transient user activation — deferring it loses activation
                        and the clipboard write hangs forever. */}
                    <DropdownMenuItem onSelect={() => handleCopyAll()}>
                      <svg className="w-3 h-3 mr-1.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                      </svg>
                      Copy all messages
                    </DropdownMenuItem>
                    {hasLocalAgent && (
                      <>
                        <DropdownMenuItem onSelect={() => setTimeout(() => handleCopyResumeCommand("claude"))}>
                          <svg className="w-3 h-3 mr-1.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                          </svg>
                          Copy Claude resume
                        </DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => setTimeout(() => handleCopyResumeCommand("codex"))}>
                          <svg className="w-3 h-3 mr-1.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                          </svg>
                          Copy Codex resume
                        </DropdownMenuItem>
                      </>
                    )}
                    {!guest && chatOn && (
                      <DropdownMenuItem onSelect={() => setTimeout(() => openForwardToChat({ url: `${shareOrigin()}/conversation/${conversation?._id}`, label: "session" }))}>
                        <Forward className="w-3 h-3 mr-1.5" />
                        Send to chat
                      </DropdownMenuItem>
                    )}
                    {/* A phone hides the header's facts strip, so the cloud agent's link and actions live here too. */}
                    {!guest && <CloudAgentMenuItems actions={cloudAgentActions} />}
                    {!guest && <><SessionNotifySubmenu conversation={conversation as any} /><RecapSessionSubmenu conversationId={String(conversation._id)} /></>}
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">View</DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => setTimeout(() => { if (propHighlightQuery) propClearHighlight?.(); setIsLocalSearchOpen(true); setLocalSearchQuery(""); setTimeout(() => localSearchInputRef.current?.focus(), 0); })}>
                      <svg className="w-3 h-3 mr-1.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                      </svg>
                      Search in conversation
                    </DropdownMenuItem>
                    {!guest && (
                      <DropdownMenuItem onSelect={() => setTimeout(openAskPanel)}>
                        <PaletteAsk className="w-3 h-3 mr-1.5" />
                        Ask this session…
                        <MenuKeyCaps action="conv.ask" />
                      </DropdownMenuItem>
                    )}
                    {cleanChatOffered && (
                      <DropdownMenuCheckboxItem checked={cleanChatOn} onCheckedChange={toggleCleanChat} data-session-clean-chat>
                        {t("Clean chat")}
                      </DropdownMenuCheckboxItem>
                    )}
                    {!foldWorkingTurns && <DropdownMenuSub>
                      <DropdownMenuSubTrigger>
                        {(() => { const Icon = DENSITY_OPTIONS.find(o => o.value === density)!.icon; return <Icon className="w-3 h-3 mr-1.5" />; })()}
                        View density
                        <MenuKeyCaps action="conv.cycleDensity" />
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent className="w-72">
                        <DensityMenuOptions density={density} setDensity={setDensity} guest={guest} />
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>}
                    {filePathBase && !guest && (
                      <DropdownMenuItem onSelect={() => setTimeout(() => openInEditor({ path: filePathBase, ctx: filePathCtx }))}>
                        <FolderTree className="w-3 h-3 mr-1.5" />
                        Open project in editor
                      </DropdownMenuItem>
                    )}
                    {hasAnyThinking && (
                      <DropdownMenuItem onClick={() => setShowThinking((s) => !s)}>
                        {showThinking ? "Hide thinking" : "Show thinking"}
                        <MenuKeyCaps action="conv.toggleThinking" />
                      </DropdownMenuItem>
                    )}
                    {!guest && <DropdownMenuItem onClick={() => {
                      const next = !stickyDisabled;
                      updateUI({ sticky_headers_disabled: next });
                      if (next) { setStickyMsgVisible(false); setActiveStickyMsg(null); }
                    }}>
                      {stickyDisabled ? "Enable sticky headers" : "Disable sticky headers"}
                    </DropdownMenuItem>}
                    {minimalStyle && (
                      <DropdownMenuItem onClick={() => updateUI({ show_session_context: !showSessionContext })}>
                        {showSessionContext ? "Hide schedule and plan" : "Show schedule and plan"}
                      </DropdownMenuItem>
                    )}
                    {!guest && conversation.git_branch && (
                      <DropdownMenuItem onClick={() => setDiffExpanded(!diffExpanded)}>
                        {diffExpanded ? "Hide git diff" : "Show git diff"}
                        <MenuKeyCaps action="conv.toggleDiff" />
                      </DropdownMenuItem>
                    )}
                    {(isOwner || (effectiveIsOwner && conversation?.session_id)) && (
                      <>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">Session</DropdownMenuLabel>
                    <SessionAccountLine conversationId={conversation?._id} />
                      </>
                    )}
                    {/* The header shows a huddle only while one is live; starting one lives here. */}
                    {!guest && callsAvailable && conversation?._id && (
                      <DropdownMenuItem onSelect={huddleWithSession}>
                        <Headphones className="w-3 h-3 mr-1.5" />
                        Huddle with this session
                      </DropdownMenuItem>
                    )}
                    {canAnnotate && (
                      <DropdownMenuItem onSelect={() => toggleSessionsLikeFirst([String(conversation._id)], "pin")}>
                        {sessionPinned ? <PinOff className="w-3 h-3 mr-1.5" /> : <PalettePin className="w-3 h-3 mr-1.5" />}
                        {sessionPinned ? "Unpin session" : "Pin session"}
                        <MenuKeyCaps action="session.pin" />
                      </DropdownMenuItem>
                    )}
                    {canAnnotate && (
                      <DropdownMenuItem onSelect={() => setTimeout(() => useInboxStore.getState().openSessionRename(conversation))}>
                        <svg className="w-3 h-3 mr-1.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                        </svg>
                        Rename
                        <MenuKeyCaps action="session.rename" />
                      </DropdownMenuItem>
                    )}
                    {isOwner && (
                      <DropdownMenuItem onSelect={() => {
                        toggleSessionsLikeFirst([conversation._id], "favorite");
                      }}>
                        <svg className={`w-3 h-3 mr-1.5 ${conversation.is_favorite ? "text-amber-400" : ""}`} fill={conversation.is_favorite ? "currentColor" : "none"} viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                        </svg>
                        {conversation.is_favorite ? "Remove from favorites" : "Add to favorites"}
                        <MenuKeyCaps action="conv.favorite" />
                      </DropdownMenuItem>
                    )}
                    {isOwner && (
                      <DropdownMenuItem onSelect={togglePublicProfilePin}>
                        <svg className={`w-3 h-3 mr-1.5 ${conversation.profile_pinned_at ? "text-sol-cyan" : ""}`} fill={conversation.profile_pinned_at ? "currentColor" : "none"} viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M16 4v6l3 3v2H5v-2l3-3V4M9 19h6m-3 0v3" />
                        </svg>
                        {conversation.profile_pinned_at ? "Unpin from public profile" : "Pin to public profile"}
                      </DropdownMenuItem>
                    )}
                    {!guest && conversation?._id && <HeaderPinMenuItem sessionId={conversation._id} />}
                    {effectiveIsOwner && hasLocalAgent && (
                      <DropdownMenuItem disabled={isHeaderRestarting} onSelect={() => { setTimeout(() => handleRestartSession()); }}>
                        <svg className={`w-3 h-3 mr-1.5 text-orange-400 ${isHeaderRestarting ? "animate-spin" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                        </svg>
                        {isHeaderRestarting ? "Restarting…" : "Restart session"}
                      </DropdownMenuItem>
                    )}
                    <StopMenuItems onStop={headerTurnRunning ? stopTurnFromHeader : undefined} onDone={canFinish ? requestDone : undefined} />
                    {isOwner && (
                      <>
                        {/* One row for the whole session control panel (model,
                            effort, switch agent, fork as, hand off) — the
                            header badge opens the same panel, so the menu
                            never grows a second copy of its rails. The menu
                            closes first; the panel opens on the next tick so
                            the two Radix layers don't fight over focus. */}
                        <DropdownMenuItem
                          className="hidden sm:flex"
                          onSelect={() => { setTimeout(() => setSessionControlOpen(true), 0); }}
                        >
                          <Cpu className="w-3 h-3 mr-1.5 text-sol-violet" />
                          Model, agent, fork, hand off…
                        </DropdownMenuItem>
                      </>
                    )}
                    {/* Lineage, stats and usage describe the workspace around the session, not the transcript a guest is reading. */}
                    {!guest && (parentLinkId || handedOffFrom || handedOffTo || conversation.forked_from_details || (conversation.fork_children?.length ?? 0) > 0 || conversation.forked_from) && (
                      <>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">Lineage</DropdownMenuLabel>
                    {parentLinkId && (
                      <DropdownMenuItem asChild>
                        <Link href={convLink(parentLinkId)}>
                          View parent conversation
                        </Link>
                      </DropdownMenuItem>
                    )}
                    {handedOffFrom && (
                      <DropdownMenuItem asChild>
                        <HandoffSessionLink details={handedOffFrom} compact convLink={convLink} navigateToSession={navigateToSession} className="flex items-center gap-1.5">
                          <ArrowRightLeft className="w-3 h-3 shrink-0 text-sol-cyan" />
                          <span className="shrink-0">Handed off from</span>
                        </HandoffSessionLink>
                      </DropdownMenuItem>
                    )}
                    {handedOffTo && (
                      <DropdownMenuItem asChild>
                        <HandoffSessionLink details={handedOffTo} compact convLink={convLink} navigateToSession={navigateToSession} className="flex items-center gap-1.5">
                          <ArrowRightLeft className="w-3 h-3 shrink-0 text-sol-cyan" />
                          <span className="shrink-0">Continued in</span>
                        </HandoffSessionLink>
                      </DropdownMenuItem>
                    )}
                    {conversation.forked_from_details && (
                      <DropdownMenuItem asChild>
                        <Link href={conversation.forked_from_details.share_token ? `/share/${conversation.forked_from_details.share_token}` : convLink(conversation.forked_from_details.conversation_id)}>
                          <svg className="w-3 h-3 mr-1.5 text-purple-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7v8a2 2 0 002 2h6M8 7V5a2 2 0 012-2h4.586a1 1 0 01.707.293l4.414 4.414a1 1 0 01.293.707V15a2 2 0 01-2 2h-2M8 7H6a2 2 0 00-2 2v10a2 2 0 002 2h8a2 2 0 002-2v-2" />
                          </svg>
                          Forked from @{conversation.forked_from_details.username}
                        </Link>
                      </DropdownMenuItem>
                    )}
                    {((conversation.fork_children && conversation.fork_children.length > 0) || conversation.forked_from) && (
                      <>
                        <DropdownMenuItem onClick={() => toggleMap()}>
                          <Split className="w-3 h-3 mr-1.5 text-sol-cyan" />
                          Branch map
                          <MenuKeyCaps action="conv.toggleTree" />
                        </DropdownMenuItem>
                      </>
                    )}
                      </>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-mark uppercase tracking-wide text-sol-text-dim">Stats</DropdownMenuLabel>
                    <ConversationAgeMenuItems startedAt={conversation.started_at} endedAt={cloudAgentActions.cloud ? conversation.messages?.at(-1)?.timestamp : undefined} messageCount={conversation.message_count} />
                    {!guest && ((conversation.fork_count ?? 0) > 0 || (conversation.fork_children?.length ?? 0) > 0 || (conversation.compaction_count ?? 0) > 0 || subagentMenuItems) && (
                      <>
                    {((conversation.fork_count ?? 0) > 0 || (conversation.fork_children?.length ?? 0) > 0) && (
                      <DropdownMenuItem disabled>
                        <Split className="w-3 h-3 mr-1.5 text-sol-cyan" />
                        {conversation.fork_count || conversation.fork_children?.length || 0} fork{(conversation.fork_count || conversation.fork_children?.length || 0) === 1 ? '' : 's'}
                      </DropdownMenuItem>
                    )}
                    {(conversation.compaction_count ?? 0) > 0 && (
                      <DropdownMenuItem disabled>
                        <svg className="w-3 h-3 mr-1.5 text-amber-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
                        </svg>
                        {conversation.compaction_count} compaction{conversation.compaction_count === 1 ? '' : 's'}
                      </DropdownMenuItem>
                    )}
                    {subagentMenuItems}
                      </>
                    )}
                    {!guest && conversation?._id && <ConversationTaskStatsMenuItem conversationId={conversation._id} />}
                    {!guest && latestUsage && (
                      <>
                        <DropdownMenuSeparator />
                        <div className="px-2 py-1.5">
                          <UsageDisplay usage={latestUsage} />
                        </div>
                      </>
                    )}
                  </DropdownMenuContent>                </DropdownMenu>
                {stopDialogs}
        </>)}
        end={headerEnd}
        strips={<>
          {conversation?._id && !guest && <ConversationTaskProgress conversationId={conversation._id} />}
          <RestartStatusStrip
            phase={restartPhase}
            stage={restartStripStage}
            failure={restartFailure}
            startedAt={restartStartedAt}
            onRetry={handleRestartSession}
          />
          {conversation?._id && !guest && <DeviceMoveStatusStrip conversationId={conversation._id} />}
          {conversation?._id && !guest && isOwner && <PeerTransferStrip conversationId={conversation._id} onRetry={handleRestartSession} />}
        </>}
      >
        {/* Live tmux view (opened from the tmux pill), docked across the top,
            above the trigger/plan/workflow strips in subHeaderContent.
            INSIDE the header on purpose: headerHeight's ResizeObserver counts
            it, so the overlays anchored at top: headerHeight (the ask panel)
            land below the terminal — including live during a resize
            drag. */}
        {conversation && !guest && (
          <ErrorBoundary name="ConversationTerminal" level="inline" fallback={null}>
            <Suspense fallback={null}>
              <ConversationTerminalSplit convKey={conversation._id.toString()} tmuxSession={managedSession?.tmux_session} />
            </Suspense>
            <BrowserWatchSplit convKey={conversation._id.toString()} sessionUuid={managedSession?.session_id} tmuxSession={managedSession?.tmux_session} lastPage={lastBrowserPage} />
          </ErrorBoundary>
        )}
        {ownersSheetOpen && conversation?._id && <OwnersSheet conversationId={String(conversation._id)} open onOpenChange={setOwnersSheetOpen} />}
        {/* What this session belongs to, on one row: the task it owns (the
            task page carries this session the same way, so each face holds
            the other), then the trigger, plan and workflow strips in
            subHeaderContent. */}
        <ContextRail>
          {conversation && !guest && (conversation as any).active_task && (
            <TaskContextPanel task={(conversation as any).active_task} sessionId={conversation._id.toString()} />
          )}
          {subHeaderContent}
        </ContextRail>
        {/* A session a flow made, or one that launched a run: the whole flow, this session's station marked. */}
        {conversation && !guest && (
          <SessionFlowContext
            conversationId={conversation._id.toString()}
            ownRunId={(conversation as any).workflow_run_id}
            parentId={(conversation as any).parent_conversation_id}
            isRunLog={!!conversation.is_workflow_primary}
            className="mx-3 my-1.5"
          />
        )}
        {/* Unacked handoff strip. Lives INSIDE the header so headerHeight's
            ResizeObserver counts it and the overlays anchored at
            top: headerHeight land below instead of covering it. */}
        {conversation && !guest && <AssignedToYouBanner conversationId={conversation._id.toString()} />}
      </ConversationHeaderBar>

      {askOpen && !guest && conversation?._id && (
        <AskSessionPanel
          conversationId={String(conversation._id)}
          top={headerHeight}
          inputRef={askInputRef}
          onCite={(messageId) => openSessionAtMessage(String(conversation._id), messageId)}
          onClose={closeAskPanel}
        />
      )}

      {diffExpanded && gitDiffData && (gitDiffData.git_diff?.trim() || gitDiffData.git_diff_staged?.trim()) && (
        <GitDiffPanel
          gitDiff={gitDiffData.git_diff}
          gitDiffStaged={gitDiffData.git_diff_staged}
        />
      )}

      {/* A pinned lead (the scope page's introduction) sits above the feed, in
          view however far the feed is scrolled; the chronological lead (the
          proposal letter) stays inside it at the transcript's start. */}
      {leadNode && leadPinned && <div className="shrink-0 border-b" style={{ borderColor: "color-mix(in srgb, var(--sol-border) 22%, transparent)" }} data-lead-pinned>{leadNode}</div>}
      {/* Open proposals this session posted, pinned over the transcript wherever the thread is opened. A pinned lead (the org drawer's set) already shows them. */}
      {conversation && !guest && !(leadNode && leadPinned) && (
        <ErrorBoundary name="ThreadSuggestions" level="inline" fallback={null}>
          <ThreadSuggestions conversationId={conversation._id.toString()} />
        </ErrorBoundary>
      )}
      {/* A typed "ship" on a change that touches judged files: the one-click approval of that list (ct-100350). */}
      {conversation && !guest && (
        <ErrorBoundary name="ShipApprovalPrompt" level="inline" fallback={null}>
          <ShipApprovalPrompt conversationId={conversation._id.toString()} />
        </ErrorBoundary>
      )}
      <div className={`flex-1 min-h-0 relative flex ${isImageLightboxActive ? "invisible" : ""}`}>
      {messageNav}
      {/* Pinned to the feed's top, so it never covers the bars above the feed (open proposals, a pinned lead). */}
      {showSticky && activeStickyMsg && (
        <div
          ref={stickyElRef}
          className="absolute left-0 right-0 top-0 z-[15] px-2 sm:px-3 md:px-4 pt-1 cursor-pointer"
          onClick={() => {
            if (activeStickyMsg.index >= 0) {
              virtualizer.scrollToIndex(activeStickyMsg.index, { align: 'start' });
            } else if (activeStickyMsg.id && activeStickyMsg.id !== '__fallback__' && conversation?._id) {
              useInboxStore.getState().requestNavigate(conversation._id, { scrollToMessageId: activeStickyMsg.id });
            } else if (onJumpToStart) {
              jumpDirectionRef.current = 'start';
              setJumpPending('start');
              onJumpToStart();
            }
          }}
        >
          <div className="conv-col mx-auto">
            <div data-sv-sticky className="bg-[color-mix(in_srgb,var(--sol-blue)_10%,var(--sol-bg))] px-4 py-3 rounded-b-lg border border-sol-blue/30 shadow-lg relative group">
              <div data-sv-sticky-tools className="absolute top-1.5 right-1.5 flex items-center gap-0.5">
                {(stickyClamped || stickyExpanded) && (
                  <button
                    className="p-0.5 rounded hover:bg-sol-blue/20 text-sol-text-dim hover:text-sol-text opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity"
                    title={stickyExpanded ? "Collapse" : "Show full message"}
                    aria-label={stickyExpanded ? "Collapse" : "Show full message"}
                    onClick={(e) => {
                      e.stopPropagation();
                      setStickyExpanded(v => !v);
                    }}
                  >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={stickyExpanded ? "M5 15l7-7 7 7" : "M19 9l-7 7-7-7"} />
                    </svg>
                  </button>
                )}
                <button
                  className="p-0.5 rounded hover:bg-sol-blue/20 text-sol-text-dim hover:text-sol-text opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity"
                  title="Dismiss"
                  aria-label="Dismiss"
                  onClick={(e) => {
                    e.stopPropagation();
                    dismissedStickyIdsRef.current.add(activeStickyMsg!.id);
                    setStickyMsgVisible(false);
                    setActiveStickyMsg(null);
                  }}
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
              <div data-sv-sticky-who className="flex items-center gap-2 mb-1">
                {(() => {
                  const kind = userMsgKindMap.get(activeStickyMsg.id);
                  if (kind?.kind === "session_message") {
                    // A subagent's report names an agent, not a session — a pill would
                    // resolve nothing, so it keeps the badge the card gives it.
                    if (kind.variant === "agent") {
                      return <><Bot className="w-4 h-4 text-sol-violet" /><span className="text-sol-violet text-xs">Report from</span><span className={`px-1.5 py-0.5 rounded border text-meta font-mono ${agentColorMap.purple}`}>{kind.from}</span></>;
                    }
                    return <><CornerDownRight className="w-4 h-4 text-sol-cyan" /><span className="text-sol-cyan text-xs">Message from</span><EntityIdPill shortId={kind.from} /></>;
                  }
                  // A workflow agent's brief came from the script, not the person.
                  if (kind?.kind === "workflow_frame") {
                    return <><Workflow className="w-4 h-4 text-sol-cyan" /><span className="text-sol-cyan text-xs">{kind.frame === "user request" ? "Request" : "Workflow task"}</span></>;
                  }
                  const stickySender = resolveMessageSender({ fromUserId: activeStickyMsg.fromUserId ? String(activeStickyMsg.fromUserId) : undefined, wireFrom: kind?.kind === "direct_user" ? kind.from : undefined }, senderContext);
                  return (
                    <>
                      <UserIcon avatarUrl={stickySender.image} />
                      <span className="text-sol-blue text-xs font-medium">{stickySender.name}</span>
                    </>
                  );
                })()}
              </div>
              <div data-sv-sticky-body className="pl-8 pr-4">
                {stickyCmd && <SlashCommandChip cmdName={stickyCmd.cmdName} className={stickyCmd.args ? "mb-1.5" : ""} />}
                {(!stickyCmd || stickyCmd.args) && <MessagePromptPreview
                  content={stickyCmd ? stickyCmd.args : cleanStickyContent(activeStickyMsg.content)}
                  images={stickyImages}
                  messageId={activeStickyMsg.id && activeStickyMsg.id !== '__fallback__' ? activeStickyMsg.id : undefined}
                  variant="sticky"
                  compactQuotes={!stickyExpanded}
                  textRef={stickyTextRef}
                  textClassName={`text-sm text-sol-text whitespace-pre-wrap ${stickyExpanded ? "max-h-[50vh] overflow-y-auto cursor-auto select-text" : "line-clamp-3"}`}
                  onTextClick={stickyExpanded ? (e) => e.stopPropagation() : undefined}
                />}
              </div>
            </div>
          </div>
        </div>
      )}
      {(isJumpingToTarget || (targetMessageId && timeline.length === 0)) && (
        <div
          className="absolute inset-x-0 z-20 flex justify-center pt-3 sm:pt-4 pointer-events-none"
          style={{
            top: showSticky ? stickyHeightRef.current + 4 : 0,
            animation: "fadeIn 150ms ease-out",
          }}
        >
          <div className="flex items-center gap-2 px-4 py-2 rounded-full bg-sol-cyan/15 text-sol-cyan border border-sol-cyan/30 backdrop-blur-md text-xs font-medium shadow-md">
            <svg className="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
            </svg>
            Jumping to message...
          </div>
        </div>
      )}
      {conversation && density !== "story" && density !== "summary" && (
        <ReviewScrollIndicators
          conversationId={conversation._id}
          scrollRef={containerRef}
          messageIds={timelineMessageIds}
          virtualizer={virtualizer}
          topInset={showSticky ? stickyHeightRef.current : 0}
        />
      )}
      <div ref={containerRef} data-sv-feed data-cc-density={feedDensity} className="flex-1 min-h-0 overflow-y-auto" style={{ overflowAnchor: "none" }}>
        <div className="flex flex-col min-h-full">
        {conversation && !summaryOnly && timeline.length === 0 && leadNode && !leadPinned ? (
          <div className="flex-1">{leadNode}</div>
        ) : (!conversation || summaryOnly || timeline.length === 0) ? (
          <div className={`flex-1 flex flex-col items-center gap-3 ${newSessionPage ? "justify-end pt-6 pb-5" : hideHeader ? "justify-start pt-6" : "justify-start pt-16"}`}>
            {conversation && (
              summaryOnly ? (
                <SummaryOnlyState conversation={conversation as any} />
              ) : (conversation.fork_status === "copying" || (conversation.message_count ?? 0) > 0 || firstSendOnItsWay) ? (
                <MessagesUnavailableState
                  messageCount={conversation.message_count ?? 0}
                  forkStatus={conversation.fork_status}
                  forkCopied={conversation.fork_copied}
                  forkTotal={conversation.fork_copy_total}
                />
              ) : isOwner ? (
                <NewSessionView
                  conversation={conversation}
                  slots={newSessionPage ? { foot: newSessionFootSlot } : undefined}
                  role={newSessionPage ? { picked: roleSend.recipient, onPick: roleSend.setRecipient, onDone: () => { focusComposer(); } } : undefined}
                  agentControls={{
                    showWorkflow,
                    onToggleWorkflow: () => setShowWorkflow((v) => !v),
                    selectedWorkflowId,
                    onSelectWorkflow: setSelectedWorkflowId,
                    workflows: workflows as any,
                  }}
                />
              ) : (
                // Starting a session is the owner's: a teammate or a share-link
                // guest sees that nothing has happened yet, not the picker.
                <p className="text-sm text-sol-text-dim">No messages yet.</p>
              )
            )}
          </div>
        ) : (
          <>
          {/* Where the session came from and what it was briefed with are
              machine context: fold mode (foldWorkingTurns) renders none of it. */}
          {conversation?.parent_conversation_id && !hasMoreAbove && !foldWorkingTurns && (
            <div className="conv-col mx-auto px-2 sm:px-3 md:px-4 pt-2 pb-1">
              <Link
                href={convLink(conversation.parent_conversation_id)}
                className="inline-flex items-center gap-1.5 text-xs text-sol-cyan/70 hover:text-sol-cyan transition-colors"
              >
                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6" />
                </svg>
                Spawned from parent session
              </Link>
            </div>
          )}
          {conversation?._id && !hasMoreAbove && !guest && !foldWorkingTurns && (
            <PreviousRoleSeats conversationId={String(conversation._id)} standingRoleId={(conversation as any).standing_role_id} convLink={convLink} />
          )}
          {conversation?.fork_status === "copying" && (
            <div className="conv-col mx-auto px-2 sm:px-3 md:px-4 pt-2 pb-1">
              <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md bg-sol-cyan/10 border border-sol-cyan/30 text-sol-cyan text-meta">
                <svg className="w-3 h-3 animate-spin" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                </svg>
                <span className="tabular-nums">
                  Copying messages from parent
                  {conversation.fork_copy_total
                    ? ` · ${(conversation.fork_copied ?? 0).toLocaleString()} / ${conversation.fork_copy_total.toLocaleString()}`
                    : ` · ${(conversation.fork_copied ?? 0).toLocaleString()} copied`}
                </span>
              </div>
            </div>
          )}
          {/* Context the session was started with — anchored to the transcript
              start, so only when the whole top is loaded (never floating above a
              mid-conversation window). */}
          {conversation?.stable_context && !hasMoreAbove && !isLoadingOlder && !foldWorkingTurns && (
            <StableContextCards stableContext={conversation.stable_context} />
          )}
          {leadNode && !leadPinned && !hasMoreAbove && !isLoadingOlder && leadNode}
          {(density === "story" || density === "summary") ? (
            <div className="conv-col mx-auto px-4 sm:px-5 md:px-6">
              {density === "story" ? (
                <StoryTimelineView
                  conversationId={convexConvId}
                  userName={conversation?.user?.name || conversation?.user?.email?.split("@")[0]}
                  avatarUrl={conversation?.user?.avatar_url}
                  onJump={jumpToStoryMessage}
                />
              ) : (
                <ThreadSummaryView
                  conversationId={convexConvId}
                  userName={conversation?.user?.name || conversation?.user?.email?.split("@")[0]}
                  avatarUrl={conversation?.user?.avatar_url}
                  onJump={jumpToStoryMessage}
                />
              )}
            </div>
          ) : (
          <div
            ref={virtualizer.containerRef}
            style={{
              width: "100%",
              position: "relative",
            }}
          >
            {/* Earlier messages indicator at top (chevron, or spinner while loading) */}
            {(hasMoreAbove || isLoadingOlder) && (
              <EdgeMessagesIndicator dir="up" loading={!!isLoadingOlder} onRetry={olderFailed ? onLoadOlder : undefined}>
                {/* A clean thread leaves most messages out, so their number says nothing about what is above. */}
                {!cleanRows && conversation?.message_count && messages.length < conversation.message_count
                  ? `${conversation.message_count - messages.length} earlier messages`
                  : "Scroll up to load more"}
              </EdgeMessagesIndicator>
            )}
            {virtualizer.getVirtualItems().map((virtualItem) => {
              const item = timeline[virtualItem.index];
              if (seek.placeholder(virtualItem.key)) {
                return (
                  <div
                    key={virtualItem.key}
                    data-index={virtualItem.index}
                    data-vkey={String(virtualItem.key)}
                    data-seek=""
                    className="seek-row"
                    ref={virtualizer.measureElement}
                    style={{ position: "absolute", left: 0, width: "100%", height: virtualItem.size }}
                  />
                );
              }
              const content = renderItem(item, virtualItem.index);
              // Only once the scan is complete: pages land oldest first, so dimming
              // earlier would grey out recent rows whose hits are not counted yet.
              const itemId = item.type === 'message' ? (item.data as Message)._id : item.type === 'commit' ? `commit-${(item.data as any).sha || (item.data as any)._id}` : item.type === 'external_event' ? `event-${(item.data as any)._id}` : item.type === 'reply_stream' ? item.data._id : `pr-${(item.data as any)._id}`;
              const isNew = newItemIdsRef.current.has(itemId);
              const isToolRow = item.type === 'message' && isToolReceiptRow(item.data as Message, showThinking);
              const isForkSelected = forkSelectionIdx !== null && forkSelectionIdx === virtualItem.index;
              const isBelowForkSelection = forkSelectionIdx !== null && virtualItem.index > forkSelectionIdx;
              // A row's rules draw even when the row itself renders nothing: a
              // turn that died on a tool result ends on an empty row, and the
              // idle stamp and trailing handoffs must not vanish with it.
              const isTail = virtualItem.index === timeline.length - 1;
              const showNewRule = virtualItem.index === newRuleIndex;
              const rulesHere = stopped.rulesAt(virtualItem.index, stoppedRuleIndex);
              // A hosted transcript never ends on a time rule: below the last
              // reply it read as the divider of a message that never came.
              const showIdleGap = isTail && !isHostedConv && shouldShowIdleGap({ lastActivityAt, now, hasMoreBelow: !!hasMoreBelow, agentStatus: managedSession?.agent_status });
              const tailRules = isTail && !hasMoreBelow ? stopped.rulesAt(timeline.length, stoppedRuleIndex) : undefined;
              const visible = !!content || showNewRule || !!rulesHere || showIdleGap || !!tailRules || (isTail && !hasMoreBelow && !!hostedTailCard);
              return (
                <div
                  key={virtualItem.key}
                  data-index={virtualItem.index}
                  data-vkey={String(virtualItem.key)}
                  ref={virtualizer.measureElement}
                  style={{
                    position: "absolute",
                    left: 0,
                    width: "100%",
                    ...(visible ? {} : { height: 0, overflow: "hidden" }),
                  }}
                >
                  {visible && (
                    <div className={`relative conv-col mx-auto px-4 sm:px-5 md:px-6 ${condensedFeed || isToolRow ? "py-px" : "py-0.5 sm:py-1"} ${isNew ? "animate-message-in" : ""} ${isForkSelected ? "ring-2 ring-sol-cyan/60 bg-sol-cyan/5 rounded-lg" : ""} ${isBelowForkSelection ? "opacity-30 pointer-events-none" : ""} transition-opacity`}>
                      {showNewRule && (
                        <TimelineRule color="var(--sol-orange)" label="New messages">
                          <span className="text-mark font-semibold uppercase tracking-[0.15em] text-sol-orange">New</span>
                        </TimelineRule>
                      )}
                      {rulesHere}
                      {content && <GalleryMessageScope messageId={item.type === 'message' ? (item.data as Message)._id : undefined}>{content}</GalleryMessageScope>}
                      {showIdleGap && (
                        <TimelineRule color="var(--sol-border)" className="mt-5 mb-1" faint>
                          <span className="text-meta text-sol-text-dim/60">{relativeTime(lastActivityAt)}</span>
                        </TimelineRule>
                      )}
                      {tailRules}
                      {isTail && !hasMoreBelow && hostedTailCard}
                      {item.type === 'message' && conversation && composerPresenceEnabled(conversation) && (
                        <ReaderFaces conversationId={conversation._id.toString()} messageId={(item.data as Message)._id} />
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          )}
          {replyStreamDrawable && <ReplyStreamFeeder conversationId={convexConvId!} teamId={(conversation as any)?.team_id ?? null} />}
          {/* Tail items sit 16px below the last virtual row (inside the
              virtualizer's trailing paddingEnd breathing room) rather than
              100px below it. `relative` places this wrapper above the
              positioned virtualizer box in CSS hit-testing so links and
              buttons pulled into paddingEnd stay clickable. */}
          <div
            data-conversation-tail
            className="relative"
            style={listDrawn && !hasMoreBelow ? { marginTop: -(VIRTUAL_PADDING_END - 16) } : undefined}
          >
            {/* Other people's drafts, live, where they will land. */}
            {!hasMoreBelow && conversation && composerPresenceEnabled(conversation) && (
              <GhostDrafts conversationId={conversation._id.toString()} populate={effectiveIsOwner ? (t, o) => populateInputRef.current?.(t, o) : undefined} />
            )}
            {/* Later pages exist only in target mode (a deep-linked window); in
                normal mode hasMoreBelow is always false, so the first-page load
                that lights isLoadingNewer never shows this. It also shows under
                a message painted from the session row while the rest loads. */}
            {(hasMoreBelow || provisionalLoading) && (
              <div className="conv-col w-full mx-auto px-4 sm:px-5 md:px-6">
                <ThreadTailLoader loading={!!isLoadingNewer || provisionalLoading} />
              </div>
            )}
            {handedOffTo && !hasMoreBelow && (
              <div className="conv-col mx-auto px-4 sm:px-5 md:px-6">
                <SessionHandoffNotice details={handedOffTo} convLink={convLink} navigateToSession={navigateToSession} />
              </div>
            )}
            {continuationChildren.length > 0 && !hasMoreBelow && (() => {
              return (
                <div className="conv-col mx-auto px-2 sm:px-3 md:px-4 pt-3 pb-8">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-mark text-sol-text-secondary uppercase tracking-wider font-medium">Continued in</span>
                    {continuationChildren.map((child) => (
                      <Link
                        key={child._id}
                        href={convLink(child._id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs bg-sol-cyan/15 text-sol-text-secondary border border-sol-cyan/30 hover:bg-sol-cyan/25 hover:text-sol-text transition-colors max-w-[400px]"
                      >
                        <svg className="w-2.5 h-2.5 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7l5 5m0 0l-5 5m5-5H6" />
                        </svg>
                        <span className="truncate min-w-0">{child.title}</span>
                      </Link>
                    ))}
                  </div>
                </div>
              );
            })()}
            {conversation && isOwner && strandedNeedsFolder && (
              <div className="conv-col mx-auto px-2 sm:px-3 md:px-4 pt-3 pb-8">
                <ProjectSwitcher conversation={conversation} headline />
              </div>
            )}
          </div>
          </>
        )}

        </div>
      </div>

      {/* The branch map renders in-flow above the message input (see the
          composer block below) so it matches the input's width and reads as one
          piece. This fixed fallback only covers the rare case where there is no
          composer to anchor to (owner with a permission prompt instead). */}
      {conversation && treePopoverOpen && !(showMessageInput && !permissionsHoldComposer) && (
        <ForkMapFallback
          conversation={conversation}
          conversationId={conversation._id.toString()}
          currentBranchId={conversation._id.toString()}
          open={treePopoverOpen}
          initialDrillId={mapDrill}
          onClose={closeMap}
          onSwitchToConversation={handleTreeSwitchConversation}
          onForkFromBranch={handleForkFromBranch}
          forkAnyMessage={forkAnyMessage}
          onRewindCurrent={handleRewindCurrent}
        />
      )}

      </div>

      {/* The pinned thread state belongs on the composer's status line, and the
          goal above its box (threadStateNode and goalNode on MessageInput below). When the owner composer is
          not mounted — a permission prompt owns the input, or a non-owner is
          reading — they sit here between the feed and whatever replaces the
          composer, outside data-sv-feed so they can't perturb the virtualizer.
          Each renders nothing when it has nothing to say. */}
      {!ownerComposerMounted && !onSendOverride && <>{goalPanel}{threadStatePanel}</>}

      {/* A hosted conversation's own approval and a permission ask live in
          the transcript's flow (hostedTailCard); the rest dock above the composer. */}
      {decisionItem && conversation && !onSendOverride && !inlineApproval && (
        <ThreadDecisionCard conversationId={conversation._id} asks={pendingDecisions} fallback={decisionStepper?.item ?? null} stepper={decisionStepper} targetNonce={targetMessageId ? targetNonce : undefined} scrollToMessage={scrollToMessageById} />
      )}
      {/* The decision answering this one brings up: its page loads ahead. */}
      {pendingDecisions[1]?.reportSlug && <PreloadDecisionPage slug={pendingDecisions[1].reportSlug} decision={pendingDecisions[1].key.replace(/^decide:/, "")} />}

      {showMessageInput && conversation && runLogEnded && workflowRun && <RunLogEndedBar run={workflowRun as any} />}

      {showMessageInput && conversation && !summaryOnly && !runLogEnded && !permissionsHoldComposer && (
        <div ref={messageInputRef} className="relative">
          {inRevealBand && !bandComposerOpen ? (
            <div className="flex justify-end px-4 pb-3 pt-1">
              <button
                type="button"
                onClick={openBandComposer}
                className="flex items-center gap-1.5 rounded-full border border-sol-border bg-sol-bg-alt px-3 py-1 text-xs text-sol-text-muted transition-colors hover:border-sol-blue/50 hover:text-sol-text"
              >
                <MessageSquare className="h-3.5 w-3.5" />
                Message
              </button>
            </div>
          ) : <>
          {/* The branch map is melded INTO the owner composer box (see the
              branchMapNode prop on MessageInput below), the same way the quote
              ReviewBar tray is — so it reads as one piece with the input rather
              than a floating overlay. treePopoverOpen is owner-only, so only the
              owner branch needs it; the no-composer case is the fixed fallback
              above. */}
          {!effectiveIsOwner ? (
            <NonOwnerMessageInput
              conversation={conversation}
              onForkReply={handleForkReply}
              autoFocusInput={autoFocusInput}
              onPopulateInput={populateInputRef}
              renderInput={sessionBox}
            />
          ) : (
            <>
              {workflowRun?.status === "paused" && workflowRun.gate_prompt ? (
                <div className="absolute left-0 right-0 bottom-full flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-1.5 bg-sol-bg border-t border-sol-magenta/20 text-xs">
                  <span className="text-sol-magenta font-semibold shrink-0">Gate</span>
                  {/* The floor makes the choices wrap to a second line before the prompt disappears. */}
                  <span className="text-sol-text-muted truncate flex-1 min-w-[8rem]" title={workflowRun.gate_prompt}>{workflowRun.gate_prompt}</span>
                  {workflowRun.gate_choices?.map(choice => (
                    <button
                      key={choice.key}
                      onClick={() => handleGateRespond(choice.key)}
                      className="shrink-0 px-1.5 py-0.5 text-meta font-mono font-medium text-sol-magenta border border-sol-magenta/30 rounded hover:bg-sol-magenta/10 transition-colors disabled:opacity-40"
                    >
                      [{choice.key}] {choice.label.replace(/^\[.\]\s*/, "")}
                    </button>
                  ))}
                </div>
              ) : null}
              {sessionBox()}
            </>
          )}
          </>}
        </div>
      )}
      {/* While a picture is open the strip hugs the composer at the bottom, above the picture's backdrop, so the machine stays pickable. */}
      {newSessionPage && <div className={isImageLightboxActive ? "shrink-0 pb-6" : "flex-1 min-h-0"} />}

      {timeline.length > 0 && conversation && composerPresenceEnabled(conversation) && (
        <ReadingMarks
          conversationId={conversation._id.toString()}
          scrollRef={containerRef}
          messageIds={timelineMessageIds}
          onJump={(id) => useInboxStore.getState().requestNavigate(conversation._id, { scrollToMessageId: id })}
          top={headerHeight}
          bottom={messageInputHeight}
        />
      )}

      {timeline.length > 0 && (
        <div data-cc-scroll-tools className="absolute right-3 sm:right-8 z-30 flex items-stretch gap-2.5" style={{ bottom: Math.max(messageInputHeight + 16, 115), transform: rightRailW ? `translateX(-${rightRailW}px)` : undefined, transition: "transform 160ms ease" }}>
          <div className="flex flex-col gap-2">
            <JumpEdgeButton
              edge="top"
              shown={(!isNearTop && isScrollable) || !!hasMoreAbove}
              jumping={jumpPending === 'start'}
              loading={!!isLoadingOlder}
              onPress={() => {
                if (jumpPending === 'start') {
                  handleCancelJump();
                } else if (hasMoreAbove && onJumpToStart) {
                  jumpDirectionRef.current = 'start';
                  setJumpPending('start');
                  onJumpToStart();
                } else {
                  setUserScrolled(true);
                  paginationCooldownRef.current = Date.now() + 1000;
                  scrollToEdgeRef.current('top');
                }
              }}
            />
            {/* Loading only for more content below: in normal mode hasMoreBelow is
                always false, so a fresh open's first page (isLoadingNewer) shows no spinner. */}
            <JumpEdgeButton
              edge="bottom"
              shown={((userScrolled || guestStayAtTop) && !isNearBottom && isScrollable) || endIsElsewhere}
              jumping={jumpPending === 'end'}
              loading={!!isLoadingNewer && !!hasMoreBelow}
              onPress={() => {
                if (jumpPending === 'end') {
                  handleCancelJump();
                  return;
                }
                setGuestStayAtTop(false);
                if (endIsElsewhere && onJumpToEnd) {
                  jumpDirectionRef.current = 'end';
                  setJumpPending('end');
                  onJumpToEnd();
                } else {
                  setUserScrolled(false);
                  paginationCooldownRef.current = Date.now() + 1000;
                  scrollToEdgeRef.current('bottom');
                }
              }}
            />
          </div>
          {(isScrollable || hasMoreAbove || hasMoreBelow) && (
            <div className="hidden sm:block w-2 self-stretch bg-sol-bg-highlight rounded-full overflow-hidden">
              <div
                data-cc-scroll-progress
                ref={scrollProgressRef}
                className="w-full bg-sol-green/80 rounded-full"
                style={{ height: '0%', transition: 'height 0.15s ease-out' }}
              />
            </div>
          )}
        </div>
      )}

      {pendingPermissions && pendingPermissions.length > 0 && (
        <div className={`border-t border-sol-border/40 shrink-0 ${embedded ? "-mx-[9999px] px-[9999px]" : ""}`}>
          {/* The composer, and the suggestion cards above it, wait under a prompt; the cards do not. */}
          {permissionRole === "runner" && <CollabRequestBanner conversationId={proposalConvId!} />}
          <div className="conv-col mx-auto px-2 sm:px-3 md:px-4 py-1.5">
            {permissionRole === "proposer" ? <TeammatePermissions permissions={pendingPermissions as any} /> : <>
            <PermissionProposals permissions={pendingPermissions as any} />
            <PermissionStack
              permissions={pendingPermissions as any}
              onAllowAll={
                (conversation?.agent_type ?? "claude_code") === "claude_code" &&
                effectiveIsOwner &&
                conversation?.status === "active" &&
                effectiveMode !== "bypassPermissions"
                  ? handleEnableBypass
                  : undefined
              }
            />
            </>}
          </div>
        </div>
      )}

      {shareSelectionMode && (
        // Anchored in this pane (main is relative), not the window: a split
        // pane keeps its own bar, and on a phone the bar wraps instead of
        // running off both edges.
        <div className="absolute bottom-4 inset-x-4 mx-auto w-fit z-50 flex flex-wrap items-center justify-center gap-x-3 gap-y-2 bg-sol-bg-alt border border-sol-border rounded-lg shadow-xl px-4 py-3">
          <span className="text-sm text-sol-text-secondary">
            {selectedMessageIds.size} message{selectedMessageIds.size !== 1 ? "s" : ""} selected
          </span>
          {/* Linking the full conversation makes it readable by anyone with
              the link: turning it on is a reviewed press, turning it off one. */}
          <ConsequentialSwitch
            on={shareIncludeConversation}
            ledger={{
              name: "Link full conversation",
              subject: conversation?.title || "This conversation",
              figures: [],
              rows: [
                { k: "Shared page", v: "Links the whole conversation", tone: "warn" },
                { k: "Who reads it", v: "Anyone with the link", tone: "warn" },
                { k: "Selected", v: `${selectedMessageIds.size} message${selectedMessageIds.size !== 1 ? "s" : ""}` },
              ],
              confirm: "Link full conversation",
              keep: "Not now",
            }}
            onTurnOn={() => setShareIncludeConversation(true)}
            onTurnOff={() => setShareIncludeConversation(false)}
            trigger={({ on, press, reviewing }) => (
              <label
                className="flex items-center gap-1.5 text-sm text-sol-text-secondary cursor-pointer select-none"
                title="Add a link to the full conversation on the shared page. This makes the conversation viewable by anyone with that link."
              >
                <input
                  type="checkbox"
                  checked={on}
                  onChange={press}
                  aria-haspopup="dialog"
                  aria-expanded={reviewing}
                  className="accent-[var(--sol-cyan)]"
                />
                Link full conversation
                {on && <span className="text-xs text-sol-text-dim">(becomes public)</span>}
              </label>
            )}
          />
          <button
            onClick={handleCancelShareSelection}
            className="px-3 py-1.5 text-sm text-sol-text-dim hover:text-sol-text-secondary transition-colors"
          >
            Cancel
          </button>
          {chatOn && (
            <button
              onClick={() => handleConfirmShare("chat")}
              disabled={selectedMessageIds.size === 0 || isCreatingShareLink}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-sol-bg hover:bg-sol-border text-sol-text-secondary rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Forward className="w-4 h-4" />
              Send to chat
            </button>
          )}
          <Button
            variant="cyan"
            size="sm"
            onClick={() => handleConfirmShare()}
            disabled={selectedMessageIds.size === 0 || isCreatingShareLink}
          >
            {isCreatingShareLink ? "Creating..." : "Copy share link"}
          </Button>
        </div>
      )}
      {/* The header face's picker (session-characters.md S2), one instance. */}
      <CursorPopover state={headerCharacterPicker}>
        {(rows) => <CharacterPicker rows={rows as any} onDone={headerCharacterPicker.close} />}
      </CursorPopover>
      <SelectionQuoteToolbar conversationId={conversation?._id ?? ""} />
      {conversation && hostsOverview && (
        <OverviewEdge conversationId={conversation._id.toString()} onJumpToMessage={scrollToMessageById} onWidth={setOverviewW} />
      )}
      {conversation && hostsCommentRail && (
        <Suspense fallback={null}>
          <CommentDock conversationId={conversation._id.toString()} onJumpToMessage={scrollToMessageById} />
        </Suspense>
      )}
    </main>
    </TeamProposalContext.Provider>
    </ReviewComposerContext.Provider>
    </ImageGalleryProvider>
    </LiveTailContext.Provider>
    </HostedCardShownContext.Provider>
    </HostedAskingContext.Provider>
    </DecisionHomeSessionContext.Provider>
    </DecisionReviewsContext.Provider>
    </ChatWakeContext.Provider>
    </RevealAncestryCtx.Provider>
    </BrowserSessionContext.Provider>
    </CastBrowserRowContext.Provider>
    </ChangesProvider></WorktreesProvider>
    </FilePathContext.Provider>
    </HighlightContext.Provider>
    </ReferenceScopeContext.Provider>
  );
  devCountElements("ConversationView2", el, performance.now() - renderStart);
  return el;
}
);

// memo: the parents (InboxConversation, ConversationDiffLayout) re-run several
// times per session switch on their own hooks; without memo every one of those
// passes re-ran this 5k-line body (measured 44 body executions per switch).
export const ConversationView = memo(forwardRef<ConversationViewHandle, ConversationViewProps>(ConversationViewInner));
