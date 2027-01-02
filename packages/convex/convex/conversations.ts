import { currentSettleAsk } from "@codecast/shared/contracts/settleAsk";
import { refuseNewWorkOn, requirePlaceable } from "./lib/recordsMachine";
import { forgetNarrative } from "./lib/sessionNarrativeTrigger";
import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";
import { sessionRunning } from "./lib/sessionSettle";
import { hasDeliverableMessage, outlivesStation } from "./lib/closeAside";
import { rowAsks } from "./lib/rowAsks";
import { isCodecastResume } from "./pendingMessageWrites";
import { ownPendingBeforeAsked, parkedNow } from "./lib/decisionRing";
import { sanitizeConvexObjectKeys } from "./lib/convexFieldNames";
import { noteWriteCause } from "./lifecycleEvents";
import { isClaudeSubagentSessionId } from "@codecast/shared/contracts/claudeSubagentSession";
import { runsInParentProcess } from "@codecast/shared/contracts/runsInParent";
import { normalizeRemoteAddress, withNormalizedRemotes } from "@codecast/shared/contracts/remoteUrl";
import { cleanChatCarry } from "@codecast/shared/contracts/cleanChat";
import { recordedRepoForFolder } from "./lib/checkoutRepository";
import { isOwnRemote, peopleOf } from "./lib/ownRemote";
import { dropMoveWait, isOlderCopy, writesFromMachineLeft } from "./lib/moveOrder";
import { processRowFields, rebindRunsInParentPatch, runsInParentAtCreate } from "./lib/runsInParentStamp";
import { inboxFlatFieldsOf, wakeFieldsOf } from "./wakeCost";
import { cliSessionClassifier, recencyRankOf, type RecencyRank } from "./cliSessionClassifier";
import { mutation, query, internalMutation, internalQuery, type QueryCtx, type MutationCtx } from "./functions";
import { v } from "convex/values";
import { clipText } from "./lib/wellFormed";
import { resolveFirstMessageTitles } from "./lib/provisionalTitle";
import { commandModelArgs, enqueueStartSession, launchModelKeyOf, modelIsFromDefault, resolveOwnerDevice } from "./lib/startQueue";
import { fleetRowFields, subagentEnded } from "./subagentFleet";
import { fixedPinRefusal, leaveStartQueue, pinKeptFrom, startQueuedForResume } from "./lib/startQueue";
import { CLOUD_UNPARK_PATCH, parkOnCloudHost, resolveCloudDevice, supersedeCloudSpawns, unparkForMove } from "./cloudPlacement";
import { cloudSeedArg, cloudStartFromArg, effectiveStartFrom, cloudWorkspaceValidator, findSharedCheckoutOccupant } from "./cloudPlacement";
import { cloudPlacementFor,
  checkoutInUseMessage,
  posixRepoBasename,
  agentTypeChangeRefusal,
  titleLine,
} from "@codecast/shared/contracts";
import { enqueueCloudSpawn } from "./cloudPlacement";
import { forkedFromDetails } from "./lib/forkedFromDetails";
import { SHARE_LINK_CONVERSATION_FIELDS } from "./lib/shareLinkFields";
import { bornRunProfile, codexProfileCarry, codexProfileForkTarget, runBirthArgs, runsCodexFor } from "./codexProfileLaunch";
import { refuseOpencodeProfileFork, stampOpencodeStoreProfile } from "./opencodeProfileLaunch";
import { claudeAccountFork, claudeProfileCarry, claudeProfileForkTarget, claudeProfileModelPatch, noMemoryTarget, orList, profileReconfigure, requireClaudeProfileRestart } from "./sessionLaunch";
import { isConversationSafetyBlocked, safetyBlockPatch } from "./conversationSafety";
import { onFreshApiErrorPark } from "./lib/apiErrorPark";
import { callerFirst, findConversationBySessionReference, resolveConversationRefRanked, findConversationByAnyRefWhere, findConversationByAnyRef, otherShortIdMatches, distinctShortRef, withDistinctShortIds } from "./conversationSessionLookup";
import { applyHideTransition, cascadeHideToNestedChildren } from "./cleanup";
import { paginationOptsValidator } from "convex/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import type { AgentStatus } from "@codecast/shared/contracts";
import { PATCHABLE_CONVERSATION_FIELDS, dialogAsks, dialogRowFields, forkSeedClientId, isCompactionSummaryMessage, openToolBlocker } from "@codecast/shared/contracts";
import { identityFieldsOf } from "./lib/sessionIdentityFields";
import { normalizeCharacterFields } from "@codecast/shared/contracts/sessionCharacter";
import { isHotRow, packLivenessResult, packWireMap, splitRows } from "@codecast/shared/contracts/inboxSplit";
import {
  openTasksVouchForWaiting,
  LOOP_OVERDUE_GRACE_MS,
  computeBucketStale,
  digestProjection,
  inboxEpoch,
  emptyInboxTally,
  computeFold,
  isBelowFoldAt,
  rollupParentIdOf,
  rideLeadPlacements,
  selectWorkingSet,
  WORKING_SET_RECENCY_MS,
  HISTORY_IMPORT_INBOX_MS,
  BLOCKED_BANNER_KINDS,
  deriveLiveAt,
  isClosedSession,
  trustedStatusAt,
  childAskingAt,
  rowLastTurnAllowsPark,
  INBOX_FACT_FIELDS,
  INBOX_PROJECTION_VERSION,
  INBOX_TRUNCATION_KINDS,
  INBOX_WINDOW_CAPS,
  isAssignedAwayFromViewer,
  underOwnersModel,
  isInboxMember,
  ownerToldThisEpisode,
  escalatedToViewer,
  escalatedAsks,
  type OwnersModelRow,
  liftsAskingSession,
  type InboxBucket,
  type InboxPlacement,
  type InboxProjection,
  type InboxTruncation,
  type SessionActivity,
} from "@codecast/shared/contracts";
import { rowLiveDeadlines, pinPredatesUserMessage, placeProjectableRow } from "@codecast/shared/contracts/inboxPlacement";
import { Doc, Id } from "./_generated/dataModel";
import { checkRateLimit } from "./rateLimit";
import { verifyApiToken } from "./apiTokens";
import { internal } from "./_generated/api";
import { resetConversationPendingMessages, cancelQueuedMessagesOnKill, enqueuePendingMessage } from "./pendingMessages";
import { CLEAN_PAGE_MAX_DRAWABLE, pageCleanRows, latestImagePreviewUrl, listConversationFileChanges } from "./lib/messageReads";
import { inboxVisibilityFields, INBOX_PINNED_CAP, pinCapExceeded, PIN_CAP_ERROR } from "./inboxProjection";
import { cancelTasksBoundToConversation, rearmStoppedTriggers, stampRunConversation } from "./lib/agentTaskRows";
import { liveTasksOf } from "./dormancy";
import { advanceForkCopy, type ForkCopyCtx } from "./forkCopy";
import { hasRecentPendingDaemonCommand, extractDaemonCommandConversationId, enqueueResumeSession, enqueueHibernateSession, requireSessionCommandTarget, findSessionCommandByRequest, recentConversationCommands, validateSessionCommandRequestId, stopAndSendForUser, insertEscapeCommand, dropHeldStart } from "./daemonCommandUtils";
import { normalizePaneUrl } from "@codecast/shared/contracts/browserPaneOffer";
import { AGENT_MODEL_CONFIG, AGENT_CLIENTS, modelAgentKey, fromConvexAgentType, localAgentTypeOf, toConvexAgentType, normalizeThreadState, parseThreadStateStatus, clearedThreadStateFields, THREAD_STATE_RESULT_MAX_CHARS, formatAgentSwitchNotice, findModelOption, splitJoinedModelEffort, canSessionBecomeAgent, agentForksFromAnyMessage, agentForksNatively, isHostedAgentType, computeConversationTaskStats, isTodoStatTool } from "@codecast/shared/contracts";
import { shouldShowInInbox, isNoiseTitle, isOrphanOrSubagent, isAdoptedChild, isRunLog, isSessionIdle, deriveSessionActivity, lastRoleIsUserOf, classifyWorkState, normalizeWorkStateFilter, trustedAgentStatus, subagentIsProducing, openToolCallAt, userRestOf, userRestStampOf, isSettleVerdictCurrent, ACTIVE_AGENT_STATUSES, SUBAGENT_PRODUCING_GRACE_MS, SUBAGENT_TOOL_CALL_CAP_MS, HEARTBEAT_ALIVE_MS, STATUS_TRUST_TTL_MS, AGENT_IDLE_GRACE_MS, type WorkState } from "./inboxFilters";
import { scheduleLiveActivityRefresh } from "./lib/liveActivityRefresh";
import { nestParentIdOf, subagentLinkFields } from "./ccAccountsShared";
import { isSessionOwner, ownerRowsForUser, ownPeerByItsSpawnersHuman, sessionOwnerRow, teamOwnerRowsForUser } from "./sessionOwners";
import { isTeamOwnedConversation, overlayViewerTriage, putAwayRowFields, recordViewerTriage, refuseHidingTeamSession } from "./lib/viewerTriage";
import { liveAccountLabel, maskedSessionError, ownerPinOverlay, readsSessionAccount, sessionAccountNames, sessionErrorFor } from "./lib/poolLogins";
import { beforeOrNamed, emailHidden, findMemberByName, inboxNamer, namerFor, personNameFor, personNamer, type MemoGet } from "./lib/personNaming";
import { holdRead, inboxMemoGet, inboxOwnersOf, makeMemoGet, ownersModelOnMemo, stampWorkItems, userMembershipsMemo, withInboxOwners, ownPlainRows, recentEligible, recentPastCap } from "./lib/inboxOwners";
export { makeMemoGet, type InboxEnrichSkip };
import { handoffsByParent, listedHandoff, listingRule, nestedOnParentCard, newestChildren, parentOwnedChildFields, sentOnParentCard, spellAbsentAsNull, withAdoptedChildren, type InboxEnrichSkip } from "./lib/ownedChildRows";
import { keepIdOffTemporaryList, releaseDeadParentChildrenLater } from "./lib/deadParentRelease";
import { hideConversationForViewer, mayHideForViewer, unhideConversationForViewer, viewerHiddenConversationIds } from "./inboxHides";
import { approxMessageBytes, clipNavigatorRow, filterUserMessages, isImportNotice, isNavigableUserMessage, navPromptField, navPromptPatch, toNavigatorRow, type FilteredUserMessage } from "./userMessagesFilter";
import {
  isTeamMember,
  canTeamMemberAccess,
  canTeamMemberReadSummary,
  canOwnerOrTeamAccess,
  checkConversationAccess,
  isConversationTeamVisible,
  createTeamFeedFilter,
  resolveTeamForPath,
  resolveCreationPrivacy, fallbackTeamForNoRules,
  inheritedChildPrivacy,
  isConversationOwner,
  resolveVisibilityMode,
  buildShareUpdate,
  buildPathRestampUpdate,
  teamFloorScope,
  type AccessLevel,
  type TeamFloor,
  matchDirectoryMapping,
  PRIVATE_LOCK,
} from "./privacy";
import { sharingRulesFor } from "./lib/sharingRules";
export { attachSenderIdentities, conversationAuthorForAccess };
import { currentMembershipVisibility, effectiveMembershipVisibility } from "./teamVisibility";
import { activeTeamMembershipFor, canAccessConversation, childrenForReader, conversationAccessMemo, isExpiredTemporary, planLineFor, prStatusOverlay, rememberSessionId, stampPrStatus, teamReadLevelMemo, workIdsOverlay, workItemsOverlay } from "./lib/access";
import { LIVE_RUN_STATUSES } from "./lib/parkedWake";
import { placement as linkPlacement } from "./lib/repoLinkPlacement";
import { resolveWaitingOn, writeWaitingOn } from "./lib/waitingOn";
import { dormantRailActivities, tallyInboxRows } from "./lib/sessionsTally";
import { scheduleSessionWaiters } from "./lib/workerSettleTrigger";
import { linkedPullRequestNumbers } from "./lib/prSessions";
import { inheritNoMemory, noMemoryFor, RESTART_GHOST_ARGS, type RestartGhostContext } from "./lib/sessionStarts";
import { leavesNoMemory, resolveSearchSelf, searchParentLookup, selfFamilyTest } from "./lib/searchSelf";
import { copyPrivacy, patchConversationVisibility } from "./lib/conversationVisibility";
import { isStaff } from "./lib/staff";
import { batchScanConversations, paginateTeamFeed } from "./feedPagination";
import { mergeUserMessageFeed, type FeedCandidate } from "./messageFeed";
import { assignConversationToBucketForUser, resolveLabelConvIds, matchBucketByName } from "./buckets";
import { advanceCommentsAccessRevision } from "./commentViewWrites";
import { projectOverlaps } from "./projectPaths";
import {
  parseSearchTerms,
  contentMatchesAnyTerm,
  conversationMatchesAllTerms,
  rankConversationsByCoverage,
  groupMessagesByConversation,
  evidenceWithFields,
  relevanceOf,
  missingWords,
  partialCoverage,
  bestMessages,
  searchFieldsOf,
  originMatch,
  type RankedConversation,
  type ParsedTerms,
} from "./searchCore";
import { MIRROR_WINDOW_MS } from "./searchMirror";
import { READ_PAGE_SIZE, READ_STEP_BYTES, comparePosition, isCompactionRow, earlySummaryPlacer, messageHasFindTerms, scanCursorValidator, scanResumePosition, type ScanCursor, type ScanPosition } from "./lib/conversationRead";
import { addEvidence, emptyEvidence, parseSearchTerms as parseFindTerms, parseSessionQuery, relevanceTier, snippetAround, stripWrapperTags, type SessionQuery } from "@codecast/shared/search";
import { narrowByOperators, type OperatorCandidate, type OperatorScope } from "./sessionQuerySearch";
import { requireUser } from "./lib/auth";
import { isDaemonManagedRow, liveConversationIdSet, managedRowsOf } from "./lib/liveSessions";
import { isDeletedSession } from "./lib/deletedSessions";
import { conversationMovedAwayFrom } from "./lib/movedSessions";
import { touchDaemonLastSeen } from "./lib/daemonLiveness";
import { readLocalViewRevision, runLocalCommand } from "./localFirstCommands";
import { claimShareToken } from "./lib/shareToken";
import { recordAuthorityEvent } from "./lib/authorityEvents";
import {
  FAVORITES_GRANT_KEY,
  FAVORITES_VIEW_CONTRACT_ID,
  FAVORITES_VIEW_KEY,
  grantedView,
  projectFavoriteMembership,
  unauthenticatedView,
} from "./smallViewContracts";
import {
  favoriteCoverageForConversation,
  setFavoriteWithRevision,
  toggleFavoriteWithRevision,
} from "./favoriteViewWrites";
import { attachSenderIdentities, conversationAuthorForAccess, formatSlugAsTitle, generateShareToken, isNonEmptyMessage, personNameForAccess, privateConversationList, publicPersonLabel, publicPersonName, publicPreviewFields, publicTranscriptMessages } from "./lib/conversationBasics";
import { inheritLink } from "./lib/priorityLinkWrite";
import { parseServesHint } from "@codecast/shared/contracts/priorities";
import { priorityOfNest } from "./lib/prioritySessionRow";
import { killRetires } from "./lib/prioritySessionRow";
import { queuedResumeFor } from "./lib/queuedResume";
import { refuseSeatKill, recordStop, stopView, type StoppedBy } from "./lib/seatKill";
import { stashedAtWithRide, stashedForViewer } from "./lib/stashRide";
import { performSetThreadState } from "./lib/threadStateWrite";
import { CHILD_AUQ_PROBE_BUDGET, LIVE_POOL_HYDRATE_BUDGET, prioritizeLivePoolIds, sampledReadSizes } from "./lib/livePoolBudget";
export { generateShareToken, isNonEmptyMessage };

// Single relevance-ranked search-index lookup shared by every message-search
// surface (web searchConversations, searchForCLI, feedForCLI). One combined
// lookup instead of a per-term fan-out: per-lookup overhead dominates on long
// queries (a 7-term query = 7 index scans) and timed out the whole Convex query.
// BM25 already ranks docs matching more/rarer terms first, so a single pool is
// also the better candidate set for coverage ranking. The take() is the recall/speed
// knob: message docs can be large (tool results), so a bigger pool costs bytes.
//
// NOTE: `.take()` bounds only what's RETURNED, not what the full-text index
// SCANS. For a token that appears across a large fraction of the multi-million-
// row messages table (any common word), search_content_v2 scores the whole
// posting list and exceeds the query budget regardless of take size. That is
// why content search serves from the message_search_recent mirror (bounded
// corpus, see searchMirror.ts) whenever its cron is caught up — the deep index
// below is only the fallback while the mirror is cold or its walker is behind
// (its staleness then shows as timeouts again, ct-37627).
// The narrow shape every search consumer actually reads. Both tiers project
// to it so the mirror and the deep index are interchangeable downstream
// (_id is the real messages id either way — deep links depend on it).
type SearchPoolMessage = {
  _id: Id<"messages">;
  conversation_id: Id<"conversations">;
  role: Doc<"messages">["role"];
  content: string;
  timestamp: number;
  tool_calls_count?: number;
  tool_results_count?: number;
};

type SearchPoolFilter = {
  conversation_id?: Id<"conversations">;
  user_id?: Id<"users">;
  team_id?: Id<"teams">;
};

// The message index content search reads right now, as one function: the
// recent mirror while its walker is caught up, else the deep messages index,
// which can only be narrowed to one conversation (its sole filter field).
// Rows one message lookup returns. A lookup that comes back full may have left
// matches behind, so a word the pool lacks is unknown there, not absent.
const MESSAGE_POOL_TAKE = 512;

async function messageSearchTier(ctx: QueryCtx): Promise<{
  tier: "recent" | "deep";
  search: (text: string, filter?: SearchPoolFilter, take?: number) => Promise<SearchPoolMessage[]>;
}> {
  // search_mirror_live changes only on liveness transitions, so this read
  // keeps open search subscriptions stable (the walker's per-tick cursor row
  // must never be read here — it would re-run every open search each tick).
  const mirror = await ctx.db.query("search_mirror_live").first();
  if (mirror?.live) {
    return {
      tier: "recent",
      search: async (text, filter = {}, take = MESSAGE_POOL_TAKE) => {
        const rows = await ctx.db
          .query("message_search_recent")
          .withSearchIndex("search_content_r2", (q) => {
            let base: any = q.search("content", text);
            if (filter.conversation_id) base = base.eq("conversation_id", filter.conversation_id);
            if (filter.user_id) base = base.eq("user_id", filter.user_id);
            if (filter.team_id) base = base.eq("team_id", filter.team_id);
            return base;
          })
          .take(take);
        return rows.map((r) => ({
          _id: r.message_id,
          conversation_id: r.conversation_id,
          role: r.role,
          content: r.content,
          timestamp: r.timestamp,
          tool_calls_count: r.tool_calls_count,
          tool_results_count: r.tool_results_count,
        }));
      },
    };
  }
  return {
    tier: "deep",
    search: async (text, filter = {}, take = MESSAGE_POOL_TAKE) => {
      if (filter.user_id || filter.team_id) return [];
      const docs = await ctx.db
        .query("messages")
        .withSearchIndex("search_content_v2", (q) => {
          const base = q.search("content", text);
          return filter.conversation_id ? base.eq("conversation_id", filter.conversation_id) : base;
        })
        .take(take);
      return docs.map((m) => ({
        _id: m._id,
        conversation_id: m.conversation_id,
        role: m.role,
        content: m.content ?? "",
        timestamp: m.timestamp,
        tool_calls_count: m.tool_calls?.length,
        tool_results_count: m.tool_results?.length,
      }));
    },
  };
}

async function fetchMessageSearchPool(
  ctx: QueryCtx,
  terms: ParsedTerms,
  // Caller identity for SCOPED lookups. The global lookup truncates at 512
  // BM25-ranked rows BEFORE any visibility filtering, so one user's
  // term-heavy private sessions can push every hit the caller may actually
  // see below the cutoff ("workflow" returned zero for everyone while one
  // account's eval sessions owned 464 of the 512 pooled rows). Per-caller and
  // per-team lookups carve out pools the flood cannot touch; the global
  // lookup stays as the catch-all for restamped/edge rows. Scope stamps on
  // mirror rows are snapshots — visibility is still enforced downstream
  // against the live conversation doc.
  scope?: { userId: Id<"users">; teamIds: Id<"teams">[] },
): Promise<{ pool: SearchPoolMessage[]; tier: "recent" | "deep"; saturated: boolean }> {
  if (terms.all.length === 0) return { pool: [], tier: "deep", saturated: false };
  const searchQuery = terms.lookup;
  const { tier, search } = await messageSearchTier(ctx);
  // Scoped lookups FIRST: coverage ranking downstream is a stable sort, so
  // within a coverage tier pool order decides who survives the candidate
  // slice — the caller's own rows must precede the (possibly flooded)
  // global batch. The deep index has no user/team filter and answers those
  // lookups with nothing.
  const lookups = [];
  if (scope && tier === "recent") {
    lookups.push(search(searchQuery, { user_id: scope.userId }));
    // Bounded: lookup count is what blows budgets, and the global lookup
    // already covers whatever a capped-out team list would have added.
    for (const teamId of scope.teamIds.slice(0, 4)) {
      lookups.push(search(searchQuery, { team_id: teamId }));
    }
  }
  lookups.push(search(searchQuery));
  const batches = await Promise.all(lookups);
  const seen = new Set<string>();
  const pool: SearchPoolMessage[] = [];
  for (const batch of batches) {
    for (const r of batch) {
      const key = r._id.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      pool.push(r);
    }
  }
  return { tier, pool, saturated: batches.some((batch) => batch.length >= MESSAGE_POOL_TAKE) };
}

// How many operator-narrowed sessions get a text lookup of their own. The
// shared pool above can miss a narrowed session whose matches rank low
// globally, so every narrowed session the pool and its title have not already
// matched in full is searched on its own, newest first, with a small take
// each, until this many lookups; a cut is reported as truncated.
const OPERATOR_TEXT_LOOKUPS = 150;
const OPERATOR_TEXT_BATCH = 25;
const OPERATOR_TEXT_TAKE = 20;

type OperatorHit = OperatorCandidate & { messages: SearchPoolMessage[]; scores: number[]; coverage: number; relevance: number; missing: string[] };

// Session query operators (file:, commit:, pr:, ...) narrow the conversations
// first (sessionQuerySearch.ts); the query's free text then runs over only
// those. Shared by searchConversations and searchForCLI, so the web page and
// `cast search` answer an operator query with the same sessions. With no text
// every narrowed session is a hit, newest matching change first.
async function searchByOperators(
  ctx: QueryCtx,
  q: SessionQuery,
  scope: OperatorScope,
  opts: { userOnly: boolean; skipPool?: boolean },
): Promise<{ hits: OperatorHit[]; terms: ParsedTerms; tier: "recent" | "deep"; truncated: string[] } | { error: string }> {
  const narrowed = await narrowByOperators(ctx, q, scope);
  if ("error" in narrowed) return narrowed;
  const truncated = narrowed.truncated;
  const terms = parseSearchTerms(q.text);
  const tier = await messageSearchTier(ctx);
  if (terms.all.length === 0) {
    return { terms, tier: tier.tier, truncated, hits: narrowed.candidates.map((c) => ({ ...c, messages: [], scores: [], coverage: 1, relevance: 1, missing: [] })) };
  }

  const byId = new Map(narrowed.candidates.map((c) => [c.conv._id.toString(), c]));
  const groups = new Map<string, SearchPoolMessage[]>();
  const add = (msgs: SearchPoolMessage[]) => {
    for (const m of msgs) {
      const id = m.conversation_id.toString();
      if (!byId.has(id)) continue;
      if (opts.userOnly && m.role !== "user") continue;
      if (!contentMatchesAnyTerm(m.content || "", terms)) continue;
      const list = groups.get(id) ?? [];
      if (!list.some((x) => x._id === m._id)) list.push(m);
      groups.set(id, list);
    }
  };
  if (!opts.skipPool) {
    add((await fetchMessageSearchPool(ctx, terms, { userId: scope.viewerId, teamIds: scope.teamIds })).pool);
  }
  // A session's title and summaries count as text too: a pseudo-message that
  // takes part in coverage ranking and is dropped from the returned matches.
  const TITLE_ROW = "title" as unknown as Id<"messages">;
  if (!opts.userOnly) {
    for (const c of narrowed.candidates) {
      const fields = searchFieldsOf(c.conv).join(" ");
      if (!fields || !contentMatchesAnyTerm(fields, terms)) continue;
      const id = c.conv._id.toString();
      groups.set(id, [...(groups.get(id) ?? []), {
        _id: TITLE_ROW, conversation_id: c.conv._id, role: "user", content: fields, timestamp: c.matchedAt,
      }]);
    }
  }

  const searchQuery = terms.lookup;
  const unmatched = narrowed.candidates.filter((c) => {
    const found = groups.get(c.conv._id.toString());
    return !found || !conversationMatchesAllTerms(found, terms);
  });
  const lookups = unmatched.slice(0, OPERATOR_TEXT_LOOKUPS);
  for (let i = 0; i < lookups.length; i += OPERATOR_TEXT_BATCH) {
    const batch = lookups.slice(i, i + OPERATOR_TEXT_BATCH);
    (await Promise.all(batch.map((c) => tier.search(searchQuery, { conversation_id: c.conv._id }, OPERATOR_TEXT_TAKE)))).forEach(add);
  }
  if (unmatched.length > lookups.length) {
    truncated.push(`searched the text in the newest ${lookups.length} of ${unmatched.length} narrowed sessions; narrow further to reach the rest`);
  }

  const hits: OperatorHit[] = rankConversationsByCoverage(groups, terms).map((r) => {
    const candidate = byId.get(r.convId)!;
    const real = r.messages.map((m, i) => ({ m, score: r.scores[i] })).filter(({ m }) => m._id !== TITLE_ROW);
    const evidence = evidenceWithFields(r, searchFieldsOf(candidate.conv), terms);
    return {
      ...candidate,
      coverage: r.coverage,
      relevance: relevanceOf(evidence, terms),
      missing: missingWords(evidence, terms),
      messages: real.map(({ m }) => m),
      scores: real.map(({ score }) => score),
    };
  });
  hits.sort((a, b) => b.coverage - a.coverage || b.matchedAt - a.matchedAt);
  return { hits, terms, tier: tier.tier, truncated };
}

/** A search scope's people as a list with the viewer first, the order the
 *  operator walks (checkout roots, remotes) spend their budgets in. */
function usersViewerFirst(userById: Map<string, Doc<"users">>, viewerId: Id<"users">): Doc<"users">[] {
  const viewer = userById.get(viewerId.toString());
  return [...(viewer ? [viewer] : []), ...[...userById.values()].filter((u) => u._id !== viewerId)];
}

// Days of message history the recent tier covers — returned to clients so UI
// copy about content-search coverage stays truthful if the window changes.
const CONTENT_WINDOW_DAYS = Math.round(MIRROR_WINDOW_MS / 86_400_000);

// ONE WORKSPACE PER READ. The scope every session search and feed reads
// through: which teams' sessions the caller sees, who their members are, and
// two gates per conversation. `isVisible` says a session is LISTED (its title
// and summaries may show); `contentVisible` says its CONTENT may show
// (prompts, message snippets, the opening prompt). A teammate's session shared
// as a summary passes the first and fails the second.
//
// Which teams: an explicit team (membership-proven; a team the caller is not in
// is an error), else the one a directory mapping names, else the caller's
// active team (resolveInboxTeamScope), else none, which is the personal
// workspace. Every team the caller belongs to only when the caller asks for it
// by name (allTeams), and then each row says which team it came from
// (workspaceOf). The caller's own sessions follow their routing (see isOwn); `ownTeamId` is
// set when a team was named or mapped, for reads that keep the caller's own
// sessions inside it too.
type ReadScope = {
  teamIds: Id<"teams">[];
  ownTeamId: Id<"teams"> | undefined;
  teamUsers: Doc<"users">[];
  userById: Map<string, Doc<"users">>;
  isVisible: (conv: Doc<"conversations">) => boolean;
  contentVisible: (conv: Doc<"conversations">) => boolean;
  workspaceOf: (conv: Doc<"conversations">) => string;
  teamNameOf: (conv: Doc<"conversations">) => string | undefined;
};

async function resolveReadScope(
  ctx: QueryCtx,
  userId: Id<"users">,
  user: Doc<"users">,
  opts: { teamId?: Id<"teams">; projectPath?: string; allTeams?: boolean; mineOnly?: boolean },
): Promise<ReadScope | { error: string }> {
  let teamIds: Id<"teams">[] = [];
  let ownTeamId: Id<"teams"> | undefined;
  if (opts.teamId) {
    if (!(await isTeamMember(ctx, userId, opts.teamId))) return { error: "Unauthorized team" };
    teamIds = [opts.teamId];
    ownTeamId = opts.teamId;
  } else if (opts.allTeams) {
    const memberships = await ctx.db
      .query("team_memberships")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .collect();
    teamIds = memberships.map((m) => m.team_id);
  } else {
    if (opts.projectPath) {
      const mappings = await ctx.db
        .query("directory_team_mappings")
        .withIndex("by_user_id", (q) => q.eq("user_id", userId))
        .collect();
      const mapped = matchDirectoryMapping(mappings, opts.projectPath)?.team_id;
      if (mapped && (await isTeamMember(ctx, userId, mapped))) ownTeamId = mapped;
    }
    const team = ownTeamId ?? (await resolveInboxTeamScope(ctx, userId));
    teamIds = team ? [team] : [];
  }
  if (opts.mineOnly) teamIds = [];

  const floors = new Map<string, TeamFloor>();
  const teamNames = new Map<string, string>();
  const userById = new Map<string, Doc<"users">>();
  for (const teamId of teamIds) {
    const floor = await teamFloorScope(ctx, teamId);
    floors.set(teamId.toString(), floor);
    if (opts.allTeams) teamNames.set(teamId.toString(), (await ctx.db.get(teamId))?.name ?? "");
    for (const u of floor.members) userById.set(u._id.toString(), u);
  }
  const teamUsers = [...userById.values()];
  userById.set(userId.toString(), user);

  // The caller's own sessions follow their routing like everyone else's: a
  // team read lists those routed to that team, a personal read those routed
  // to none. Only an all-teams or mine-only read lists all of them.
  const ownAnywhere = !!opts.allTeams || !!opts.mineOnly;
  const scopeTeam = teamIds.length === 1 ? teamIds[0].toString() : null;
  const isOwn = (conv: Doc<"conversations">) =>
    conv.user_id.toString() === userId.toString() &&
    (ownAnywhere || (scopeTeam ? String(conv.team_id ?? "") === scopeTeam : !conv.team_id));
  const floorFor = (conv: Doc<"conversations">) => (conv.team_id ? floors.get(conv.team_id.toString()) : undefined);
  const isVisible = (conv: Doc<"conversations">): boolean => {
    if (isRunLog(conv)) return false;
    if (isOwn(conv)) return true;
    return floorFor(conv)?.isVisible(conv) ?? false;
  };
  const contentVisible = (conv: Doc<"conversations">): boolean => {
    if (isRunLog(conv)) return false;
    if (isOwn(conv)) return true;
    return floorFor(conv)?.contentVisible(conv) ?? false;
  };
  const workspaceOf = (conv: Doc<"conversations">) => (conv.team_id ? `team:${conv.team_id}` : `user:${userId}`);
  const teamNameOf = (conv: Doc<"conversations">) => (conv.team_id ? teamNames.get(conv.team_id.toString()) : undefined);

  return { teamIds, ownTeamId, teamUsers, userById, isVisible, contentVisible, workspaceOf, teamNameOf };
}

// A session as search may read it for this viewer: a session whose content is
// hidden keeps only its listed fields (title, summaries, earlier titles), never
// its opening prompt.
function searchableAs(scope: Pick<ReadScope, "contentVisible">, conv: Doc<"conversations">): Doc<"conversations"> {
  return scope.contentVisible(conv) ? conv : { ...conv, first_prompt: undefined };
}

// Which workspace a CLI row belongs to, and its team's name when the read
// spans every team, so rows from two teams never read as one list.
function scopeLabels(scope: ReadScope, conv: Doc<"conversations">): { workspace: string; team?: string } {
  const team = scope.teamNameOf(conv);
  return { workspace: scope.workspaceOf(conv), ...(team ? { team } : {}) };
}

// The web search queries' scope: one workspace (the named team, else the
// active one, else personal), or every team when the caller asks for it.
async function loadConversationSearchScope(
  ctx: QueryCtx,
  userId: Id<"users">,
  user: Doc<"users">,
  args: { mineOnly?: boolean; activeTeamId?: Id<"teams">; allTeams?: boolean },
): Promise<ReadScope> {
  const scope = await resolveReadScope(ctx, userId, user, {
    teamId: args.activeTeamId,
    allTeams: args.allTeams,
    mineOnly: args.mineOnly,
  });
  // A named team the caller is not a member of scopes to their own sessions.
  if ("error" in scope) return resolveReadScope(ctx, userId, user, { mineOnly: true }) as Promise<ReadScope>;
  return scope;
}

// Titles and summaries aren't covered by the message index — search them
// directly so a session like "Poll render debug" surfaces even when no
// message body matches. subtitle (multi-line generated summary) and
// idle_summary (one-line blurb) catch sessions the user remembers by their
// summary wording rather than their title. These scans run over the (small)
// conversations table, so they stay within budget even when the message
// full-text search can't (see the fetchMessageSearchPool NOTE) — which is why
// searchConversationTitles exposes them on their own.
// The sessions whose title, subtitle or idle summary the index matches, up to
// TITLE_FIELD_TAKE per field, before any visibility filter. `saturated` when a
// field hit its cap, so more sessions may match than were read.
const TITLE_FIELD_TAKE = 50;
async function titleFieldRows(ctx: QueryCtx, searchQuery: string) {
  const fieldHits = await Promise.all([
    ctx.db
      .query("conversations")
      .withSearchIndex("search_title_v2", (q) => q.search("title", searchQuery))
      .take(TITLE_FIELD_TAKE),
    ctx.db
      .query("conversations")
      .withSearchIndex("search_subtitle", (q) => q.search("subtitle", searchQuery))
      .take(TITLE_FIELD_TAKE),
    ctx.db
      .query("conversations")
      .withSearchIndex("search_idle_summary", (q) => q.search("idle_summary", searchQuery))
      .take(TITLE_FIELD_TAKE),
  ]);
  return { rows: fieldHits.flat(), saturated: fieldHits.some((hits) => hits.length >= TITLE_FIELD_TAKE) };
}

async function fetchTitleFieldHits(
  ctx: QueryCtx,
  terms: ParsedTerms,
  // How the viewer may read each session (searchableAs): a session whose
  // content is hidden matches on its listed fields alone.
  view: (conv: Doc<"conversations">) => Doc<"conversations"> = (conv) => conv,
) {
  const { rows } = await titleFieldRows(ctx, terms.lookup);
  // The index matches any one word; a session qualifies only by the same
  // coverage rule content search uses, so "jon stewart" does not surface every
  // summary that mentions a Jon. Best coverage first.
  const convs = new Map<string, Doc<"conversations">>();
  const groups = new Map<string, Array<{ content: string }>>();
  for (const hit of rows) {
    const conv = view(hit);
    const convId = conv._id.toString();
    if (convs.has(convId)) continue;
    convs.set(convId, conv);
    groups.set(convId, [{ content: searchFieldsOf(conv).join(" ") }]);
  }
  return new Map(rankConversationsByCoverage(groups, terms).map((r) => {
    const conv = convs.get(r.convId)!;
    return [r.convId, searchCandidate(conv, { coverage: r.coverage }, terms)];
  }));
}

// One search result in the making: a conversation, the pooled messages that
// matched in it, and how well the whole answers the query once its own fields
// (title, summaries, opening prompt, earlier titles) count. Every search
// surface ranks and renders from this shape.
type SearchCandidate = {
  conv: Doc<"conversations">;
  messages: SearchPoolMessage[];
  /** Parallel to `messages`: which rows show the query best. */
  scores: number[];
  coverage: number;
  relevance: number;
  /** Query words the session holds nowhere, messages or own fields. */
  missing: string[];
  /** Worker sessions folded into this row (foldWorkersUnderParents). */
  workers: number;
};

function searchCandidate(
  conv: Doc<"conversations">,
  ranked: Partial<Pick<RankedConversation<SearchPoolMessage>, "messages" | "scores" | "evidence">> & { coverage: number },
  terms: ParsedTerms,
): SearchCandidate {
  const evidence = evidenceWithFields({ evidence: ranked.evidence ?? emptyEvidence(terms) }, searchFieldsOf(conv), terms);
  return {
    conv,
    messages: ranked.messages ?? [],
    scores: ranked.scores ?? [],
    coverage: ranked.coverage,
    relevance: relevanceOf(evidence, terms),
    missing: missingWords(evidence, terms),
    workers: 0,
  };
}

// The matches a result row shows: the messages that hold the most of the
// query, the person's own first, each cut to the stretch that shows it.
function searchSnippets(c: Pick<SearchCandidate, "messages" | "scores">, terms: ParsedTerms, limit = 5) {
  return bestMessages(c, limit).map((m) => ({ message: m, content: snippetAround(stripWrapperTags(m.content || ""), terms, 300) }));
}

// Workers fold into the session that ran them. A worker's brief repeats its
// parent's words, so one piece of work otherwise fills a page of results with
// its own subagents (six "Workflow harness" rows for one landing page). The
// parent stands for the family, ranked by its best member, and says how many
// workers matched; a worker whose parent the viewer cannot see stays a row.
async function foldWorkersUnderParents(
  ctx: QueryCtx,
  candidates: SearchCandidate[],
  terms: ParsedTerms,
  isVisible: (conv: Doc<"conversations">) => boolean,
): Promise<SearchCandidate[]> {
  const byId = new Map(candidates.map((c) => [c.conv._id.toString(), c]));
  const loaded = new Map<string, Doc<"conversations"> | null>();
  const load = async (id: Id<"conversations">) => {
    const key = id.toString();
    if (!loaded.has(key)) loaded.set(key, byId.get(key)?.conv ?? (await ctx.db.get(id)));
    return loaded.get(key)!;
  };
  const parentOf = searchParentLookup(ctx);
  const folded = new Set<string>();
  const added: SearchCandidate[] = [];
  for (const c of candidates) {
    let root: Doc<"conversations"> | null = null;
    let at = c.conv;
    for (let hops = 0; hops < 4; hops++) {
      const parentId = await parentOf(at);
      const parent = parentId ? await load(parentId) : null;
      if (!parent || !isVisible(parent)) break;
      root = at = parent;
    }
    if (!root) continue;
    const rootKey = root._id.toString();
    let host = byId.get(rootKey);
    if (!host) {
      host = searchCandidate(root, { coverage: c.coverage }, terms);
      byId.set(rootKey, host);
      added.push(host);
    }
    host.relevance = Math.max(host.relevance, c.relevance);
    host.coverage = Math.max(host.coverage, c.coverage);
    // The family holds a word when any member does.
    host.missing = host.missing.filter((w) => c.missing.includes(w));
    host.workers++;
    folded.add(c.conv._id.toString());
  }
  return [...candidates, ...added].filter((c) => !folded.has(c.conv._id.toString()));
}

// Hard cap on per-field diff size stored on conversation rows. Daemon already
// truncates at 100KB before send, but the server defends against any future
// client that bypasses that. Oversized diffs blow the Convex isolate's 96 MiB
// memory limit when collateral queries (heartbeat, webListPaginated, webList)
// do `ctx.db.get(conversationId)` and pull the whole row.
const MAX_GIT_DIFF_SIZE = 100_000;
function truncateGitDiff(s: string | undefined): string | undefined {
  return s && s.length > MAX_GIT_DIFF_SIZE ? s.slice(0, MAX_GIT_DIFF_SIZE) : s;
}

// Upsert the git side row for a conversation. The diff blobs and the status
// text live off the conversations hot doc (see conversation_git_diffs in
// schema.ts): the inbox scan reads every candidate doc in full, so any bytes a
// list never renders are paid on every recompute. Only getConversationGitDiff
// reads them. Deletes the row when everything is empty.
export async function setConvGitDiff(
  ctx: MutationCtx,
  conversationId: Id<"conversations">,
  gitDiff: string | undefined,
  gitDiffStaged: string | undefined,
  gitStatus?: string,
) {
  const diff = truncateGitDiff(gitDiff);
  const staged = truncateGitDiff(gitDiffStaged);
  const status = truncateGitDiff(gitStatus);
  const existing = await ctx.db
    .query("conversation_git_diffs")
    .withIndex("by_conversation_id", (q) => q.eq("conversation_id", conversationId))
    .first();
  if (!diff && !staged && !status) {
    if (existing) await ctx.db.delete(existing._id);
    return;
  }
  if (existing) {
    await ctx.db.patch(existing._id, { git_diff: diff, git_diff_staged: staged, git_status: status, updated_at: Date.now() });
  } else {
    await ctx.db.insert("conversation_git_diffs", {
      conversation_id: conversationId,
      git_diff: diff,
      git_diff_staged: staged,
      git_status: status,
      updated_at: Date.now(),
    });
  }
}

// Upsert / read the stable-context side row (conversation_context). Same
// hot-doc rationale as the git side row; the sweep in debugTmp moves legacy
// on-doc values here.
export async function setConvStableContext(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  data: string,
) {
  const existing = await ctx.db
    .query("conversation_context")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversationId))
    .first();
  if (existing) {
    await ctx.db.patch(existing._id, { stable_context: data, updated_at: Date.now() });
  } else {
    await ctx.db.insert("conversation_context", {
      conversation_id: conversationId,
      stable_context: data,
      updated_at: Date.now(),
    });
  }
}

async function getConvStableContext(
  ctx: { db: any },
  conversationId: Id<"conversations">,
): Promise<string | null> {
  const row = await ctx.db
    .query("conversation_context")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversationId))
    .first();
  return row?.stable_context ?? null;
}

// Read the git side row (conversation_git_diffs). Blobs no longer live on the
// conversation doc.
async function getConvGitDiff(
  ctx: QueryCtx,
  conversationId: Id<"conversations">,
): Promise<{ git_diff: string | null; git_diff_staged: string | null; git_status: string | null }> {
  const row = await ctx.db
    .query("conversation_git_diffs")
    .withIndex("by_conversation_id", (q) => q.eq("conversation_id", conversationId))
    .first();
  return {
    git_diff: row?.git_diff ?? null,
    git_diff_staged: row?.git_diff_staged ?? null,
    git_status: row?.git_status ?? null,
  };
}

// Compress a raw message body into a short chip/snippet. Strips command/HTML
// wrappers (e.g. `<command-name>/commit</command-name>`) and collapses
// whitespace so a branch's divergent prompt reads cleanly in ~one line.
function previewText(content: string | null | undefined): string | undefined {
  if (!content) return undefined;
  const cleaned = content.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > 100 ? cleaned.slice(0, 100) + "…" : cleaned;
}

// The first *genuine* user prompt on a branch after `afterTs` — i.e. the message
// the human typed that sent this branch its own way. For a fork that's the
// prompt past the fork cutoff; for the origin line it's the next human turn
// after the fork point. This is what distinguishes otherwise-identical sibling
// branches.
//
// Routes rows through the same `filterUserMessages` gate the message browser /
// rewind navigator uses, so the chip label matches a prompt you could actually
// navigate to. That gate strips harness context blocks (`<task-notification>`,
// `<system-reminder>`, `<task-reminder>`) and drops noise (tool-result echoes,
// interrupt stubs, compact boundaries, import notices) — without it a
// background-task notification leaked through as a chip reading like its raw
// ids ("w68f2jcpo toolu_01…"). Read window is generous because an
// orchestration origin line can run many tool/notification rows between the
// fork point and its next human prompt.
async function firstDivergentPreview(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  afterTs: number,
): Promise<string | undefined> {
  const rows = await ctx.db
    .query("messages")
    .withIndex("by_conversation_role_timestamp", (q: any) =>
      q.eq("conversation_id", conversationId).eq("role", "user").gt("timestamp", afterTs)
    )
    .order("asc")
    .take(40);
  for (const m of filterUserMessages(rows)) {
    const p = previewText(m.content);
    if (p) return p;
  }
  return undefined;
}

// The origin line is just another sibling branch in the UI, so it needs the
// same "what prompt sent it this way" snippet the forks carry: its next user
// turn after the fork point. Which line is "the origin" depends on where each
// fork anchored — a child forked off THIS conversation (origin = this one),
// while a sibling forked off our parent (origin = forked_from). Fork-point
// timestamps come from a uuid lookup (it's shared history) so this needs no
// loaded message window — callable from the meta-only query.
async function computeOriginDivergentPreviews(
  ctx: { db: any },
  conversation: any,
  forkChildrenDetails: Array<{ parent_message_uuid?: string }>,
  forkSiblings: Array<{ parent_message_uuid?: string }>,
  viewerId: Id<"users"> | null,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const fill = async (
    forks: Array<{ parent_message_uuid?: string }>,
    originLineId: Id<"conversations"> | undefined,
  ) => {
    if (!originLineId) return;
    const seen = new Set<string>();
    for (const fork of forks) {
      const uuid = fork.parent_message_uuid;
      if (!uuid || seen.has(uuid) || out[uuid]) continue;
      seen.add(uuid);
      const fp = await ctx.db
        .query("messages")
        .withIndex("by_conversation_uuid", (q: any) =>
          q.eq("conversation_id", originLineId).eq("message_uuid", uuid)
        )
        .first();
      if (!fp) continue;
      const preview = await firstDivergentPreview(ctx, originLineId, fp.timestamp);
      if (preview) out[uuid] = preview;
    }
  };
  await fill(forkChildrenDetails, conversation._id);
  // The origin's words go only to someone who can open the origin.
  const origin = forkSiblings.length && conversation.forked_from ? await ctx.db.get(conversation.forked_from) : null;
  if (origin && (await checkConversationAccess(ctx, viewerId, origin)) !== "denied") await fill(forkSiblings, origin._id);
  return out;
}

// The handoff link's display payload (`cast handoff --to`, handoff.start):
// enough for a chip and a click-through. `getDoc` is the memo on the inbox
// paths; the conversation page passes one that returns only what its reader can open.
export type HandoffLinkDetails = {
  conversation_id: string;
  short_id: string;
  title: string | null;
  agent_type: string | null;
  model: string | null;
};

export async function handoffLinkDetails(
  getDoc: (id: any) => Promise<any>,
  id: Id<"conversations"> | string | null | undefined,
): Promise<HandoffLinkDetails | null> {
  if (!id) return null;
  const conv = await getDoc(id);
  if (!conv) return null;
  return {
    conversation_id: String(conv._id),
    short_id: conv.short_id ?? String(conv._id).slice(0, 7),
    title: conv.title ?? null,
    agent_type: conv.agent_type ?? null,
    model: conv.model ?? null,
  };
}

// The successor of a source row: the forward pointer, else the newest child
// that points back (an older row, or a patch that never landed).
export async function handedOffToId(
  ctx: { db: any },
  conv: { _id: Id<"conversations">; handed_off_to_conversation_id?: Id<"conversations"> | null },
): Promise<Id<"conversations"> | null> {
  if (conv.handed_off_to_conversation_id) return conv.handed_off_to_conversation_id;
  const child = await ctx.db
    .query("conversations")
    .withIndex("by_handed_off_from", (q: any) => q.eq("handed_off_from_conversation_id", conv._id))
    .order("desc")
    .first();
  return child?._id ?? null;
}

async function mapForkDetails(ctx: { db: any }, forks: any[], accessOf: Map<string, AccessLevel>, viewerId?: unknown) {
  const namer = personNamer(ctx, viewerId);
  return Promise.all(
    forks.map(async (fork: any) => {
      const forkUser = await ctx.db.get(fork.user_id);
      // The prompt that defines this branch: first user message past the fork
      // cutoff. Drives the chip label so siblings read distinctly instead of by
      // their convergent auto-titles.
      const first_divergent_preview = await firstDivergentPreview(
        ctx,
        fork._id,
        fork.fork_cutoff_timestamp ?? 0,
      );
      // A share-link viewer reads the branch's previews with today's names; its first prompt rides first_prompt.
      const shown = await publicPreviewFields(ctx, { ...fork, first_prompt: first_divergent_preview }, accessOf.get(String(fork._id)));
      return {
        _id: fork._id,
        user_id: fork.user_id,
        title: fork.title || "New Session",
        short_id: fork.short_id,
        started_at: fork.started_at,
        username: await personNameForAccess(forkUser, accessOf.get(String(fork._id)), namer),
        parent_message_uuid: fork.parent_message_uuid,
        agent_type: fork.agent_type,
        // A cloud agent's branch is named by it (another attempt of a Codex Cloud task).
        session_id: fork.session_id,
        message_count: fork.message_count,
        first_divergent_preview: shown.first_prompt ?? first_divergent_preview,
        // Free fields straight off the conversation row — no extra reads. The
        // client subtracts fork_copied (messages inherited from the parent up to
        // the fork point) from message_count to show this branch's *own* size,
        // and uses updated_at to derive an unread badge against its local
        // _seenMessageCount cursor. The rest enriches the hover.
        updated_at: fork.updated_at,
        last_message_preview: shown.last_message_preview ?? fork.last_message_preview,
        last_message_role: fork.last_message_role,
        last_user_message_at: fork.last_user_message_at,
        status: fork.status,
        git_branch: fork.git_branch,
        fork_copied: fork.fork_copied,
        // A copy still in flight reports a partial fork_copied; the client
        // treats such a row as unable to vouch for the inherited prefix.
        fork_status: fork.fork_status,
        // Triage/visibility state, free off the same row. The client preloads
        // every returned branch into its sessions cache (preloadForkSessions);
        // omitting these seeded a stashed/dismissed branch as an ACTIVE row,
        // which rendered as a needs-input card on every boot until the live
        // inbox payload delivered the real stamps (the "forks flash in the
        // inbox on reload" bug). A seeded row must never claim more liveness
        // than the server row it came from.
        forked_from: fork.forked_from,
        project_path: fork.project_path,
        git_root: fork.git_root,
        ...inboxVisibilityFields(fork),
      };
    })
  );
}

// Forks of `parentId` the viewer may actually open, shaped for the branch UI.
// Filtering by access is load-bearing, not cosmetic: the client preloads every
// returned branch into its local store for instant switching, so an unfiltered
// list would both leak teammates' private forks into the inbox AND surface chips
// that deny on click (the "branch spins forever" bug). Owner forks short-circuit
// the access check, so the common all-mine case stays cheap.
// The conversation that spawned this one, for the "Spawned from parent" link
// and the initial-prompt attribution. Stored on subagent rows; older subagents
// only know the spawning message's uuid, so it resolves through that. A FORK
// also carries parent_message_uuid (its fork point), but it was not spawned
// by anything — its origin is forked_from, surfaced through
// forked_from_details — so the uuid lookup must not run for it: resolving it
// dressed every fork as a subagent (a "Spawned from parent session" banner and,
// when the fork point was the first loaded message, the fork point itself
// rendered as a message FROM the parent, which hid the branch chips).
export async function resolveSpawnParentId(
  ctx: { db: { query: QueryCtx["db"]["query"] } },
  conversation: { parent_conversation_id?: Id<"conversations"> | null; parent_message_uuid?: string | null; forked_from?: Id<"conversations"> | null },
): Promise<string | null> {
  if (conversation.parent_conversation_id) return conversation.parent_conversation_id;
  if (conversation.forked_from || !conversation.parent_message_uuid) return null;
  const parentMsg = await ctx.db
    .query("messages")
    .withIndex("by_message_uuid", (q) => q.eq("message_uuid", conversation.parent_message_uuid!))
    .first();
  return parentMsg ? parentMsg.conversation_id : null;
}

async function getAccessibleForkChildren(
  ctx: QueryCtx,
  authUserId: Id<"users"> | null,
  parentId: Id<"conversations">,
) {
  const forks = await ctx.db
    .query("conversations")
    .withIndex("by_forked_from", (q) => q.eq("forked_from", parentId))
    .collect();
  const visible = [];
  const accessOf = new Map<string, AccessLevel>();
  for (const fork of forks) {
    const level = await checkConversationAccess(ctx, authUserId, fork);
    if (level !== "denied") {
      visible.push(fork);
      accessOf.set(String(fork._id), level);
    }
  }
  return mapForkDetails(ctx, visible, accessOf, authUserId);
}

async function getAuthenticatedUserId(
  ctx: { db: any },
  apiToken?: string
): Promise<Id<"users"> | null> {
  const sessionUserId = await getAuthUserId(ctx as any);
  if (sessionUserId) {
    return sessionUserId;
  }

  if (apiToken) {
    const result = await verifyApiToken(ctx, apiToken);
    if (result) {
      return result.userId;
    }
  }

  return null;
}

async function getAuthenticatedUserIdReadOnly(
  ctx: { db: any },
  apiToken?: string
): Promise<Id<"users"> | null> {
  const sessionUserId = await getAuthUserId(ctx as any);
  if (sessionUserId) {
    return sessionUserId;
  }

  if (apiToken) {
    const result = await verifyApiToken(ctx, apiToken, false);
    if (result) {
      return result.userId;
    }
  }

  return null;
}

function resolveUserSkills(userSkillsJson: string | undefined, projectPath: string | undefined | null): string | undefined {
  if (!userSkillsJson) return undefined;
  try {
    const parsed = JSON.parse(userSkillsJson);
    if (Array.isArray(parsed)) return userSkillsJson;
    const global: Array<{ name: string }> = parsed["global"] || [];
    const project: Array<{ name: string }> = projectPath ? (parsed[projectPath] || []) : [];
    const seen = new Set<string>();
    const merged = [];
    for (const s of [...global, ...project]) {
      if (!seen.has(s.name)) { seen.add(s.name); merged.push(s); }
    }
    return merged.length > 0 ? JSON.stringify(merged) : undefined;
  } catch { return userSkillsJson; }
}

/**
 * Stable context is a snapshot of the owner's recent solo/team feed, not part
 * of the shared conversation itself. It can contain unrelated session titles,
 * teammate names, full project paths, and private conversation ids. Preserve it
 * for authenticated owner/team views, but never let a share token turn that
 * feed snapshot into public data.
 */
/** Owner-only: the transfer row, and the provider profile, account and model pin named on the owner's machine (a profile is often named for the login's address).
 *  A start error that names the account reads as a fixed text; ownerPinOverlay gives it back to a reader who may read the account. */
function withoutOwnerSetup(conversation: Record<string, any>): Record<string, any> {
  const names = sessionAccountNames(conversation);
  const { peer_transfer: _transfer, claude_profile: _profile, claude_profile_model: _profileModel, codex_profile: _codexProfile, codex_profile_model: _codexProfileModel, opencode_profile: _opencodeProfile, opencode_profile_model: _opencodeProfileModel, cc_account: _ccAccount, codex_account: _codexAccount, cc_account_model_pin: _pin, ...rest } = conversation;
  // Rows written before the write boundary normalized remotes can still hold userinfo.
  return withNormalizedRemotes(rest.session_error === undefined ? rest : { ...rest, session_error: sessionErrorFor(rest.session_error, false, names) });
}

export function conversationForAccess<T extends Record<string, any>>(
  conversation: T,
  // "summary": a teammate the session is shared with as a summary. They get
  // the share-link shape minus every field that quotes the conversation.
  access: AccessLevel | "summary",
  // Who reads it. The owner level also covers a co-owner or an assigned owner, who runs on another person's machine
  // and account: the machine setup below goes to the person the session belongs to, nobody else.
  viewerId: unknown,
): T {
  // The pull request it shows has readers of its own: prStatusOverlay lays it on.
  const { pr_status: _pr, ...own } = conversation;
  if (access === "owner" && viewerId != null && String(viewerId) === String(conversation.user_id)) return own as unknown as T;
  if (access === "owner") return withoutOwnerSetup(own) as T;
  if (access === "summary") {
    const summary: Record<string, any> = conversationForAccess(conversation, "shared", null);
    for (const key of SUMMARY_HIDDEN_CONVERSATION_FIELDS) delete summary[key];
    return summary as T;
  }
  if (access === "team") return withoutOwnerSetup(own) as T;
  const publicConversation: Record<string, any> = {};
  for (const key of SHARE_LINK_CONVERSATION_FIELDS) if (key in conversation) publicConversation[key] = conversation[key];
  return withNormalizedRemotes(publicConversation) as T;
}

/**
 * A session its viewer's team sees as a summary: what it was about (title,
 * summary, status, owner), none of its content. Null when the viewer may not
 * see even that. `content_access: "summary"` tells the page to draw the
 * summary in place of a transcript.
 */
async function summaryOnlyConversation(ctx: QueryCtx, viewerId: Id<"users"> | null, conversation: Doc<"conversations">) {
  if (!viewerId || !(await canTeamMemberReadSummary(ctx, viewerId, conversation))) return null;
  const owner = await ctx.db.get(conversation.user_id);
  return sanitizeConvexObjectKeys({
    ...conversationForAccess(conversation, "summary", null),
    title: conversation.title || (conversation.slug ? formatSlugAsTitle(conversation.slug) : "New Session"),
    user: await conversationAuthorForAccess(owner, "shared", personNamer(ctx, null)),
    content_access: "summary" as const,
  });
}

/** Conversation fields that quote the conversation itself: a teammate who
 *  sees a session as a summary never gets them. */
const SUMMARY_HIDDEN_CONVERSATION_FIELDS = [
  "first_prompt",
  "last_message_preview",
  "image_preview_url",
  "settle_ask",
] as const;

function matchChildByPrompt(
  prompt: string,
  subagents: Array<{ _id: string; preview: string }>,
): string | undefined {
  if (!prompt || subagents.length === 0) return undefined;
  const promptStart = prompt.slice(0, 100).toLowerCase().trim();
  for (const child of subagents) {
    const preview = child.preview.slice(0, 100).toLowerCase().trim();
    if (promptStart === preview || promptStart.startsWith(preview) || preview.startsWith(promptStart)) {
      return child._id;
    }
  }
  return undefined;
}

async function findChildConversations(
  ctx: QueryCtx,
  viewerId: Id<"users"> | null,
  conversationId: Id<"conversations">,
  messages: Array<{ message_uuid?: string; tool_calls?: Array<{ name: string; input: string }> }>,
): Promise<{
  children: Array<{ _id: string; title: string; is_subagent?: boolean; first_message_preview?: string }>;
  map: Record<string, string>;
  agentNameEntries: Array<[string, string]>;
}> {
  const map: Record<string, string> = {};

  const CHILDREN_LIMIT = 2000;
  const allChildren = await childrenForReader(ctx, viewerId, await ctx.db
    .query("conversations")
    .withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", conversationId))
    .order("desc")
    .take(CHILDREN_LIMIT));

  const subagentChildren = allChildren.filter((c: any) => c.is_subagent || !c.parent_message_uuid);
  const PREVIEW_LIMIT = 24;
  const firstMessagePreviews = new Map<string, string>();
  const previewChildren = subagentChildren
    .filter((child: any) => !child.parent_message_uuid)
    .slice(0, PREVIEW_LIMIT);
  await Promise.all(previewChildren.map(async (child: any) => {
    const firstMsg = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", child._id))
      .first();
    if (firstMsg?.content) {
      const content = typeof firstMsg.content === "string" ? firstMsg.content : "";
      const cleaned = content.replace(/<[^>]+>/g, "").trim();
      firstMessagePreviews.set(child._id as string, cleaned.slice(0, 150));
    }
  }));

  const children = allChildren
    .filter((conv: any) => !isNoiseTitle(conv.title))
    .map((conv: any) => ({
      _id: conv._id,
      title: conv.title || "New Session",
      is_subagent: conv.is_subagent || !conv.parent_message_uuid,
      first_message_preview: firstMessagePreviews.get(conv._id as string),
    }));

  const childByParentUuid = new Map<string, string>(
    allChildren
      .filter((c: any) => c.parent_message_uuid)
      .map((c: any) => [c.parent_message_uuid as string, c._id as string])
  );
  for (const [uuid, childId] of childByParentUuid) {
    map[uuid] = childId;
  }

  // Build agent name -> child conversation ID map from stored subagent_description
  const agentNameMap: Record<string, string> = {};
  for (const child of subagentChildren) {
    if (child.subagent_description) {
      agentNameMap[child.subagent_description] = child._id as string;
    }
  }

  // Fallback: scan parent messages for Agent/Task tool calls to build UUID map and
  // fill agentNameMap for children without subagent_description (legacy data)
  const unmappedChildren = subagentChildren.filter(
    (c: any) => !c.subagent_description && firstMessagePreviews.has(c._id as string)
  );
  if (unmappedChildren.length > 0) {
    const subagentMatchData = unmappedChildren
      .map((c: any) => ({ _id: c._id as string, preview: firstMessagePreviews.get(c._id as string)! }));

    const matchToolCall = (msg: any, tc: any) => {
      try {
        const inp = JSON.parse(tc.input);
        if (!inp.prompt) return;
        const childId = matchChildByPrompt(inp.prompt, subagentMatchData);
        if (!childId) return;
        if (inp.name) agentNameMap[inp.name] = childId;
        if (inp.description) agentNameMap[inp.description] = childId;
        if (msg.message_uuid) map[msg.message_uuid] = childId;
      } catch {}
    };

    for (const msg of messages) {
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          if (tc.name === "Task" || tc.name === "Agent") matchToolCall(msg, tc);
        }
      }
    }

    const matchedChildIds = new Set([...Object.values(map), ...Object.values(agentNameMap)]);
    if (unmappedChildren.some((child: any) => !matchedChildIds.has(child._id))) {
      const allParentMessages = await ctx.db
        .query("messages")
        .withIndex("by_conversation_role_timestamp", (q: any) =>
          q.eq("conversation_id", conversationId).eq("role", "assistant")
        )
        .order("desc")
        .take(200);
      for (const msg of allParentMessages) {
        if (msg.tool_calls) {
          for (const tc of msg.tool_calls) {
            if (tc.name === "Task" || tc.name === "Agent") matchToolCall(msg, tc);
          }
        }
      }
    }
  }

  return { children, map, agentNameEntries: Object.entries(agentNameMap) };
}

export const resolveTeamFromDirectory = query({
  args: {
    api_token: v.string(),
    project_path: v.string(),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      return null;
    }

    const mappings = await ctx.db
      .query("directory_team_mappings")
      .withIndex("by_user_id", (q) => q.eq("user_id", authUserId))
      .collect();

    // The same rule creation uses: longest path rule wins, and a lock is a
    // rule with no team.
    return matchDirectoryMapping(mappings, args.project_path)?.team_id ?? null;
  },
});

/**
 * The fork fields of a conversation the daemon creates as a fork of another
 * whose shared history its own transcript carries (a cloud agent's branch).
 * A branch the person never opened is no card of its own: its origin's card
 * stands for the task and its fork chips lead to it. It files where its origin
 * is filed (a task already dismissed or snoozed does not come back), else it
 * is born stashed; a message sent to it brings it back like any stash.
 */
export function daemonForkFields(
  origin: Pick<Doc<"conversations">, "_id" | "inbox_dismissed_at" | "inbox_stashed_at" | "inbox_stash_hidden" | "inbox_snoozed_until">,
  fork: { at_uuid: string; copied: number; cutoff?: number },
  now: number,
) {
  const triage = (["inbox_dismissed_at", "inbox_stashed_at", "inbox_stash_hidden", "inbox_snoozed_until"] as const)
    .filter((k) => origin[k] !== undefined && origin[k] !== null);
  return {
    forked_from: origin._id,
    fork_copied: fork.copied,
    ...(fork.cutoff !== undefined ? { fork_cutoff_timestamp: fork.cutoff } : {}),
    ...(origin.inbox_stashed_at ? {} : { inbox_stashed_at: now }),
    ...Object.fromEntries(triage.map((k) => [k, origin[k]])),
  };
}

// The parent a caller may link a conversation under: one they own (runner,
// primary owner, or an assigned owner), else none. Takes the raw string a
// client sent; an id of another table or a malformed one resolves to none.
async function ownedParentConversationId(
  ctx: { db: any },
  userId: Id<"users">,
  parentRef: string | undefined,
): Promise<Id<"conversations"> | undefined> {
  if (!parentRef) return undefined;
  const parentId = ctx.db.normalizeId ? ctx.db.normalizeId("conversations", parentRef) : (parentRef as Id<"conversations">);
  if (!parentId) return undefined;
  let parent: any = null;
  try {
    parent = await ctx.db.get(parentId);
  } catch {
    return undefined;
  }
  if (!parent || !(await isConversationOwner(ctx, userId, parent))) return undefined;
  return parent._id;
}

/** A session title as stored: paste markers out, one line. Undefined when nothing is left. */
function storedTitle(title: string | undefined): string | undefined {
  return title === undefined ? undefined : titleLine(title) || undefined;
}

export const createConversation = mutation({
  args: {
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    agent_type: v.union(
      v.literal("claude_code"),
      v.literal("codex"),
      v.literal("cursor"),
      v.literal("gemini"),
      v.literal("opencode"),
      v.literal("pi"),
      v.literal("grok"),
      v.literal("muse"),
      v.literal("antigravity"),
    ),
    session_id: v.string(),
    project_hash: v.optional(v.string()),
    project_path: v.optional(v.string()),
    slug: v.optional(v.string()),
    title: v.optional(v.string()),
    // The title is the agent's own name for the session (a cloud agent's task
    // title), not a guess from its first message: the auto-titlers keep it.
    title_is_custom: v.optional(v.boolean()),
    started_at: v.optional(v.number()),
    parent_message_uuid: v.optional(v.string()),
    parent_conversation_id: v.optional(v.string()),
    git_commit_hash: v.optional(v.string()),
    git_branch: v.optional(v.string()),
    git_remote_url: v.optional(v.string()),
    git_status: v.optional(v.string()),
    git_diff: v.optional(v.string()),
    git_diff_staged: v.optional(v.string()),
    git_root: v.optional(v.string()),
    cli_flags: v.optional(v.string()),
    worktree_name: v.optional(v.string()),
    worktree_branch: v.optional(v.string()),
    worktree_path: v.optional(v.string()),
    worktree_status: v.optional(v.union(
      v.literal("active"),
      v.literal("merged"),
      v.literal("archived")
    )),
    subagent_description: v.optional(v.string()),
    // Daemon-asserted subagent flag (transcript lives under a subagents/ dir).
    // The parent LINK may resolve much later (parent not yet in the daemon's
    // cache), so without this the row is born looking like a normal session
    // and teammates get a "started coding" push for it.
    is_subagent: v.optional(v.boolean()),
    runs_in_parent: v.optional(v.boolean()), // the daemon's word (lib/runsInParentStamp)
    ...runBirthArgs,
    agent_team_name: v.optional(v.string()),
    agent_name: v.optional(v.string()),
    // Device id of the daemon syncing this transcript. The transcript (and any
    // tmux session) lives on that machine, so it is the only daemon that can
    // deliver messages here. Without this stamp, ownership was only set lazily
    // when a daemon claimed the conversation's FIRST pending message — a
    // broadcast race every one of the user's daemons entered, and a remote
    // daemon (no transcript, no pane) sometimes won, silently black-holing
    // delivery. Optional for older CLIs; claim-time stamping remains the
    // fallback for conversations created without it.
    owner_device_id: v.optional(v.string()),
    // A fork whose shared history the daemon syncs itself, from the
    // transcript it creates the row for (a cloud agent's branch: a Codex
    // Cloud task's other attempt). `from` is the conversation it forks,
    // `at_uuid` the message it forks at (the branch chips sit there),
    // `copied` how many of its messages are that shared history and `cutoff`
    // the fork point's time, so the chips count and label its own part.
    fork: v.optional(v.object({
      from: v.id("conversations"),
      at_uuid: v.string(),
      copied: v.number(),
      cutoff: v.optional(v.number()),
    })),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Stored as a person reads it: an older CLI titled a session from the raw
    // opening message, paste markers (`<pasted_content id=…>`) and all.
    const title = storedTitle(args.title);
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }
    if (authUserId.toString() !== args.user_id.toString()) {
      throw new Error("Unauthorized: can only create conversations for yourself");
    }

    await checkRateLimit(ctx, args.user_id, "createConversation");
    if (await isDeletedSession(ctx, args.user_id, args.session_id)) {
      throw new Error("Session deleted by its owner");
    }
    const forkOrigin = args.fork ? await ctx.db.get(args.fork.from) : null;
    if (args.fork && forkOrigin?.user_id !== args.user_id) {
      throw new Error("Unauthorized: can only fork your own conversations");
    }
    // A named parent is honoured only when the caller owns it. The id is a
    // caller-typed string: unchecked, it nested this row under anyone's
    // conversation, inherited that conversation's sharing, and (as a plan
    // handoff) dismissed and completed it. A parent that is not the caller's
    // is dropped and the transcript still syncs, unlinked.
    const explicitParentId = await ownedParentConversationId(ctx, args.user_id, args.parent_conversation_id);

    const existing = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q) => q.eq("session_id", args.session_id))
      .filter((q) => q.eq(q.field("user_id"), args.user_id))
      .first();

    if (!existing) {
      const movedTo = await conversationMovedAwayFrom(ctx, args.user_id.toString(), args.session_id,
        (c) => isSessionOwner(ctx, c._id, args.user_id));
      if (movedTo) {
        const shortId = movedTo.short_id ?? movedTo._id.toString().slice(0, 7);
        throw new Error(`Session moved to another account as ${shortId}; run \`cast pull ${shortId}\` to bring it back here`);
      }
    }

    if (existing) {
      const patch: Record<string, any> = {};
      // A session synced from inside itself (a flow it runs names its caller)
      // names its own row: a row parented to itself hides as a subagent of
      // nothing and wakes itself as its own worker at every turn end.
      if (explicitParentId && explicitParentId !== existing._id) {
        if (!existing.parent_conversation_id) {
          patch.parent_conversation_id = explicitParentId;
          // A parent learned only now still hands down its setting (lib/noMemory.ts).
          Object.assign(patch, await noMemoryFor(ctx, undefined, explicitParentId));
        }
        if (args.parent_message_uuid && !existing.parent_message_uuid) {
          patch.parent_message_uuid = args.parent_message_uuid;
          patch.is_subagent = undefined;
        } else if (!existing.parent_conversation_id && !args.parent_message_uuid) {
          patch.is_subagent = true;
        }
        if (args.subagent_description && !existing.subagent_description) {
          patch.subagent_description = args.subagent_description;
        }
      }
      // A fork point no stored message holds is not lineage: daemons before
      // ct-106659 read a SessionStart hook's attachment, written in the same
      // transcript before the prompt, as every fresh `claude -p` run's fork
      // point, and its card stayed in the inbox. A headless repair asking for
      // the subagent mark clears that pointer; a trigger run keeps its card.
      const deadForkPoint =
        args.is_subagent &&
        !args.parent_message_uuid &&
        !!existing.parent_message_uuid &&
        !existing.forked_from &&
        !existing.parent_conversation_id &&
        !existing.agent_task_id &&
        !(await ctx.db.query("messages").withIndex("by_message_uuid", (q) => q.eq("message_uuid", existing.parent_message_uuid!)).first());
      if (deadForkPoint) patch.parent_message_uuid = undefined;
      // A trigger run's placement is stampRunConversation's (a once run's
      // card is its deliverable), never a later subagent mark's.
      if (
        args.is_subagent &&
        !("is_subagent" in patch) &&
        !existing.is_subagent &&
        !existing.agent_task_id &&
        (!existing.parent_message_uuid || deadForkPoint) &&
        !args.parent_message_uuid
      ) {
        patch.is_subagent = true;
      }
      if (args.runs_in_parent !== undefined && existing.runs_in_parent === undefined) patch.runs_in_parent = args.runs_in_parent;
      if (args.agent_team_name && !existing.agent_team_name) {
        patch.agent_team_name = args.agent_team_name;
        if (args.agent_name && !existing.agent_name) patch.agent_name = args.agent_name;
      }
      // Adopt an unowned conversation; never steal one another device owns
      // (explicit ownership transfers go through sessionOwnership).
      if (args.owner_device_id && !existing.owner_device_id) {
        patch.owner_device_id = args.owner_device_id;
        // A folder link names its machine: a start the composer sent with no target learns which here, so it is placed here.
        if (String(existing.user_id) === String(args.user_id)) Object.assign(patch, await linkPlacement(ctx, args.user_id, existing, { git_remote_url: existing.git_remote_url, git_root: existing.git_root, project_path: existing.project_path, owner_device_id: args.owner_device_id }));
      }
      if (Object.keys(patch).length > 0) {
        await ctx.db.patch(existing._id, patch);
      }
      // A run whose row a hook registered before its transcript synced is
      // still a trigger run: stamp it so it nests like one born here.
      if (args.agent_task_id && !existing.agent_task_id) {
        const task = await ctx.db.get(args.agent_task_id);
        if (task && task.user_id === args.user_id) await stampRunConversation(ctx, args.user_id, task, args.session_id, { spawned: true });
      }
      return existing._id;
    }

    const now = Date.now();
    const startedAt = args.started_at ?? now;

    const conversationPath = args.git_root || args.project_path;
    // The daemon syncs old transcripts with their real start time: a session
    // that predates a repo's share start stays private (privacy.ts
    // mappingCoversStart), so a share made today never exposes yesterday.
    let parentConversationId: Id<"conversations"> | undefined;
    if (explicitParentId) {
      parentConversationId = explicitParentId;
    } else if (args.parent_message_uuid && !args.parent_conversation_id) {
      const parentMsg = await ctx.db
        .query("messages")
        .withIndex("by_message_uuid", (q) => q.eq("message_uuid", args.parent_message_uuid!))
        .first();
      // A message uuid is the caller's claim too: link only to a conversation
      // the caller can open.
      const uuidParent = parentMsg ? await ctx.db.get(parentMsg.conversation_id) : null;
      if (uuidParent && (await canAccessConversation(ctx, args.user_id, uuidParent))) {
        parentConversationId = uuidParent._id;
      }
    }

    // A subagent shares as its parent does; a fork (parent_message_uuid) and a top-level session resolve from their own path. args.team_id,
    // the caller's active team, fills in only for a person with no folder rules (fallbackTeamForNoRules), with or without a path yet.
    const subagentParent = parentConversationId && !args.parent_message_uuid ? await ctx.db.get(parentConversationId) : null;
    // A fork's transcript holds the original's messages, so the original caps the path's answer (copyPrivacy).
    const continued = forkOrigin ?? (parentConversationId && args.parent_message_uuid ? await ctx.db.get(parentConversationId) : null);
    const continuedPrivacy = async (byPath: Awaited<ReturnType<typeof resolveCreationPrivacy>>) => continued ? await copyPrivacy(ctx, continued, byPath) : byPath;
    const { team_id: resolvedTeamId, is_private: isPrivate, auto_shared: autoShared, team_visibility: inheritedTeamVisibility } =
      inheritedChildPrivacy(subagentParent, args.user_id) ??
      (await continuedPrivacy(await resolveCreationPrivacy(ctx, args.user_id, conversationPath, await fallbackTeamForNoRules(ctx, args.user_id, args.team_id as Id<"teams"> | undefined), startedAt, args.git_remote_url)));

    const conversationId = await ctx.db.insert("conversations", {
      user_id: args.user_id,
      ...(await noMemoryFor(ctx, undefined, parentConversationId, forkOrigin)),
      team_id: resolvedTeamId,
      agent_type: args.agent_type,
      session_id: args.session_id,
      slug: args.slug,
      title,
      ...(title && args.title_is_custom ? { title_is_custom: true } : {}),
      project_hash: args.project_hash,
      project_path: args.project_path,
      owner_device_id: args.owner_device_id,
      started_at: startedAt,
      updated_at: startedAt,
      ...(startedAt < now - HISTORY_IMPORT_INBOX_MS ? { history_import: true } : {}),
      message_count: 0,
      is_private: isPrivate,
      auto_shared: autoShared || undefined,
      ...(inheritedTeamVisibility ? { team_visibility: inheritedTeamVisibility } : {}),
      status: "active",
      parent_message_uuid: args.parent_message_uuid ?? args.fork?.at_uuid,
      parent_conversation_id: parentConversationId,
      ...(args.fork && forkOrigin ? daemonForkFields(forkOrigin, args.fork, now) : {}),
      is_subagent: (args.is_subagent === true && !args.parent_message_uuid) ||
        (!!parentConversationId && !args.parent_message_uuid) ||
        (args.agent_type === "claude_code" && !args.parent_message_uuid && isClaudeSubagentSessionId(args.session_id)) || undefined,
      runs_in_parent: runsInParentAtCreate(args, parentConversationId),
      agent_team_name: args.agent_team_name,
      agent_name: args.agent_name,
      git_commit_hash: args.git_commit_hash,
      git_branch: args.git_branch,
      git_remote_url: args.git_remote_url,
      git_root: args.git_root,
      // The owner's repo link places a top-level session nothing else places (session-projects.md SP7).
      ...(await linkPlacement(ctx, args.user_id, { started_at: startedAt, is_subagent: !!(parentConversationId || args.parent_message_uuid || args.is_subagent || args.agent_task_id || isClaudeSubagentSessionId(args.session_id)) }, { git_remote_url: args.git_remote_url, git_root: args.git_root, project_path: args.project_path, owner_device_id: args.owner_device_id })),
      cli_flags: args.cli_flags,
      worktree_name: args.worktree_name,
      worktree_branch: args.worktree_branch,
      worktree_path: args.worktree_path,
      worktree_status: args.worktree_status,
      subagent_description: args.subagent_description,
      ...bornRunProfile(args, !!args.agent_task_id && await runsCodexFor(ctx, args.user_id, args.agent_task_id)),
    });
    // Set short_id for O(1) lookup by truncated ID
    await ctx.db.patch(conversationId, {
      short_id: conversationId.toString().slice(0, 7),
    });
    if (forkOrigin) await recordFork(ctx, args.user_id, forkOrigin, conversationId);
    // A fork or plan handoff the daemon found by its parent message continues the parent's milestone
    // (lib/priorityLinks); a Task-tool subagent rolls up under its parent instead, and a fork from
    // `args.fork` inherits in recordFork.
    if (args.parent_message_uuid && !forkOrigin) await inheritLink(ctx, conversationId, parentConversationId, args.user_id);
    // Funnel: the user's first synced session ever. Stamped on the users doc so
    // this stays an O(1) check instead of a conversations scan per create.
    const creator = await ctx.db.get(args.user_id);
    if (creator && !(creator as any).first_session_synced_at) {
      await ctx.db.patch(args.user_id, { first_session_synced_at: now } as any);
      await ctx.scheduler.runAfter(0, internal.analytics.capture, {
        event: "first_session_synced",
        distinctId: args.user_id.toString(),
        properties: { agent_type: args.agent_type },
      });
    }
    // git_diff blobs and git_status live off the hot doc in conversation_git_diffs.
    await setConvGitDiff(ctx, conversationId, args.git_diff, args.git_diff_staged, args.git_status);
    // Terminal-started sessions: the SessionStart hook usually reports the
    // injected stable context before this registration — attach the parked record.
    await consumeStableContextSpool(ctx, args.user_id, args.session_id, conversationId);
    if (args.agent_task_id) {
      const task = await ctx.db.get(args.agent_task_id);
      if (task && task.user_id === args.user_id) await stampRunConversation(ctx, args.user_id, task, args.session_id, { spawned: true });
    }

    // Auto-dismiss parent only for plan handoffs (clear context -> implementation session)
    if (parentConversationId && args.parent_message_uuid === "plan-handoff") {
      const parent = await ctx.db.get(parentConversationId);
      // Only the caller's own session is dismissed by their handoff.
      if (parent && !parent.inbox_dismissed_at && (await isConversationOwner(ctx, args.user_id, parent))) {
        await ctx.db.patch(parentConversationId, {
          inbox_dismissed_at: Date.now(),
          status: "completed",
        });

        if (parent.team_id && await isConversationTeamVisible(ctx, parent)) {
          await ctx.scheduler.runAfter(0, internal.teamActivity.recordTeamActivity, {
            team_id: parent.team_id,
            actor_user_id: parent.user_id,
            event_type: "session_completed" as const,
            title: parent.title || (parent.slug ? formatSlugAsTitle(parent.slug) : "Session completed"),
            description: parent.project_path,
            related_conversation_id: parentConversationId,
            metadata: {
              duration_ms: parent.updated_at - parent.started_at,
              message_count: parent.message_count,
              git_branch: parent.git_branch,
            },
          });
        }

        if (!(await ctx.runQuery(internal.jobLag.optionalWorkSkipped, {}))) {
          await ctx.scheduler.runAfter(0, internal.sessionInsights.generateSessionInsight, {
            conversation_id: parentConversationId,
            reason: "periodic",
          });
        }
      }
    }

    if (args.api_token) await touchDaemonLastSeen(ctx, args.user_id, creator);

    if (resolvedTeamId && !existing) {
      const bornSubagent =
        args.is_subagent === true || (!!parentConversationId && !args.parent_message_uuid);
      // A fork is another line of a session already announced, never a new start.
      if (!bornSubagent && !args.fork) {
        // Grace delay: subagent/spawned-by links are often stamped seconds
        // after registration (linkSessions/linkSpawnedBy). notifyTeamSessionStart
        // re-reads the conversation at fire time, so the delay lets a late
        // link suppress the push instead of racing it.
        const NOTIFY_GRACE_MS = 60 * 1000;
        await ctx.scheduler.runAfter(NOTIFY_GRACE_MS, internal.notifications.notifyTeamSessionStart, {
          conversation_id: conversationId,
          user_id: args.user_id,
        });
      }

      await ctx.scheduler.runAfter(0, internal.teamActivity.recordTeamActivity, {
        team_id: resolvedTeamId,
        actor_user_id: args.user_id,
        event_type: "session_started" as const,
        title: title || (args.slug ? formatSlugAsTitle(args.slug) : "New session"),
        description: args.project_path,
        related_conversation_id: conversationId,
        metadata: {
          git_branch: args.git_branch,
        },
      });
    }

    return conversationId;
  },
});

/** The row a person's new conversation starts as: the owner's team and
 *  privacy for its path (resolveCreationPrivacy), active, empty, with its
 *  short id. createQuickSession hands the row to a daemon; the hosted
 *  assistant (assistant/entry.ts) runs it in this backend. `extra` carries
 *  what only one caller sets (a cloud parking, a title). */
export async function insertStartedConversation(
  ctx: MutationCtx,
  userId: Id<"users">,
  fields: {
    agent_type: Doc<"conversations">["agent_type"];
    session_id: string;
    started_at: number;
    project_path?: string;
    git_root?: string;
    extra?: Partial<Omit<Doc<"conversations">, "_id" | "_creationTime">>;
    /** Started without memory (lib/noMemory.ts). */
    no_memory?: boolean;
  },
): Promise<Id<"conversations">> {
  const privacy = await resolveCreationPrivacy(ctx, userId, fields.git_root || fields.project_path);
  const conversationId = await ctx.db.insert("conversations", {
    user_id: userId,
    ...(await noMemoryFor(ctx, fields.no_memory)),
    agent_type: fields.agent_type,
    session_id: fields.session_id,
    project_path: fields.project_path,
    git_root: fields.git_root,
    started_at: fields.started_at,
    updated_at: fields.started_at,
    message_count: 0,
    ...privacy,
    status: "active", runs_in_parent: false,
    ...fields.extra,
  });
  await ctx.db.patch(conversationId, {
    short_id: conversationId.toString().slice(0, 7),
  });
  return conversationId;
}

export const createQuickSession = mutation({
  args: {
    agent_type: v.optional(v.union(
      v.literal("claude_code"),
      v.literal("codex"),
      v.literal("cursor"),
      v.literal("gemini"),
      v.literal("opencode"),
      v.literal("pi"),
      v.literal("grok"),
      v.literal("muse"),
      v.literal("antigravity"),
    )),
    project_path: v.optional(v.string()),
    git_root: v.optional(v.string()),
    session_id: v.optional(v.string()),
    isolated: v.optional(v.boolean()),
    worktree_name: v.optional(v.string()),
    // "Run in the cloud": the row is parked on this remote device until a local
    // daemon prepares the host and places it (cloud_spawn → cast cloud start).
    cloud_device_id: v.optional(v.string()),
    // With cloud_device_id: its own worktree on the host (absent = isolated)
    // or the host's main checkout (shared; refused up front when another
    // alive session holds that repo's checkout there).
    cloud_workspace: v.optional(cloudWorkspaceValidator),
    // With cloud_device_id: what the worktree starts from — the preparing
    // laptop's checkout (absent) or origin/main. Shared forces origin_main.
    cloud_start_from: v.optional(cloudStartFromArg),
    // Started without memory (lib/noMemory.ts). No control sets it yet.
    no_memory: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    await checkRateLimit(ctx, userId, "createConversation");

    const now = Date.now();
    const sessionId = args.session_id || crypto.randomUUID();
    const agentType = args.agent_type || "claude_code";

    // Also refuses a host reserved for its records: the row is born owned there, which the start would read as a restart.
    if (args.cloud_device_id) await resolveCloudDevice(ctx, userId, args.cloud_device_id);
    const cloudWorkspace = args.cloud_device_id ? (args.cloud_workspace ?? "isolated") : undefined;
    const cloudStartFrom = args.cloud_device_id ? effectiveStartFrom(cloudWorkspace, args.cloud_start_from, undefined) : undefined;
    if (args.cloud_device_id && cloudWorkspace === "shared") {
      // A direct mutation: the caller sees the refusal, so throw before any row exists.
      const repo = args.git_root || args.project_path;
      const occupant = repo ? await findSharedCheckoutOccupant(ctx, userId, args.cloud_device_id, { repoBasename: posixRepoBasename(repo) }) : null;
      if (occupant) throw new Error(checkoutInUseMessage(occupant.cloud_checkout_path ?? occupant.project_path ?? repo!, occupant));
    }

    const conversationId = await insertStartedConversation(ctx, userId, {
      agent_type: agentType,
      session_id: sessionId,
      started_at: now,
      project_path: args.project_path,
      git_root: args.git_root,
      no_memory: args.no_memory,
      extra: args.cloud_device_id
        ? { owner_device_id: args.cloud_device_id, cloud_placement: "pending" as const, cloud_workspace: cloudWorkspace, cloud_start_from: cloudStartFrom }
        : undefined,
    });

    if (args.cloud_device_id) {
      const inserted = await ctx.db.get(conversationId);
      await parkOnCloudHost(ctx, userId, inserted, args.cloud_device_id, {
        projectPath: args.project_path,
        gitRoot: args.git_root,
        workspace: cloudWorkspace,
        startFrom: cloudStartFrom,
      });
      return conversationId;
    }

    const daemonAgentType = fromConvexAgentType(agentType);
    await enqueueStartSession(ctx, userId, {
      conversationId,
      agentType: daemonAgentType,
      projectPath: args.project_path || args.git_root,
      sessionId,
      isolated: args.isolated,
      worktreeName: args.worktree_name,
      createdAt: now,
      callerUserId: userId,
    });

    return conversationId;
  },
});

// An anchor's session renders under its bot identity (acting_user_id), not the
// human host that runs and bills it. Resolve that identity for the author chip;
// returns null for ordinary sessions so callers fall back to the owner. Cheap:
// only anchors set acting_user_id, so the extra read is sparse.
async function resolveActingAuthor(
  ctx: any,
  conv: { acting_user_id?: Id<"users"> | null },
  getDoc: (id: any) => Promise<any> = (id) => ctx.db.get(id),
): Promise<{ name: string; avatar: string | null } | null> {
  if (!conv.acting_user_id) return null;
  const bot = await getDoc(conv.acting_user_id);
  if (!bot) return null;
  return {
    name: (bot as any).name || "Workspace agent",
    avatar: (bot as any).image || (bot as any).github_avatar_url || null,
  };
}

// Resolve a conversation reference (full id or 7-char short id) for a signed-in
// caller. Short ids collide across users (they're just the id's first 7 chars),
// so this ranks candidates own > team-accessible > newest via the shared
// resolver, keeping "found but not accessible" distinguishable from "not
// found" — callers still run their usual access check on the result.
export async function resolveConversationRef(
  ctx: any,
  ref: string,
  userId: Id<"users">,
): Promise<Doc<"conversations"> | null> {
  return resolveConversationRefRanked(ctx, ref, userId, (conversation) =>
    canTeamMemberAccess(ctx, userId, conversation)
  );
}

/**
 * A session spawned by `scopeId` that its owner link-shared, read by a viewer
 * who can open `scopeId` (with `scopeToken` presented, or a redemption). This
 * is how a shared parent's page names and opens its shared workers: the
 * child's own link is the grant, and the viewer receives it only from inside
 * the parent, so an unshared child stays private and rotating the child's
 * link revokes it here too.
 */
async function isSharedChildOf(
  ctx: QueryCtx,
  viewerId: Id<"users"> | null,
  conv: Doc<"conversations">,
  scopeId: string | undefined,
  scopeToken: string | undefined,
): Promise<boolean> {
  if (!scopeId || !conv.share_token) return false;
  const parentId = conv.parent_conversation_id ?? conv.spawned_by_conversation_id;
  if (!parentId || parentId.toString() !== scopeId) return false;
  const parent = await ctx.db.get(parentId);
  return !!parent && (await checkConversationAccess(ctx, viewerId, parent, scopeToken)) !== "denied";
}

export const webGet = query({
  args: {
    short_id: v.optional(v.string()),
    id: v.optional(v.string()),
    // The conversation the reference is drawn in, and the share token its
    // viewer presented: lets a share-link viewer resolve that conversation's
    // shared workers (isSharedChildOf).
    in_conversation: v.optional(v.string()),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId && !args.in_conversation) return null;
    const sharedChild = (c: Doc<"conversations">) => isSharedChildOf(ctx, userId, c, args.in_conversation, args.share_token);

    let conv: Doc<"conversations"> | null = null;
    if (args.short_id) {
      conv = (await resolveConversationRefRanked(ctx, args.short_id, userId ?? "", async (c) =>
        (userId ? await canTeamMemberAccess(ctx, userId, c as Doc<"conversations">) : false) || (await sharedChild(c as Doc<"conversations">)),
      )) as Doc<"conversations"> | null;
    } else if (args.id) {
      const id = ctx.db.normalizeId("conversations", args.id);
      conv = id ? await ctx.db.get(id) : null;
    }

    if (!conv) return null;
    const isOwner = !!userId && conv.user_id.toString() === userId.toString();
    const access: AccessLevel = userId && (await canOwnerOrTeamAccess(ctx, userId, conv))
      ? (isOwner ? "owner" : "team")
      : (await sharedChild(conv)) ? "shared" : "denied";
    if (access === "denied") return null;

    // Author identity, only for teammates' sessions (own sessions skip the read).
    // The reference pill/hover use this to show the author's avatar when the
    // session isn't yours — same name/avatar convention as the inbox feed rows.
    // An anchor always shows its bot identity, even on the host's own session.
    const owner = isOwner ? null : await conversationAuthorForAccess(await ctx.db.get(conv.user_id), access, personNamer(ctx, userId));
    const acting = await resolveActingAuthor(ctx, conv);

    return {
      // A share-link viewer opens the worker through its own link.
      ...(access === "shared" ? { share_token: conv.share_token } : {}),
      _id: conv._id,
      short_id: conv.short_id,
      title: conv.title,
      short_title: conv.short_title,
      status: conv.status,
      message_count: conv.message_count,
      project_path: conv.project_path,
      model: conv.model,
      agent_type: conv.agent_type,
      updated_at: conv.updated_at,
      // Session-open contract (useOpenLinkedSession seeds this snapshot into the
      // client's sessions cache): the real session_id — never fabricated from the
      // document id — a liveness verdict matching taskMining's, and the triage
      // stamps so a stashed/dismissed session must not seed as an active row
      // (ct-42666).
      session_id: conv.session_id,
      is_active: conv.status === "active" && conv.updated_at > Date.now() - 5 * 60 * 1000,
      started_at: (conv as any).started_at || conv._creationTime,
      ...inboxVisibilityFields(conv),
      is_own: isOwner,
      acting_user_id: conv.acting_user_id ?? null,
      is_anchor: !!conv.anchor_id,
      anchor_id: conv.anchor_id ?? null,
      author_name: acting ? acting.name : owner ? (owner.name || "Unknown") : null,
      author_avatar: acting ? acting.avatar : owner ? owner.avatar_url : null,
      // Summary/context fields (already on the doc — no extra reads). The pill
      // card coalesces these into a one-line summary + last-message preview so
      // an expanded session reference shows what it's about, not just metadata.
      idle_summary: conv.idle_summary,
      subtitle: conv.subtitle,
      last_message_preview: (await publicPreviewFields(ctx, conv, access)).last_message_preview ?? conv.last_message_preview,
      last_message_role: conv.last_message_role,
      // Inbox-card parity for the chat object card: the row thumbnail and the
      // branch line come straight off the doc, no extra reads.
      image_preview_url: conv.image_preview_url ?? null,
      git_branch: conv.git_branch ?? null,
      git_commit_hash: conv.git_commit_hash ?? null,
      git_ahead: conv.git_ahead ?? null,
      git_behind: conv.git_behind ?? null,
      git_dirty: conv.git_dirty ?? null,
      // Who the session IS (session-characters.md S1): the same identity the
      // inbox card wears, so a reference pill in prose draws the character's
      // face and name instead of a generic session glyph.
      ...(await identityFieldsOf(conv, (id: any) => ctx.db.get(id))),
    };
  },
});

// The conversation reads a transcript view subscribes to take their id as
// v.string, not v.id: it arrives raw from a URL (the inbox `?s=` deep link, a
// pane path) and the client's isConvexId guard is format-only. A 32-char id
// from another table (a message id, seen in prod) must read as not found
// instead of an ArgumentValidationError thrown into the subscriber's render.
async function getConversationByRawId(ctx: QueryCtx, raw: string) {
  const id = ctx.db.normalizeId("conversations", raw);
  return id ? await ctx.db.get(id) : null;
}

export const getConversation = query({
  args: {
    conversation_id: v.string(),
    limit: v.optional(v.number()),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await getConversationByRawId(ctx, args.conversation_id);
    if (!conversation) {
      return null;
    }
    const conversationId = conversation._id;
    const accessLevel = await checkConversationAccess(ctx, authUserId, conversation, args.share_token);
    if (accessLevel === "denied") {
      const summary = await summaryOnlyConversation(ctx, authUserId, conversation);
      return summary && { ...summary, messages: [], has_more_above: false, oldest_timestamp: null, active_plan: null, active_task: null };
    }

    const limit = args.limit ?? 100;
    // Fetch most recent messages (descending), then reverse for display
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", conversationId)
      )
      .order("desc")
      .take(limit + 1);

    const hasMore = messages.length > limit;
    const resultMessages = hasMore ? messages.slice(0, limit) : messages;
    // Rewrite before the title preview below is clipped from the text.
    const sortedMessages = await publicTranscriptMessages(ctx, conversation, accessLevel, resultMessages.sort((a, b) => a.timestamp - b.timestamp));
    const oldestTimestamp = sortedMessages.length > 0 ? sortedMessages[0].timestamp : null;

    const user = await ctx.db.get(conversation.user_id);

    let firstUserMessage = "";
    for (const msg of sortedMessages) {
      const hasToolResults = msg.tool_results && msg.tool_results.length > 0;
      if (msg.role === "user" && !hasToolResults) {
        const text = msg.content?.trim();
        if (text) {
          firstUserMessage = clipText(text, 120);
          if (text.length > 120) firstUserMessage += "...";
          break;
        }
      }
    }

    const title = conversation.title
      || firstUserMessage
      || (conversation.slug ? formatSlugAsTitle(conversation.slug) : null)
      || "New Session";

    return sanitizeConvexObjectKeys({
      ...conversationForAccess(conversation, accessLevel, authUserId),
      ...(await ownerPinOverlay(ctx, conversation, authUserId, accessLevel, user)),
      ...(await prStatusOverlay(ctx, authUserId, accessLevel, conversation)),
      ...(await publicPreviewFields(ctx, conversation, accessLevel)),
      title,
      messages: sortedMessages,
      user: await conversationAuthorForAccess(user, accessLevel, personNamer(ctx, authUserId)),
      has_more_above: hasMore,
      oldest_timestamp: oldestTimestamp,
      ...(await workItemsOverlay(ctx, authUserId, accessLevel, conversation)),
    });
  },
});

// One page of a conversation's messages, bounded on the timestamp index.
// Callers that post-filter `.lt(timestamp)` after `eq(conversation_id)` scan
// every newer row on a long session — the up-arrow / load-older path on a
// 5000-message thread. The index is (conversation_id, timestamp), so the
// bound belongs in withIndex. Same shape as getNewMessages / listMessagesTail.
export const MESSAGE_PAGE_MAX = 200;

export async function pageConversationMessages(
  db: { query: (table: "messages") => any },
  conversationId: Id<"conversations">,
  opts: {
    before?: number;
    after?: number;
    from?: number;
    order: "asc" | "desc";
    limit: number;
  },
): Promise<{ messages: any[]; hasMore: boolean }> {
  const limit = Math.min(Math.max(opts.limit, 0), MESSAGE_PAGE_MAX);
  const walk = db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q: any) => {
      let b = q.eq("conversation_id", conversationId);
      if (opts.before !== undefined) b = b.lt("timestamp", opts.before);
      if (opts.after !== undefined) b = b.gt("timestamp", opts.after);
      if (opts.from !== undefined) b = b.gte("timestamp", opts.from);
      return b;
    })
    .order(opts.order);
  // The next page starts strictly past this one's last timestamp, so the rows
  // that share it come along, over the limit if need be.
  const rows: any[] = [];
  for await (const m of walk) {
    if (rows.length >= limit && m.timestamp !== rows[rows.length - 1]?.timestamp) return { messages: rows, hasMore: true };
    rows.push(m);
  }
  return { messages: rows, hasMore: false };
}

export const getAllMessages = query({
  args: {
    conversation_id: v.id("conversations"),
    limit: v.optional(v.number()),
    before_timestamp: v.optional(v.number()),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      return null;
    }

    const accessLevel = await checkConversationAccess(ctx, authUserId, conversation, args.share_token);
    if (accessLevel === "denied") {
      return null;
    }

    // Pagination-only payload. fetchOlderPage / target-mode loadOlder read
    // messages + has_more_above. Child/fork graphs belong on
    // getConversationWithMeta — recomputing them here on every older page is
    // what made up-arrow crawls on long sessions.
    const { messages: newestFirst, hasMore } = await pageConversationMessages(
      ctx.db,
      args.conversation_id,
      { before: args.before_timestamp, order: "desc", limit: args.limit ?? 50 },
    );
    newestFirst.reverse();
    const messages = await attachSenderIdentities(ctx, conversation, newestFirst, accessLevel, authUserId);

    // No conversation row in the result: the client already has meta from
    // getConversationWithMeta, and a live subscription (target-mode loadOlder)
    // would re-push the whole page on every heartbeat if updated_at rode along.
    return sanitizeConvexObjectKeys({
      messages,
      last_timestamp: messages.length > 0 ? messages[messages.length - 1].timestamp : null,
      has_more_above: hasMore,
      oldest_timestamp: messages.length > 0 ? messages[0].timestamp : null,
    });
  },
});

export const listCleanMessages = query({
  args: {
    conversation_id: v.string(),
    before: v.optional(v.number()),
    drawable: v.optional(v.number()),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await getConversationByRawId(ctx, args.conversation_id);
    if (!conversation) return null;
    const accessLevel = await checkConversationAccess(ctx, authUserId, conversation, args.share_token);
    if (accessLevel === "denied") return null;
    const page = await pageCleanRows(ctx.db, conversation._id, {
      before: args.before,
      drawable: Math.min(Math.max(args.drawable ?? 20, 1), CLEAN_PAGE_MAX_DRAWABLE),
    });
    return sanitizeConvexObjectKeys({
      ...page,
      revision: conversation.transcript_revision ?? 0,
      rows: await attachSenderIdentities(ctx, conversation, page.rows, accessLevel, authUserId),
    });
  },
});

// Returns this user's distinct git_root values for the given remote URL,
// most-recently-updated first. The CLI/daemon uses this to remap a foreign
// project_path (created on another machine, or forked from another user) to
// a local checkout of the same repo. Pure metadata — no message bodies.
const LOCAL_CHECKOUT_SCAN_LIMIT = 2000;

export const findUserLocalCheckouts = query({
  args: {
    git_remote_url: v.string(),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    args = withNormalizedRemotes(args);
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return [];
    if (!args.git_remote_url) return [];
    // Stream the newest sessions and keep one entry per root. Collecting every
    // session on a busy remote held thousands of full rows and ran the isolate
    // out of memory (47 failures in 3h, 2026-11-25); a checkout no recent
    // session used is not worth remapping to.
    const byRoot = new Map<string, { git_root: string; project_path: string | null; updated_at: number }>();
    let scanned = 0;
    const newest = ctx.db
      .query("conversations")
      .withIndex("by_user_git_remote_url", (q) =>
        q.eq("user_id", userId).eq("git_remote_url", args.git_remote_url)
      )
      .order("desc");
    for await (const c of newest) {
      const root = c.git_root;
      const seen = root ? byRoot.get(root) : undefined;
      if (root && (!seen || c.updated_at > seen.updated_at)) {
        byRoot.set(root, { git_root: root, project_path: c.project_path ?? null, updated_at: c.updated_at });
      }
      if (++scanned >= LOCAL_CHECKOUT_SCAN_LIMIT) break;
    }
    return [...byRoot.values()].sort((a, b) => b.updated_at - a.updated_at);
  },
});

// Lightweight metadata fetch used by the daemon to resolve project paths
// without pulling the full conversation + messages. Auth-checked.
export const getProjectInfo = query({
  args: {
    conversation_id: v.id("conversations"),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv) return null;
    if (!(await canOwnerOrTeamAccess(ctx, userId, conv))) return null;
    // A session started from codecast has no repo recorded until its agent
    // reports one, but the machine starting it needs the repo to find or clone
    // its checkout. The owner's earlier sessions in the same folder name it.
    const repo = conv.git_remote_url
      ? null
      : await recordedRepoForFolder(ctx, conv.user_id, conv.git_root ?? conv.project_path ?? null);
    // Its person reads the account as the machine stores it (a resume re-sources the token from it), anyone else who may read the session only the label they may read.
    const ccAccountForReader = conv.user_id === userId ? conv.cc_account ?? null
      : readsSessionAccount(userId, conv.user_id, await ctx.db.get(conv.user_id)) ? (conv.cc_account ? await liveAccountLabel(makeMemoGet(ctx), userId, conv) : null) : undefined;
    return {
      project_path: conv.project_path ?? null,
      git_root: conv.git_root ?? repo?.git_root ?? null,
      git_remote_url: normalizeRemoteAddress(conv.git_remote_url ?? repo?.git_remote_url ?? null),
      // Whether a machine of theirs may clone it unasked (lib/ownRemote.ts).
      git_remote_own: await isOwnRemote(ctx, await peopleOf(ctx, userId, conv), conv, conv.git_remote_url ?? repo?.git_remote_url),
      // Resume effort fallback: a session launched with --effort but never
      // switched in-session has no transcript echo to re-pin from; the
      // conversation row is the only durable record.
      effort: conv.effort ?? null,
      // Same for the Claude account: a resume re-sources its token file, else it hops to the keychain.
      // A trigger's pin names its owner's account, so another reader gets none of it.
      // The profile is often named for the login's address: the session's own person gets it, and anyone else while that person hides nothing.
      ...(pinKeptFrom(conv, userId) ? { cc_account: null } : ccAccountForReader !== undefined ? { cc_account: ccAccountForReader } : {}),
      // The owner's machine-local profile: a teammate who can read the session never gets it.
      ...(conv.user_id === userId ? { claude_profile: conv.claude_profile, claude_profile_model: conv.claude_profile_model, codex_profile: conv.codex_profile, codex_profile_model: conv.codex_profile_model, opencode_profile: conv.opencode_profile, opencode_profile_model: conv.opencode_profile_model } : {}),
      cc_account_auto: conv.cc_account_auto === true, // the machine's pin, not a person's: yields when spent (chooseLaunchAccount)
      cc_pin_fixed: conv.cc_pin_fixed === true, // a trigger's pin: never moved, never replaced by another account
      // Lets the daemon refuse a legacy start_session that was enqueued before
      // this conversation crossed onto the fenced execution rail.
      execution_protocol_state: conv.execution_protocol_state ?? null,
      // Set at birth, and it only ever turns on (a row learns its parent within its first sync, lib/noMemory.ts). Every launch of the session asks again, so a resume, a revive and a fork keep it.
      no_memory: conv.no_memory === true,
    };
  },
});

export const getMessagesAroundTimestamp = query({
  args: {
    conversation_id: v.string(),
    center_timestamp: v.number(),
    limit_before: v.optional(v.number()),
    limit_after: v.optional(v.number()),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await getConversationByRawId(ctx, args.conversation_id);
    if (!conversation) {
      return null;
    }

    const accessLevel = await checkConversationAccess(ctx, authUserId, conversation, args.share_token);
    if (accessLevel === "denied") {
      return null;
    }

    const before = await pageConversationMessages(ctx.db, conversation._id, {
      before: args.center_timestamp,
      order: "desc",
      limit: args.limit_before ?? 50,
    });
    before.messages.reverse();

    const after = await pageConversationMessages(ctx.db, conversation._id, {
      from: args.center_timestamp,
      order: "asc",
      limit: args.limit_after ?? 50,
    });

    const messages = await attachSenderIdentities(
      ctx, conversation, [...before.messages, ...after.messages], accessLevel, authUserId,
    );

    // Messages + cursors only. Spreading the conversation row made this live
    // jump query re-ship the window on every heartbeat (listMessagesTail
    // already keeps volatile fields out for the same reason).
    return sanitizeConvexObjectKeys({
      messages,
      last_timestamp: messages.length > 0 ? messages[messages.length - 1].timestamp : null,
      oldest_timestamp: messages.length > 0 ? messages[0].timestamp : null,
      has_more_above: before.hasMore,
      has_more_below: after.hasMore,
    });
  },
});

export const getNewMessages = query({
  args: {
    conversation_id: v.string(),
    after_timestamp: v.number(),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      return null;
    }
    const conversation = await getConversationByRawId(ctx, args.conversation_id);
    if (!conversation) {
      return null;
    }
    if (!(await canOwnerOrTeamAccess(ctx, authUserId, conversation))) {
      return null;
    }

    const PAGE_LIMIT = 2000;
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", conversation._id).gt("timestamp", args.after_timestamp)
      )
      .order("asc")
      .take(PAGE_LIMIT + 1);
    const hasMore = messages.length > PAGE_LIMIT;
    if (hasMore) messages.length = PAGE_LIMIT;

    // Deliberately NO findChildConversations here: this is the 1s recovery-poll /
    // background delta-sync query, and its consumers read only messages +
    // has_more + last_timestamp. Child data comes from the full-load queries;
    // computing it here cost O(children) queries per poll and timed out on
    // sessions with many subagent children.
    return sanitizeConvexObjectKeys({
      messages: await attachSenderIdentities(ctx, conversation, messages, "team", authUserId),
      last_timestamp: messages.length > 0 ? messages[messages.length - 1].timestamp : null,
      has_more: hasMore,
      updated_at: conversation.updated_at,
      title: conversation.title,
    });
  },
});

// The live transcript subscription. The paginated listMessages page is anchored
// at the NEWEST end of the index, so subscribing to it re-ships the whole grown
// first page (200+ full bodies) on every streaming patch. This query covers only
// the range that actually changes — rows strictly after a fixed anchor — so a
// streaming tick re-ships the tail (typically 1-30 rows), not the page. The
// client one-shots listMessages for history and subscribes to this for updates.
//
// Two deliberate choices:
// - Access goes through checkConversationAccess WITH share_token (unlike
//   getNewMessages), so share-link viewers keep live updates.
// - The result carries NO volatile conversation fields (no updated_at/title).
//   The conversation row is unavoidably in the read set (access check), so the
//   query re-RUNS on churny conversation patches — a cheap bounded index walk —
//   but the result stays byte-identical and Convex skips the push.
export const listMessagesTail = query({
  args: {
    conversation_id: v.string(),
    after_timestamp: v.number(),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await getConversationByRawId(ctx, args.conversation_id);
    if (!conversation) return null;
    const accessLevel = await checkConversationAccess(ctx, authUserId, conversation, args.share_token);
    if (accessLevel === "denied") {
      return null;
    }

    const TAIL_LIMIT = 500;
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", conversation._id).gt("timestamp", args.after_timestamp)
      )
      .order("asc")
      .take(TAIL_LIMIT + 1);
    const hasMore = messages.length > TAIL_LIMIT;
    if (hasMore) messages.length = TAIL_LIMIT;

    return sanitizeConvexObjectKeys({
      messages: await attachSenderIdentities(ctx, conversation, messages, accessLevel, authUserId),
      last_timestamp: messages.length > 0 ? messages[messages.length - 1].timestamp : null,
      has_more: hasMore,
    });
  },
});

// The transcript's tiny change watermark. The client pairs this with
// listMessagesTail: message_count moves on insert/delete (the recovery poll
// compares it against local length), transcript_revision moves when a row
// OUTSIDE the live tail is edited (resync backfill after resume/fork) — the
// client answers a jump with a snapshot refetch. Result is a few integers, so
// churny conversation patches re-run it cheaply and re-push only when one of
// these actually moves.
export const getTranscriptWatermark = query({
  args: {
    conversation_id: v.string(),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await getConversationByRawId(ctx, args.conversation_id);
    if (!conversation) return null;
    if ((await checkConversationAccess(ctx, authUserId, conversation, args.share_token)) === "denied") {
      return null;
    }
    return {
      message_count: conversation.message_count ?? 0,
      transcript_revision: conversation.transcript_revision ?? 0,
    };
  },
});

export const copyAllMessages = query({
  args: {
    conversation_id: v.id("conversations"),
    paginationOpts: v.optional(paginationOptsValidator),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return null;

    const access = await checkConversationAccess(ctx, authUserId, conversation, args.share_token);
    if (access === "denied") return null;

    const mapMsg = (m: any) => ({
      role: m.role,
      content: m.content || "",
      thinking: m.thinking || undefined,
      timestamp: m.timestamp,
      tool_calls: m.tool_calls,
      tool_results: m.tool_results,
      subtype: m.subtype || undefined,
    });

    if (args.paginationOpts) {
      const result = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q) =>
          q.eq("conversation_id", args.conversation_id)
        )
        .order("asc")
        .paginate(args.paginationOpts);
      const page = sanitizeConvexObjectKeys((await publicTranscriptMessages(ctx, conversation, access, result.page.filter(isNonEmptyMessage))).map(mapMsg));
      return { page, isDone: result.isDone, continueCursor: result.continueCursor };
    }

    const allMessages = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", args.conversation_id)
      )
      .order("asc")
      .collect();
    return sanitizeConvexObjectKeys((await publicTranscriptMessages(ctx, conversation, access, allMessages.filter(isNonEmptyMessage))).map(mapMsg));
  },
});

export const listMessages = query({
  args: {
    conversation_id: v.string(),
    paginationOpts: paginationOptsValidator,
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await getConversationByRawId(ctx, args.conversation_id);
    // Missing conversation must return the empty-page shape, not throw — a
    // client can hold a stale conversation_id (deleted row, lost access) in
    // local state, and throwing crashes the React tree via usePaginatedQuery.
    // Sibling queries (getConversationWithMeta, copyAllMessages) already
    // degrade gracefully on this; align with them.
    if (!conversation) {
      return { page: [], isDone: true, continueCursor: "" };
    }

    const accessLevel = await checkConversationAccess(ctx, authUserId, conversation, args.share_token);
    if (accessLevel === "denied") {
      return { page: [], isDone: true, continueCursor: "" };
    }

    const result = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", conversation._id)
      )
      .order("desc")
      .paginate(args.paginationOpts);
    const page = await attachSenderIdentities(ctx, conversation, result.page, accessLevel, authUserId);
    return { ...result, page: sanitizeConvexObjectKeys(page) };
  },
});

export const getConversationWithMeta = query({
  args: {
    conversation_id: v.string(),
    share_token: v.optional(v.string()),
    // Opt-in: omit the churny per-flush fields from the returned doc. The
    // client merge (syncRecord) keeps its prior values for omitted keys, and
    // reads the live values from getTranscriptWatermark / the liveness overlay
    // instead. Without this, every message flush re-pushed the whole fork
    // graph + child map because updated_at/message_count changed.
    strip_volatile: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await getConversationByRawId(ctx, args.conversation_id);
    if (!conversation) {
      return null;
    }

    const access = await checkConversationAccess(ctx, authUserId, conversation, args.share_token);
    if (access === "denied") {
      return await summaryOnlyConversation(ctx, authUserId, conversation);
    }
    const isOwner = access === "owner";
    // The plan and task go to the same readers as in getConversation.
    const hasFullAccess = isOwner || access === "team";

    const user = await ctx.db.get(conversation.user_id);

    const title = conversation.title
      || (conversation.slug ? formatSlugAsTitle(conversation.slug) : null)
      || "New Session";

    const { children: childConversations, map: childByParentUuid, agentNameEntries } =
      await findChildConversations(ctx, authUserId, conversation._id, []);

    const parentConversationId = await resolveSpawnParentId(ctx, conversation);

    // The session on either side of a handoff is named only to a reader who can
    // open it, the rule the forks below follow.
    const getOpenable = async (id: any) => {
      const other = await ctx.db.get(id as Id<"conversations">);
      return other && (await checkConversationAccess(ctx, authUserId, other)) !== "denied" ? other : null;
    };
    const handedOffFromDetails = await handoffLinkDetails(getOpenable, conversation.handed_off_from_conversation_id);
    const handedOffToDetails = await handoffLinkDetails(getOpenable, await handedOffToId(ctx, conversation));

    const forkChildrenDetails = await getAccessibleForkChildren(ctx, authUserId, conversation._id);

    let forkSiblings: typeof forkChildrenDetails = [];
    if (conversation.forked_from) {
      forkSiblings = await getAccessibleForkChildren(ctx, authUserId, conversation.forked_from);
    }

    const mainDivergentPreviewsByFork = await computeOriginDivergentPreviews(
      ctx,
      conversation,
      forkChildrenDetails,
      forkSiblings,
      authUserId,
    );

    let effective_team_visibility = hasFullAccess ? conversation.team_visibility : undefined;
    if (!effective_team_visibility && conversation.team_id && isOwner) {
      const membership = await ctx.db
        .query("team_memberships")
        .withIndex("by_user_team", (q: any) =>
          q.eq("user_id", conversation.user_id).eq("team_id", conversation.team_id!)
        )
        .first();
      effective_team_visibility = effectiveMembershipVisibility(membership, conversation.started_at) as any;
    }

    // Strip the large on-demand field (available_skills). git_diff /
    // git_diff_staged now live in conversation_git_diffs, not on the doc.
    const {
      available_skills: _convSkills,
      ...conversationLight
    } = { ...conversationForAccess(conversation, access, authUserId), ...(await ownerPinOverlay(ctx, conversation, authUserId, access, user)), ...(await prStatusOverlay(ctx, authUserId, access, conversation)), ...(await publicPreviewFields(ctx, conversation, access)) };
    if (args.strip_volatile) {
      for (const k of ["updated_at", "message_count", "last_message_at", "last_metrics_at", "last_active_at", "last_heartbeat"]) {
        delete (conversationLight as any)[k];
      }
    }

    // stable_context lives in the conversation_context side row (legacy rows
    // still carry it on the doc until swept). Owner/team only — the same rule
    // conversationForAccess applies to the legacy field.
    const sideStableContext =
      access === "owner" || access === "team"
        ? await getConvStableContext(ctx, conversation._id)
        : null;

    return sanitizeConvexObjectKeys({
      ...conversationLight,
      stable_context: (conversationLight as any).stable_context ?? sideStableContext ?? undefined,
      // Explicit null, never an absent key: the client merges rows, so a link
      // turned off on another device would otherwise stay "on" in an open tab.
      share_token: (conversationLight as any).share_token ?? null,
      guest_suggestions: (conversationLight as any).guest_suggestions ?? null,
      // Unset once it leaves the work queue: the composer's heal reads it.
      start_queue_key: (conversationLight as any).start_queue_key ?? null,
      // The same for the header's git line: a field can be unset (a cloud
      // agent's branch its provider no longer names, a local stamp cleared).
      git_branch: (conversationLight as any).git_branch ?? null,
      git_commit_hash: (conversationLight as any).git_commit_hash ?? null,
      git_ahead: (conversationLight as any).git_ahead ?? null,
      git_behind: (conversationLight as any).git_behind ?? null,
      git_dirty: (conversationLight as any).git_dirty ?? null,
      peer_transfer: isOwner ? (conversationLight as any).peer_transfer ?? null : null,
      // Explicit null for the owner too: a profile cleared on the server (a blank
      // session set back to Default) must clear it in an open tab's merged row.
      ...(isOwner && String(conversation.user_id) === String(authUserId) ? { claude_profile: conversation.claude_profile ?? null, claude_profile_model: conversation.claude_profile_model ?? null, codex_profile: conversation.codex_profile ?? null, codex_profile_model: conversation.codex_profile_model ?? null, opencode_profile: conversation.opencode_profile ?? null, opencode_profile_model: conversation.opencode_profile_model ?? null } : {}),
      is_own: !!isOwner,
      // A share-link viewer reads but may not fork or steer: forkFromMessage
      // admits owners and team members only, so the web hides those actions.
      access_level: access,
      title,
      effective_team_visibility,
      user: await conversationAuthorForAccess(user, access, personNamer(ctx, authUserId)),
      child_conversations: childConversations,
      child_by_parent_uuid_entries: Object.entries(childByParentUuid),
      agent_name_entries: agentNameEntries,
      fork_count: conversation.fork_count,
      forked_from: conversation.forked_from,
      forked_from_details: await forkedFromDetails(ctx, authUserId, access, conversation.forked_from),
      fork_children: forkChildrenDetails,
      fork_siblings: forkSiblings.length > 0 ? forkSiblings : undefined,
      parent_conversation_id: parentConversationId,
      handed_off_from_details: handedOffFromDetails,
      handed_off_to_details: handedOffToDetails,
      main_divergent_previews_by_fork: mainDivergentPreviewsByFork,
      ...(await workItemsOverlay(ctx, authUserId, access, conversation)),
    });
  },
});

export const getConversationGitDiff = query({
  args: {
    conversation_id: v.id("conversations"),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return null;

    if ((await checkConversationAccess(ctx, authUserId, conversation, args.share_token)) === "denied") return null;

    return await getConvGitDiff(ctx, args.conversation_id);
  },
});

// Hard cap on assistant rows this query may read. Assistant documents carry
// full tool_calls (Write/Edit payloads), so a 1000-row newest-first walk
// blows Convex's system-operation budget ("too many system operations") on
// long live sessions — and this query used to stay subscribed for the whole
// visit, re-running on every stream tick. Newest TodoWrite is almost always
// in the first few rows; TaskCreate past this window drops off. Removing the
// cap or raising it back toward four digits re-introduces the timeout.
export const TOOL_STATS_SCAN_LIMIT = 32;

export async function collectConversationToolStats(
  db: { query: (table: "messages") => any },
  conversationId: Id<"conversations">,
) {
  const rows: Array<{ role?: string; timestamp?: number; tool_calls?: Array<{ name: string; input: string }> | null }> = [];
  let scanned = 0;
  for await (const msg of db
    .query("messages")
    .withIndex("by_conversation_role_timestamp", (q: any) =>
      q.eq("conversation_id", conversationId).eq("role", "assistant"),
    )
    .order("desc")) {
    if (++scanned > TOOL_STATS_SCAN_LIMIT) break;
    rows.push(msg);
    // Newest-first: the first TodoWrite is the panel. Stop so a session of
    // huge Write rows behind it is never read.
    if (msg.tool_calls?.some((tc: { name: string }) => isTodoStatTool(tc.name))) break;
  }
  return { taskStats: computeConversationTaskStats(rows) };
}

export const getConversationToolStats = query({
  args: {
    conversation_id: v.id("conversations"),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return null;

    if ((await checkConversationAccess(ctx, authUserId, conversation, args.share_token)) === "denied") return null;

    return collectConversationToolStats(ctx.db, args.conversation_id);
  },
});

export const getConversationMessages = query({
  args: {
    conversation_id: v.id("conversations"),
    after_timestamp: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      return null;
    }
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      return null;
    }
    if (!(await canOwnerOrTeamAccess(ctx, authUserId, conversation))) {
      return null;
    }

    let messages;
    if (args.after_timestamp) {
      messages = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q) =>
          q.eq("conversation_id", args.conversation_id).gt("timestamp", args.after_timestamp!)
        )
        .order("asc")
        .collect();
    } else {
      messages = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q) =>
          q.eq("conversation_id", args.conversation_id)
        )
        .order("asc")
        .collect();
    }

    const { children: childConversations, map: childConversationMap, agentNameEntries } =
      messages.length > 0
        ? await findChildConversations(ctx, authUserId, args.conversation_id, messages)
        : { children: [], map: {}, agentNameEntries: [] };

    return {
      messages,
      child_conversations: childConversations,
      child_conversation_map: childConversationMap,
      agent_name_entries: agentNameEntries,
      last_timestamp: messages.length > 0 ? messages[messages.length - 1].timestamp : null,
    };
  },
});

export const getMoreMessages = query({
  args: {
    conversation_id: v.id("conversations"),
    cursor: v.number(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      return null;
    }
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      return null;
    }
    if (!(await canOwnerOrTeamAccess(ctx, authUserId, conversation))) {
      return null;
    }

    const { messages, hasMore } = await pageConversationMessages(
      ctx.db,
      args.conversation_id,
      { after: args.cursor, order: "asc", limit: args.limit ?? 100 },
    );
    const nextCursor = hasMore ? messages[messages.length - 1].timestamp : null;

    return {
      messages,
      has_more: hasMore,
      next_cursor: nextCursor,
    };
  },
});

export const getOlderMessages = query({
  args: {
    conversation_id: v.id("conversations"),
    before_timestamp: v.number(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      return null;
    }
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      return null;
    }
    if (!(await canOwnerOrTeamAccess(ctx, authUserId, conversation))) {
      return null;
    }

    const { messages: newestFirst, hasMore } = await pageConversationMessages(
      ctx.db,
      args.conversation_id,
      { before: args.before_timestamp, order: "desc", limit: args.limit ?? 100 },
    );
    newestFirst.reverse();

    return {
      messages: newestFirst,
      has_more: hasMore,
      oldest_timestamp: newestFirst.length > 0 ? newestFirst[0].timestamp : null,
    };
  },
});

// The scan loop + the team-merge cursor protocol live in feedPagination.ts
// (pure TS) so their no-skip / always-progress invariants are unit-testable.

export const listConversations = query({
  args: {
    filter: v.union(v.literal("my"), v.literal("team")),
    limit: v.optional(v.number()),
    cursor: v.optional(v.string()),
    include_message_previews: v.optional(v.boolean()),
    memberId: v.optional(v.id("users")),
    activeTeamId: v.optional(v.id("teams")),
    subagentFilter: v.optional(v.union(v.literal("main"), v.literal("subagent"))),
    directoryFilter: v.optional(v.string()),
    timeFilter: v.optional(v.union(v.literal("long"), v.literal("active"))),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return { conversations: [], nextCursor: null };
    }
    const user = await ctx.db.get(userId);
    if (!user) {
      return { conversations: [], nextCursor: null };
    }

    const limit = Math.min(args.limit ?? 20, 1000);
    const includeMessagePreviews = args.include_message_previews ?? false;
    const cursorTimestamp = args.cursor ? parseInt(args.cursor, 10) : null;

    const requestedTeamId = args.filter === "team" ? (args.activeTeamId || user.active_team_id) : undefined;
    const effectiveTeamId = requestedTeamId
      ? (await resolveInboxTeamScope(ctx, userId, requestedTeamId)) ?? undefined
      : undefined;
    if (args.filter === "team" && !effectiveTeamId) {
      return { conversations: [], nextCursor: null };
    }

    const teamUsers = args.filter === "team" && effectiveTeamId
      ? await ctx.db
          .query("users")
          .withIndex("by_team_id", (q) => q.eq("team_id", effectiveTeamId))
          .collect()
      : [];

    const feedFilter = args.filter === "team" && effectiveTeamId
      ? await createTeamFeedFilter(ctx, effectiveTeamId)
      : null;

    const additionalUsers = await Promise.all(
      (feedFilter?.memberships ?? [])
        .filter(m => !teamUsers.some(u => u._id.toString() === m.user_id.toString()))
        .map(m => ctx.db.get(m.user_id))
    );
    const allTeamUsers = [...teamUsers, ...additionalUsers.filter((u): u is NonNullable<typeof u> => u !== null)];
    const teamUserMap = new Map(allTeamUsers.map(u => [u._id.toString(), u]));


    const now = Date.now();
    const fiveMinutesAgo = now - 5 * 60 * 1000;

    const liveConvIds = await liveConversationIdSet(ctx, userId, { now });

    const needsBatchScan = !!(args.subagentFilter || args.directoryFilter || args.timeFilter);

    const matchesFilters = (c: any): boolean => {
      if (isRunLog(c)) return false;
      if (args.subagentFilter) {
        const isSub = !!(c.parent_conversation_id && !c.parent_message_uuid);
        if (args.subagentFilter === "subagent" && !isSub) return false;
        if (args.subagentFilter === "main" && isSub) return false;
      }
      if (args.directoryFilter) {
        // Matched by the folder's name anywhere in the session's path, as the
        // web feed does (ActivityFeed), so a subfolder or a teammate's copy counts.
        const root = c.git_root || c.project_path;
        if (!root) return false;
        const filterName = args.directoryFilter.split('/').filter(Boolean).pop();
        const rootParts = root.split('/').filter(Boolean);
        if (!filterName || !rootParts.includes(filterName)) return false;
      }
      if (args.timeFilter === "active") {
        const isActive = c.status === "active" && (c.updated_at > fiveMinutesAgo || liveConvIds.has(c._id.toString()));
        if (!isActive) return false;
      }
      if (args.timeFilter === "long") {
        if ((c.updated_at - c.started_at) < 20 * 60 * 1000) return false;
      }
      return true;
    };

    let conversations;
    // Set only by the team-merge path, which owns its own cursor protocol.
    let teamMergeNextCursor: string | null | undefined;
    // Examination floors of scans that stopped before exhausting their index
    // (read budget / per-member quota). The page cursor must never dip below an
    // unfinished scan's floor — rows in the unexamined gap would be skipped
    // forever (re-examining is safe, the client dedups; skipping is not) — and
    // a short page must not report end-of-history while a floor remains.
    const scanFloors: number[] = [];
    if (args.filter === "my") {
      // Always a filtered scan: run logs never list, so even an unfiltered
      // page can come back short mid-history.
      const scan = await batchScanConversations({
        fetchPage: (cursor, take) =>
          ctx.db
            .query("conversations")
            .withIndex("by_user_updated", (q) =>
              cursor
                ? q.eq("user_id", userId).lt("updated_at", cursor)
                : q.eq("user_id", userId)
            )
            .order("desc")
            .take(take),
        startCursor: cursorTimestamp,
        want: limit + 1,
        accept: matchesFilters,
        batchSize: needsBatchScan ? Math.min(limit * 3, 50) : limit + 1,
      });
      conversations = scan.rows;
      if (!scan.exhausted && scan.oldestSeen != null) scanFloors.push(scan.oldestSeen);
    } else if (args.memberId) {
      // Filter by specific team member - use index for efficient pagination
      const targetMember = teamUserMap.get(args.memberId.toString());
      if (!targetMember) {
        return { conversations: [], nextCursor: null };
      }
      const visibility = feedFilter!.getVisibility(args.memberId.toString());
      if (visibility === "hidden") {
        return { conversations: [], nextCursor: null };
      }

      // One scan covers both the filtered and unfiltered cases: visibility
      // alone can drop rows, so even without extra filters a single take()
      // could return a short page mid-history.
      const scan = await batchScanConversations({
        fetchPage: (cursor, take) =>
          ctx.db
            .query("conversations")
            .withIndex("by_team_user_updated", (q) =>
              cursor
                ? q.eq("team_id", effectiveTeamId!).eq("user_id", args.memberId!).lt("updated_at", cursor)
                : q.eq("team_id", effectiveTeamId!).eq("user_id", args.memberId!)
            )
            .order("desc")
            .take(take),
        startCursor: cursorTimestamp,
        want: limit + 1,
        accept: (c) => feedFilter!.isVisible(c) && matchesFilters(c),
        batchSize: Math.min(limit * 3, 50),
      });
      conversations = scan.rows;
      if (!scan.exhausted && scan.oldestSeen != null) scanFloors.push(scan.oldestSeen);
    } else {
      // Query recent conversations from each visible team member and merge.
      // Pagination uses a composite per-member cursor (see feedPagination.ts):
      // each member resumes below what THEY already returned, so pages never
      // re-serve rows the client has, and one member's filtered-out band
      // (e.g. a swarm of subagent sessions) can't stall everyone else.
      const visibleMembers = (feedFilter?.memberships ?? []).filter(m => {
        const visibility = currentMembershipVisibility(m as any);
        return visibility !== "hidden";
      });

      const maxTotalReads = 100;
      const perMemberFetch = Math.max(3, Math.min(
        Math.ceil((limit + 1) * 2 / Math.max(visibleMembers.length, 1)),
        Math.floor(maxTotalReads / Math.max(visibleMembers.length, 1))
      ));
      const perMemberLimit = Math.max(3, Math.ceil((limit + 1) / Math.max(visibleMembers.length, 1)));

      const page = await paginateTeamFeed({
        memberIds: visibleMembers.map((m) => m.user_id.toString()),
        cursor: args.cursor ?? null,
        limit,
        fetchPage: (memberId, cursor, take) =>
          ctx.db
            .query("conversations")
            .withIndex("by_team_user_updated", (q) =>
              cursor
                ? q.eq("team_id", effectiveTeamId!).eq("user_id", memberId as Id<"users">).lt("updated_at", cursor)
                : q.eq("team_id", effectiveTeamId!).eq("user_id", memberId as Id<"users">)
            )
            .order("desc")
            .take(take),
        accept: (c) => feedFilter!.isVisible(c) && matchesFilters(c),
        perMemberFetch,
        perMemberWant: perMemberLimit,
        maxBatches: 4,
      });
      conversations = page.rows;
      teamMergeNextCursor = page.nextCursor;
    }

    // The team merge computes its own composite continuation; the single-scan
    // paths ("my", memberId) continue from the page's last row, but never below
    // an unfinished scan's floor (those rows were never examined), and a short
    // page with a remaining floor is NOT end-of-history — null means the scan
    // truly ran its index dry.
    const hasMore = teamMergeNextCursor !== undefined ? teamMergeNextCursor != null : conversations.length > limit;
    const resultConversations = teamMergeNextCursor === undefined && hasMore ? conversations.slice(0, limit) : conversations;
    let nextCursor: string | null;
    if (teamMergeNextCursor !== undefined) {
      nextCursor = teamMergeNextCursor;
    } else {
      const pageCursor = hasMore ? resultConversations[resultConversations.length - 1].updated_at : null;
      const continuation = pageCursor != null ? [...scanFloors, pageCursor] : scanFloors;
      nextCursor = continuation.length > 0 ? String(Math.max(...continuation)) : null;
    }

    const namer = personNamer(ctx, userId);
    // A session linked to a row passes on its own, never on the row's word.
    const listed = listingRule(ctx, userId);
    const getListed = async (id: any): Promise<any> => { const doc = id ? await ctx.db.get(id) : null; return doc && (await listed(doc)) ? doc : null; };
    const conversationsWithUsers = await Promise.all(
      resultConversations.map(async (c) => {
        const conversationUser =
          c.user_id.toString() === userId.toString()
            ? user
            : teamUserMap.get(c.user_id.toString()) || await ctx.db.get(c.user_id);

        const visibilityMode = resolveVisibilityMode(
          c.team_visibility,
          feedFilter?.getVisibilityFor(c),
          args.filter === "team"
        );
        let authorName = conversationUser ? await beforeOrNamed(namer, conversationUser, (conversationUser as any).name || (conversationUser as any).email?.split("@")[0] || "Unknown") : "Unknown";
        let authorAvatar = (conversationUser as any)?.image || (conversationUser as any)?.github_avatar_url || null;
        // An anchor renders under its bot identity even on the host's own row.
        const acting = await resolveActingAuthor(ctx, c);
        if (acting) { authorName = acting.name; authorAvatar = acting.avatar; }
        const projectName = (c.project_path || c.git_root)?.split("/").pop() || "unknown project";
        const durationMs = c.updated_at - c.started_at;
        const isActive = c.status === "active" && (c.updated_at > fiveMinutesAgo || liveConvIds.has(c._id.toString()));
        const title = c.title || "New Session";

        if (visibilityMode === "minimal") {
          return {
            _id: c._id,
            user_id: c.user_id,
            visibility_mode: visibilityMode,
            author_name: authorName,
            author_avatar: authorAvatar,
            acting_user_id: c.acting_user_id ?? null,
            is_anchor: !!c.anchor_id,
            anchor_id: c.anchor_id ?? null,
            is_own: c.user_id.toString() === userId.toString(),
            is_active: isActive,
            updated_at: c.updated_at,
            started_at: c.started_at,
            duration_ms: durationMs,
            message_count: c.message_count,
            activity_summary: `1 agent in ${projectName}`,
            project_path: c.project_path || null,
            git_root: c.git_root || null,
            active_plan_id: c.active_plan_id || null,
            worktree_name: c.worktree_name || null,
            worktree_branch: c.worktree_branch || null,
            cloud_placement: c.cloud_placement || null,
            cloud_workspace: c.cloud_workspace || null,
            cloud_seed: c.cloud_seed ?? null, local_mirror: c.local_mirror ?? null,
            migration_batch_id: c.migration?.batch_id || null,
          };
        }

        if (visibilityMode === "summary") {
          return {
            _id: c._id,
            user_id: c.user_id,
            visibility_mode: visibilityMode,
            title,
            short_title: c.short_title || null,
            subtitle: c.subtitle || null,
            author_name: authorName,
            author_avatar: authorAvatar,
            acting_user_id: c.acting_user_id ?? null,
            is_anchor: !!c.anchor_id,
            anchor_id: c.anchor_id ?? null,
            is_own: c.user_id.toString() === userId.toString(),
            is_active: isActive,
            updated_at: c.updated_at,
            started_at: c.started_at,
            duration_ms: durationMs,
            message_count: c.message_count,
            project_path: c.project_path || null,
            git_root: c.git_root || null,
            tool_names: [],
            subagent_types: [],
            active_plan_id: c.active_plan_id || null,
            worktree_name: c.worktree_name || null,
            worktree_branch: c.worktree_branch || null,
            cloud_placement: c.cloud_placement || null,
            cloud_workspace: c.cloud_workspace || null,
            cloud_seed: c.cloud_seed ?? null, local_mirror: c.local_mirror ?? null,
            migration_batch_id: c.migration?.batch_id || null,
          };
        }

        if (!includeMessagePreviews) {
          const fullTitle = c.title || "New Session";
          return {
            _id: c._id,
            user_id: c.user_id,
            visibility_mode: visibilityMode,
            title: fullTitle,
            short_title: c.short_title || null,
            subtitle: (visibilityMode === "full" || visibilityMode === "detailed") ? (c.subtitle || null) : null,
            // Row thumbnail (see schema.image_preview_url) — full/detailed
            // visibility only, so restricted teammates don't leak image URLs.
            image_preview_url: (visibilityMode === "full" || visibilityMode === "detailed") ? (c.image_preview_url ?? null) : null,
            first_user_message: null,
            first_assistant_message: null,
            message_alternates: [],
            tool_names: [],
            subagent_types: [],
            agent_type: c.agent_type,
            model: c.model || null,
            slug: visibilityMode === "full" ? (c.slug || null) : null,
            started_at: c.started_at,
            updated_at: c.updated_at,
            duration_ms: durationMs,
            message_count: c.message_count,
            ai_message_count: 0,
            tool_call_count: 0,
            is_active: isActive,
            author_name: authorName,
            author_avatar: authorAvatar,
            acting_user_id: c.acting_user_id ?? null,
            is_anchor: !!c.anchor_id,
            anchor_id: c.anchor_id ?? null,
            is_own: c.user_id.toString() === userId.toString(),
            parent_conversation_id: c.parent_conversation_id || null,
            parent_message_uuid: c.parent_message_uuid || null,
            is_subagent: !!(c.is_subagent || (c.parent_conversation_id && !c.parent_message_uuid)),
            is_workflow_sub: c.is_workflow_sub || false,
            workflow_run_id: c.workflow_run_id || null,
            parent_title: null,
            latest_todos: undefined,
            project_path: c.project_path || null,
            git_root: c.git_root || null,
            git_branch: c.git_branch || null,
            git_remote_url: normalizeRemoteAddress(c.git_remote_url || null),
            // The header's prompt line: HEAD, distance from upstream, dirtiness
            // (conversations.updateGitState).
            git_commit_hash: c.git_commit_hash || null,
            git_ahead: c.git_ahead ?? null,
            git_behind: c.git_behind ?? null,
            git_dirty: c.git_dirty ?? null,
            is_favorite: c.is_favorite || false,
            profile_pinned_at: c.profile_pinned_at,
            fork_count: c.fork_count || 0,
            forked_from: c.forked_from || null,
            is_private: c.is_private,
            team_visibility: c.team_visibility || null,
            auto_shared: c.auto_shared || false,
            active_plan_id: c.active_plan_id || null,
            worktree_name: c.worktree_name || null,
            worktree_branch: c.worktree_branch || null,
            cloud_placement: c.cloud_placement || null,
            cloud_workspace: c.cloud_workspace || null,
            cloud_seed: c.cloud_seed ?? null, local_mirror: c.local_mirror ?? null,
            migration_batch_id: c.migration?.batch_id || null,
          };
        }

        // Only fetch first few messages for previews (keep reads minimal to stay under 16MB limit)
        const msgLimit = 3;
        const messages = await ctx.db
          .query("messages")
          .withIndex("by_conversation_timestamp", (q) =>
            q.eq("conversation_id", c._id)
          )
          .order("asc")
          .take(msgLimit);

        let toolCallCount = 0;
        const toolNames: string[] = [];
        const subagentTypes: string[] = [];
        let aiMessageCount = 0;
        const messageAlternates: Array<{ role: "user" | "assistant"; content: string }> = [];
        let latestTodos: { todos: any[]; timestamp: number } | undefined;

        for (const msg of messages) {
          if (msg.tool_calls) {
            toolCallCount += msg.tool_calls.length;
            for (const tc of msg.tool_calls) {
              if (toolNames.length < 5 && !toolNames.includes(tc.name)) {
                toolNames.push(tc.name);
              }
              if (tc.name === "Task" && tc.input) {
                try {
                  const input = JSON.parse(tc.input);
                  if (input.subagent_type && !subagentTypes.includes(input.subagent_type)) {
                    subagentTypes.push(input.subagent_type);
                  }
                } catch {}
              }
              if (tc.name === "TodoWrite" && tc.input) {
                try {
                  const input = JSON.parse(tc.input);
                  if (input.todos) {
                    if (!latestTodos || msg.timestamp > latestTodos.timestamp) {
                      latestTodos = {
                        todos: input.todos,
                        timestamp: msg.timestamp,
                      };
                    }
                  }
                } catch {}
              }
            }
          }
          if (msg.role === "user") {
            const text = msg.content?.trim();
            // isImportNotice: context-only import banner must not become the
            // preview / first_user_message / fallback title.
            if (text && !isImportNotice(text)) {
              const truncated = text.length > 120 ? clipText(text, 120) + "..." : text;
              messageAlternates.push({ role: "user", content: truncated });
            }
          }
          if (msg.role === "assistant") {
            aiMessageCount++;
            let text = msg.content?.trim();
            if (!text && msg.thinking) {
              text = msg.thinking.trim();
            }
            if (!text && msg.tool_calls && msg.tool_calls.length > 0) {
              const toolNames = msg.tool_calls.map(tc => tc.name).join(", ");
              text = `[Using: ${toolNames}]`;
            }
            if (text) {
              const truncated = text.length > 120 ? clipText(text, 120) + "..." : text;
              messageAlternates.push({ role: "assistant", content: truncated });
            }
          }
        }

        const firstUserMessage = messageAlternates.find(m => m.role === "user")?.content || "";
        const firstAssistantMessage = messageAlternates.find(m => m.role === "assistant")?.content || "";

        const fullTitle = c.title || firstUserMessage || "New Session";

        // spawned_by (visible child → its lead) joins the same parent
        // resolution so the "sub of"/"spawned by" row and title come free;
        // under the owners model it makes a peer, not a child.
        let parentConversationId: string | null =
          c.parent_conversation_id || (c.spawned_by_conversation_id && !(await ownersModelOnMemo(ctx, c)) ? c.spawned_by_conversation_id : null) || null;
        let parentTitle: string | null = null;
        if (!parentConversationId && c.parent_message_uuid) {
          const parentMsg = await ctx.db
            .query("messages")
            .withIndex("by_message_uuid", (q) => q.eq("message_uuid", c.parent_message_uuid))
            .first();
          if (parentMsg) {
            parentConversationId = parentMsg.conversation_id;
          }
        }
        if (parentConversationId) {
          const parentConv = await getListed(parentConversationId);
          if (parentConv) {
            parentTitle = parentConv.title || "New Session";
          } else {
            // Only the row's own link stays (the web nests by it), never an id found through a message or the spawner.
            parentConversationId = c.parent_conversation_id || null;
          }
        }

        return {
          _id: c._id,
          user_id: c.user_id,
          visibility_mode: visibilityMode,
          title: fullTitle,
          short_title: c.short_title || null,
          subtitle: (visibilityMode === "full" || visibilityMode === "detailed") ? (c.subtitle || null) : null,
          first_user_message: visibilityMode === "full" ? firstUserMessage : null,
          first_assistant_message: visibilityMode === "full" ? firstAssistantMessage : null,
          message_alternates: visibilityMode === "full" ? messageAlternates : [],
          tool_names: toolNames,
          subagent_types: subagentTypes,
          agent_type: c.agent_type,
          model: c.model || null,
          slug: visibilityMode === "full" ? (c.slug || null) : null,
          started_at: c.started_at,
          updated_at: c.updated_at,
          duration_ms: durationMs,
          message_count: c.message_count,
          ai_message_count: aiMessageCount,
          tool_call_count: toolCallCount,
          is_active: isActive,
          author_name: authorName,
          author_avatar: authorAvatar,
          acting_user_id: c.acting_user_id ?? null,
          is_anchor: !!c.anchor_id,
          anchor_id: c.anchor_id ?? null,
          is_own: c.user_id.toString() === userId.toString(),
          parent_conversation_id: visibilityMode === "full" ? parentConversationId : null,
          spawned_by_conversation_id: visibilityMode === "full" && (await getListed(c.spawned_by_conversation_id)) ? c.spawned_by_conversation_id : null,
          handed_off_from_conversation_id: visibilityMode === "full" ? (c.handed_off_from_conversation_id || null) : null,
          handed_off_to_conversation_id: visibilityMode === "full" ? (c.handed_off_to_conversation_id || null) : null,
          handed_off_from_details: visibilityMode === "full" ? await handoffLinkDetails(getListed, c.handed_off_from_conversation_id) : null,
          handed_off_to_details: visibilityMode === "full" ? await handoffLinkDetails(getListed, c.handed_off_to_conversation_id) : null,
          parent_message_uuid: c.parent_message_uuid || null,
          is_subagent: !!(c.is_subagent || (c.parent_conversation_id && !c.parent_message_uuid)),
          is_workflow_sub: c.is_workflow_sub || false,
          workflow_run_id: c.workflow_run_id || null,
          parent_title: visibilityMode === "full" ? parentTitle : null,
          latest_todos: visibilityMode === "full" ? latestTodos : undefined,
          project_path: c.project_path || null,
          git_root: c.git_root || null,
          git_branch: c.git_branch || null,
          git_remote_url: normalizeRemoteAddress(c.git_remote_url || null),
          // The header's prompt line: HEAD, distance from upstream, dirtiness
          // (conversations.updateGitState).
          git_commit_hash: c.git_commit_hash || null,
          git_ahead: c.git_ahead ?? null,
          git_behind: c.git_behind ?? null,
          git_dirty: c.git_dirty ?? null,
          is_favorite: c.is_favorite || false,
          profile_pinned_at: c.profile_pinned_at,
          fork_count: c.fork_count || 0,
          forked_from: c.forked_from || null,
          is_private: c.is_private,
          team_visibility: c.team_visibility || null,
          auto_shared: c.auto_shared || false,
          active_plan_id: c.active_plan_id || null,
          worktree_name: c.worktree_name || null,
          worktree_branch: c.worktree_branch || null,
          cloud_placement: c.cloud_placement || null,
          cloud_workspace: c.cloud_workspace || null,
          cloud_seed: c.cloud_seed ?? null, local_mirror: c.local_mirror ?? null,
          migration_batch_id: c.migration?.batch_id || null,
        };
      })
    );

    const sortedConvs = conversationsWithUsers.sort((a, b) => (b as { updated_at: number }).updated_at - (a as { updated_at: number }).updated_at);

    // A row names its plan only where the row is shown in full, and only a plan the reader may open.
    const planIdOf = (c: any): string | null => (c.visibility_mode === "full" || c.visibility_mode === "detailed") && c.active_plan_id ? c.active_plan_id.toString() : null;
    const planIds = new Set<string>();
    for (const c of sortedConvs) {
      const pid = planIdOf(c);
      if (pid) planIds.add(pid);
    }
    const planCache = new Map<string, { _id: string; short_id: string; title: string; status: string }>();
    for (const pid of planIds) {
      const line = await planLineFor(ctx, userId, await ctx.db.get(pid as any));
      if (line) planCache.set(pid, line);
    }
    const enriched = sortedConvs.map((c: any) => {
      const active_plan = planCache.get(planIdOf(c) ?? "") ?? null;
      return { ...c, active_plan, active_plan_id: active_plan?._id ?? null };
    });

    return {
      conversations: enriched,
      nextCursor,
      hasSubagents: true,
    };
  },
});

export const generateShareLink = mutation({
  args: {
    conversation_id: v.id("conversations"),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Unauthorized: must be logged in");
    }
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }
    const isOwner = conversation.user_id.toString() === authUserId.toString();
    if (!isOwner) {
      throw new Error("Unauthorized: can only share your own conversations");
    }
    if (conversation.share_token) {
      return conversation.share_token;
    }
    const shareToken = generateShareToken();
    await claimShareToken(ctx, "conversations", conversation, shareToken, authUserId, args.api_token);
    return shareToken;
  },
});

// "Anyone with the link" for one conversation, owner only: a token turns it on,
// null turns it off. The web mints the token (a v4 UUID, as generateShareToken
// does) so its draft and the stored value are the same string, and the store
// write lands at once (dispatch setShareLink). Clearing the token kills every
// copy of the link, guests and past signed-in redeemers alike (a redemption
// counts only while its token matches), and turning it back on takes a new
// token, so an old link never comes back to life, except by hand from the list
// a team's links were turned off with (teamLinks.ts). A profile pin is served by
// that same token, so turning the link off also takes it off the profile.
export async function writeShareLink(ctx: Pick<MutationCtx, "db">, userId: Id<"users">, conversationId: string, token: string | null) {
  const id = ctx.db.normalizeId("conversations", conversationId);
  const conversation = id ? await ctx.db.get(id) : null;
  if (!conversation) throw new Error("Conversation not found");
  if (conversation.user_id.toString() !== userId.toString())
    throw new Error("Unauthorized: can only change sharing on your own conversations");
  if (token === null && conversation.profile_pinned_at)
    await ctx.db.patch(conversation._id, { profile_pinned_at: undefined });
  await claimShareToken(ctx, "conversations", conversation, token, userId);
}

// Pin a session to the owner's PUBLIC profile. This is the consent act that
// makes a session world-visible, so it also guarantees a share_token — the
// profile card and the /share guest viewer both key off that token. Pinning a
// session that was private/team-only does NOT change is_private; it grants
// anonymous read of *this one session* via its share link, nothing more.
export const pinToProfile = mutation({
  args: { conversation_id: v.id("conversations"), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) throw new Error("Unauthorized: must be logged in");
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) throw new Error("Conversation not found");
    if (conversation.user_id.toString() !== authUserId.toString())
      throw new Error("Unauthorized: can only pin your own conversations");

    const patch: { profile_pinned_at: number; share_token?: string } = {
      profile_pinned_at: Date.now(),
    };
    if (!conversation.share_token) patch.share_token = generateShareToken();
    await ctx.db.patch(args.conversation_id, { profile_pinned_at: patch.profile_pinned_at });
    if (patch.share_token) await claimShareToken(ctx, "conversations", conversation, patch.share_token, authUserId, args.api_token);
    return { pinned: true, share_token: conversation.share_token ?? patch.share_token };
  },
});

// Remove a session from the public profile. Leaves the share_token intact — the
// owner may have circulated that link elsewhere; un-pinning only delists it from
// the profile (profilePublicSessionVisible then drops it).
export const unpinFromProfile = mutation({
  args: { conversation_id: v.id("conversations"), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) throw new Error("Unauthorized: must be logged in");
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) throw new Error("Conversation not found");
    if (conversation.user_id.toString() !== authUserId.toString())
      throw new Error("Unauthorized: can only unpin your own conversations");
    await ctx.db.patch(args.conversation_id, { profile_pinned_at: undefined });
    return { pinned: false };
  },
});

// A signed-in viewer presenting a share link trades the token for a durable
// per-user redemption row. From then on every id-keyed query (the whole inbox
// surface) resolves them to "shared" through checkConversationAccess without
// carrying the token — and rotating the token invalidates the redemption,
// because access requires the stored token to still match. Anonymous guests
// don't redeem; they present the token on each query instead.
export async function redeemShareTokenFor(ctx: Pick<MutationCtx, "db">, userId: Id<"users">, shareToken: string) {
  const conversation = await ctx.db
    .query("conversations")
    .withIndex("by_share_token", (q) => q.eq("share_token", shareToken))
    .first();
  if (!conversation) return null;
  const existing = await ctx.db
    .query("share_redemptions")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversation_id", conversation._id).eq("user_id", userId)
    )
    .first();
  if (existing) {
    if (existing.token !== shareToken) {
      await ctx.db.patch(existing._id, { token: shareToken, created_at: Date.now() });
    }
  } else {
    await ctx.db.insert("share_redemptions", {
      conversation_id: conversation._id,
      user_id: userId,
      token: shareToken,
      created_at: Date.now(),
    });
  }
  await recordAuthorityEvent(ctx, {
    kind: "share_link_redeemed",
    actor_user_id: userId,
    conversation,
    share_table: "conversations",
    share_token: shareToken,
    detail: { after: { redeemer: userId, renewed: !!existing } },
  });
  return { conversation_id: conversation._id };
}

export const redeemShareToken = mutation({
  args: { share_token: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    return userId ? await redeemShareTokenFor(ctx, userId, args.share_token) : null;
  },
});

export const getSharedConversationMeta = query({
  args: {
    share_token: v.string(),
  },
  handler: async (ctx, args) => {
    const conversations = await ctx.db
      .query("conversations")
      .withIndex("by_share_token", (q) => q.eq("share_token", args.share_token))
      .collect();

    if (conversations.length === 0) return null;

    const conversation = conversations[0];
    const user = await ctx.db.get(conversation.user_id);

    // A link's preview is read by whoever holds the link: names in the text are
    // rewritten before the preview is clipped from it.
    const messages = await publicTranscriptMessages(ctx, conversation, "shared", await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", conversation._id)
      )
      .order("asc")
      .take(10));

    let firstUserMessage = "";
    for (const msg of messages) {
      const hasToolResults = msg.tool_results && msg.tool_results.length > 0;
      if (msg.role === "user" && !hasToolResults) {
        const text = msg.content?.trim();
        if (text) {
          firstUserMessage = clipText(text, 200);
          if (text.length > 200) firstUserMessage += "...";
          break;
        }
      }
    }

    const title = conversation.title
      || firstUserMessage
      || (conversation.slug ? formatSlugAsTitle(conversation.slug) : null)
      || "Coding Session";

    // idle_summary is the purpose-built one-liner (same preference as the
    // session card's sessionCardSummary); subtitle is a multi-bullet block, so
    // only its first bullet fits a link preview.
    const description = conversation.idle_summary?.trim()
      || conversation.subtitle?.split("\n").find((l) => l.trim())?.trim().replace(/^[-*]\s+/, "")
      || (conversation.title ? firstUserMessage : null)
      || `${conversation.message_count || 0} messages${publicPersonName(user) ? ` by ${publicPersonName(user)}` : ""}${conversation.project_path ? ` in ${conversation.project_path.split("/").pop()}` : ""}`;

    return {
      title,
      description,
      author: publicPersonName(user),
      message_count: conversation.message_count || 0,
      // The web server 302s /share/<token> straight to /conversation/<id>
      // (skipping a full app boot whose only job was this same lookup).
      conversation_id: conversation._id,
    };
  },
});

export const getConversationPublic = query({
  args: {
    conversation_id: v.id("conversations"),
    limit: v.optional(v.number()),
    before_timestamp: v.optional(v.number()),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      return { access_level: "not_found" as const, conversation: null };
    }

    const authUserId = await getAuthUserId(ctx);
    const accessLevel = await checkConversationAccess(ctx, authUserId, conversation, args.share_token);

    if (accessLevel === "denied") {
      return { access_level: "denied" as const, conversation: null };
    }

    const { messages: newestFirst, hasMore } = await pageConversationMessages(
      ctx.db,
      args.conversation_id,
      { before: args.before_timestamp, order: "desc", limit: args.limit ?? 100 },
    );
    newestFirst.reverse();
    // Rewrite before the title preview below is clipped from the text.
    const sortedMessages = await publicTranscriptMessages(ctx, conversation, accessLevel, newestFirst);
    const oldestTimestamp = sortedMessages.length > 0 ? sortedMessages[0].timestamp : null;

    const user = await ctx.db.get(conversation.user_id);

    let firstUserMessage = "";
    for (const msg of sortedMessages) {
      const hasToolResults = msg.tool_results && msg.tool_results.length > 0;
      if (msg.role === "user" && !hasToolResults) {
        const text = msg.content?.trim();
        if (text) {
          firstUserMessage = clipText(text, 120);
          if (text.length > 120) firstUserMessage += "...";
          break;
        }
      }
    }

    const title = conversation.title
      || firstUserMessage
      || (conversation.slug ? formatSlugAsTitle(conversation.slug) : null)
      || "New Session";

    const parentConversationId = await resolveSpawnParentId(ctx, conversation);

    return sanitizeConvexObjectKeys({
      access_level: accessLevel,
      conversation: {
        ...conversationForAccess(conversation, accessLevel, authUserId),
        ...(await ownerPinOverlay(ctx, conversation, authUserId, accessLevel, user)),
        ...(await prStatusOverlay(ctx, authUserId, accessLevel, conversation)),
        ...(await publicPreviewFields(ctx, conversation, accessLevel)),
        ...(await workIdsOverlay(ctx, authUserId, accessLevel, conversation)),
        title,
        messages: sortedMessages,
        user: await conversationAuthorForAccess(user, accessLevel, personNamer(ctx, authUserId)),
        has_more_above: hasMore,
        oldest_timestamp: oldestTimestamp,
        fork_count: conversation.fork_count,
        forked_from: conversation.forked_from,
        parent_conversation_id: parentConversationId,
      },
    });
  },
});

// The command palette's row set. Split from the query wrapper (like
// performListActiveSessions) so the projection is testable without auth.
export async function performListRecentSessions(ctx: { db: QueryCtx["db"] }, userId: Id<"users">) {
  const user = await ctx.db.get(userId);
  const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;

  const own = await ctx.db
    .query("conversations")
    .withIndex("by_user_updated", (q) =>
      q.eq("user_id", userId).gte("updated_at", thirtyDaysAgo)
    )
    .order("desc")
    .filter((q) =>
      q.and(
        q.neq(q.field("is_subagent"), true),
        q.or(
          q.eq(q.field("status"), "active"),
          q.eq(q.field("status"), "completed")
        )
      )
    )
    .take(100);

  type ConvRow = typeof own[number];
  const isSessionRow = (c: ConvRow) =>
    c.is_subagent !== true && (c.status === "active" || c.status === "completed");

  const byId = new Map<string, { conv: ConvRow; isOwn: boolean }>();
  for (const c of own) byId.set(c._id.toString(), { conv: c, isOwn: true });

  // Merge in team-visible sessions so teammates' work shows in the palette too.
  const effectiveTeamId = user?.active_team_id;
  const authorById = new Map<string, { name: string; avatar: string | null }>();
  if (effectiveTeamId) {
    const { visibleMembers, rows } = await collectTeammateConversationsSince(
      ctx, effectiveTeamId, userId, thirtyDaysAgo, () => 10,
    );
    const memberUsers = await Promise.all(visibleMembers.map((m) => ctx.db.get(m.user_id)));
    const namer = personNamer(ctx, userId);
    for (const u of memberUsers) {
      if (u) authorById.set(u._id.toString(), {
        name: await beforeOrNamed(namer, u, (u as any).name || (u as any).email?.split("@")[0] || "Unknown"),
        avatar: (u as any).image || (u as any).github_avatar_url || null,
      });
    }
    for (const c of rows.filter(isSessionRow)) {
      const id = c._id.toString();
      if (!byId.has(id)) byId.set(id, { conv: c, isOwn: false });
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => b.conv.updated_at - a.conv.updated_at)
    .slice(0, 100)
    .map(({ conv: c, isOwn }) => {
      const author = isOwn ? null : authorById.get(c.user_id.toString());
      return {
        _id: c._id,
        session_id: c.session_id,
        title: c.title,
        subtitle: c.subtitle,
        idle_summary: c.idle_summary,
        updated_at: c.updated_at,
        project_path: c.project_path,
        git_root: c.git_root,
        agent_type: c.agent_type,
        message_count: c.message_count,
        // Own sessions span workspaces: the palette marks one from another.
        team_id: c.team_id ?? null,
        // The command palette builds its list from two sources: favorites
        // carry whole store rows (so the marker arrives), while recents come
        // from THIS projection. Omitting it left inbox_killed_at permanently
        // undefined on half the rows, so killed-awareness silently could not
        // work there. The conversation doc is already in hand — no extra read.
        // Stash/dismiss/pin ride along for the same reason: a palette-opened
        // session is injected into the client's sessions cache, and a row
        // seeded without its triage state renders as an active needs-input
        // card at boot (ct-42666).
        ...inboxVisibilityFields(c),
        isOwn,
        authorName: author?.name ?? null,
        authorAvatar: author?.avatar ?? null,
      };
    });
}

export const listRecentSessions = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    return performListRecentSessions(ctx, userId);
  },
});

export const searchConversations = query({
  args: {
    query: v.string(),
    limit: v.optional(v.number()),
    userOnly: v.optional(v.boolean()),
    // The workspace to search: unset searches the active team (else personal).
    activeTeamId: v.optional(v.id("teams")),
    // Every team the caller belongs to, each row labelled with its team.
    allTeams: v.optional(v.boolean()),
    mineOnly: v.optional(v.boolean()),
    since: v.optional(v.number()),
    sort: v.optional(v.union(v.literal("recent"), v.literal("relevance"))),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return [];
    }
    const user = await ctx.db.get(userId);
    if (!user) {
      return [];
    }

    const scope = await loadConversationSearchScope(ctx, userId, user, args);

    const searchTerm = args.query.trim();
    if (!searchTerm || searchTerm.length < 2) {
      return [];
    }

    const limit = args.limit ?? 20;
    const userOnly = args.userOnly ?? false;
    const parsed = parseSessionQuery(searchTerm);
    if (parsed.errors.length > 0) {
      return { results: [], totalMatches: 0, totalSessions: 0, error: parsed.errors.join("\n") };
    }
    // Operators narrow first; the range picker is the same window as after:.
    const operatorRun = parsed.hasFilters
      ? await searchByOperators(
          ctx,
          { ...parsed, after: Math.max(parsed.after ?? 0, args.since ?? 0) || undefined },
          // Operators read what a session did (files, commits, its text), so
          // they only reach sessions whose content the viewer may read.
          { viewerId: userId, users: usersViewerFirst(scope.userById, userId), contentVisible: scope.contentVisible, teamIds: scope.teamIds },
          { userOnly },
        )
      : null;
    if (operatorRun && "error" in operatorRun) {
      return { results: [], totalMatches: 0, totalSessions: 0, error: operatorRun.error };
    }
    const terms = operatorRun ? operatorRun.terms : parseSearchTerms(searchTerm);
    const { pool: searchResults, tier: contentTier } = operatorRun
      ? { pool: [] as SearchPoolMessage[], tier: operatorRun.tier }
      : await fetchMessageSearchPool(ctx, terms, {
          userId,
          teamIds: scope.teamIds,
        });
    const matchedAt = new Map(operatorRun?.hits.map((h) => [h.conv._id.toString(), h.matchedAt]));

    // Which conversations qualify, as cast search decides it: a short query
    // needs every word, a longer one at least half, so a sentence degrades to
    // its best matches instead of to nothing. Quoted phrases stay required.
    const ranked = rankConversationsByCoverage(groupMessagesByConversation(searchResults, terms, userOnly), terms);

    // Hydrate conversation docs for message matches in parallel (was a serial
    // await-in-loop, the dominant source of latency on common queries).
    const matchConvs = await Promise.all(ranked.map(({ messages }) => ctx.db.get(messages[0].conversation_id)));
    const candidates: SearchCandidate[] = [];
    const seen = new Set<string>();
    ranked.forEach((r, i) => {
      const conv = matchConvs[i];
      // A message match is the session's content: only where it may show.
      if (!conv || !scope.contentVisible(conv)) return;
      seen.add(r.convId);
      candidates.push(searchCandidate(conv, r, terms));
    });
    // A session only its title or summaries matched has no message rows.
    if (!userOnly && !operatorRun) {
      for (const [convId, hit] of await fetchTitleFieldHits(ctx, terms, (c) => searchableAs(scope, c))) {
        if (!seen.has(convId)) candidates.push(hit);
      }
    }
    for (const hit of operatorRun?.hits ?? []) {
      candidates.push({ ...hit, workers: 0 });
    }

    // Visibility filter is synchronous (no DB): drop non-visible candidates
    // first, then fold workers into the sessions that ran them.
    const visible = await foldWorkersUnderParents(ctx, candidates.filter(({ conv }) => scope.isVisible(conv)), terms, scope.isVisible);

    // Time-range filter applies before totals so the counts reflect what's
    // actually browsable under the current filters.
    const scored = args.since
      ? visible.filter((c) => c.conv.updated_at >= args.since!)
      : visible;

    if (args.sort === "relevance") {
      scored.sort((a, b) =>
        b.relevance - a.relevance ||
        b.messages.length - a.messages.length ||
        b.conv.updated_at - a.conv.updated_at);
    } else {
      // Newest first within a relevance tier: a near tie goes to the recent
      // session, a clear win does not. An operator match is as recent as the
      // change that matched it.
      const at = (c: SearchCandidate) => matchedAt.get(c.conv._id.toString()) ?? c.conv.updated_at;
      scored.sort((a, b) => relevanceTier(b.relevance) - relevanceTier(a.relevance) || at(b) - at(a));
    }

    const results: Array<{
      conversationId: string;
      title: string;
      matchCount: number;
      matches: Array<{
        messageId: string;
        content: string;
        role: string;
        timestamp: number;
      }>;
      updatedAt: number;
      authorName: string;
      authorAvatar: string | null;
      isOwn: boolean;
      messageCount: number;
      relevance: number;
      // What the session began as and was called before, when that answers the
      // query and the current title may not (searchCore.originMatch).
      origin?: { started_as?: string; earlier_titles?: string[] };
      // Worker sessions that matched and are folded into this row.
      workerCount: number;
      titleMatch: boolean;
      projectPath: string | null;
      agentType: string | null;
      // The workspace the session belongs to (team:<id> or user:<id>), and its
      // team's name when the search spans every team.
      workspace: string;
      teamName?: string;
      // Who the row is (docs/architecture/session-characters.md S1), so a
      // search result wears the same face as its inbox card.
      identity: Awaited<ReturnType<typeof identityFieldsOf>>;
    }> = [];
    const totalMatches = scored.reduce((sum, c) => sum + c.messages.length, 0);
    const totalSessions = scored.length;
    const top = scored.slice(0, limit);

    const firstMsgByConv = await resolveFirstMessageTitles(ctx, top.map((c) => c.conv).filter(scope.contentVisible));

    for (const candidate of top) {
      const { conv } = candidate;
      const messages = scope.contentVisible(conv) ? candidate.messages : [];
      const isOwn = conv.user_id.toString() === userId.toString();
      const conversationUser = scope.userById.get(conv.user_id.toString());
      const firstUserMessage = firstMsgByConv.get(conv._id.toString()) || "";

      const title = conv.title
        || firstUserMessage
        || (conv.slug ? formatSlugAsTitle(conv.slug) : null)
        || "New Session";

      results.push({
        conversationId: conv._id,
        title,
        matchCount: messages.length,
        matches: searchSnippets({ ...candidate, messages }, terms).map(({ message, content }) => ({
          messageId: message._id,
          content,
          role: message.role,
          timestamp: message.timestamp,
        })),
        updatedAt: conv.updated_at,
        authorName: conversationUser?.name || "Unknown",
        authorAvatar: (conversationUser as any)?.image || (conversationUser as any)?.github_avatar_url || null,
        isOwn,
        messageCount: conv.message_count || 0,
        relevance: candidate.relevance,
        origin: originMatch(searchableAs(scope, conv), terms),
        workerCount: candidate.workers,
        titleMatch: messages.length === 0 && terms.all.length > 0,
        projectPath: conv.project_path || null,
        agentType: conv.agent_type || null,
        workspace: scope.workspaceOf(conv),
        ...(scope.teamNameOf(conv) ? { teamName: scope.teamNameOf(conv) } : {}),
        identity: await identityFieldsOf(conv, (id: any) => ctx.db.get(id)),
      });
    }

    return {
      results,
      totalMatches,
      totalSessions,
      // Which pool served content matches ("recent" mirror vs "deep" full
      // index) and the mirror's coverage, so UI copy about time filters
      // beyond the window stays truthful (see searchMirror.ts).
      contentTier,
      contentWindowDays: CONTENT_WINDOW_DAYS,
      // Operator walks that stopped at a budget: the rows are the newest part
      // of the answer, and each line says how to reach the rest.
      truncated: operatorRun?.truncated ?? [],
    };
  },
});

// The cheap, reliable half of global search: only the conversation-level
// search indexes (title/subtitle/idle_summary), never the messages full-text
// index. Common tokens can blow the read budget on the message search (see
// the fetchMessageSearchPool NOTE) and kill searchConversations wholesale —
// clients call this alongside it, render these rows immediately, and merge in
// message matches if/when the full search returns (dedup by conversationId,
// message rows win). Result rows are shaped exactly like searchConversations
// results so the merge is a plain concat. userOnly callers skip this query:
// title matches aren't user-authored messages.
export const searchConversationTitles = query({
  args: {
    query: v.string(),
    limit: v.optional(v.number()),
    activeTeamId: v.optional(v.id("teams")),
    allTeams: v.optional(v.boolean()),
    mineOnly: v.optional(v.boolean()),
    since: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const empty = { results: [], totalMatches: 0, totalSessions: 0 };
    const userId = await getAuthUserId(ctx);
    if (!userId) return empty;
    const user = await ctx.db.get(userId);
    if (!user) return empty;

    const searchTerm = args.query.trim();
    if (!searchTerm || searchTerm.length < 2) return empty;
    // Title hits cannot honor file:/pr:/... operators; searchConversations
    // answers an operator query on its own.
    if (parseSessionQuery(searchTerm).hasFilters) return empty;

    const terms = parseSearchTerms(searchTerm);
    if (terms.all.length === 0) return empty;
    const scope = await loadConversationSearchScope(ctx, userId, user, args);
    const hits = await fetchTitleFieldHits(ctx, terms, (c) => searchableAs(scope, c));

    const visible = [...hits.values()].filter(({ conv }) => scope.isVisible(conv));
    const scoped = args.since
      ? visible.filter(({ conv }) => conv.updated_at >= args.since!)
      : visible;
    scoped.sort((a, b) => relevanceTier(b.relevance) - relevanceTier(a.relevance) || b.conv.updated_at - a.conv.updated_at);
    const top = scoped.slice(0, args.limit ?? 20);
    const firstMsgByConv = await resolveFirstMessageTitles(ctx, top.map(({ conv }) => conv).filter(scope.contentVisible));

    const results = await Promise.all(top.map(async ({ conv, relevance }) => {
      const conversationUser = scope.userById.get(conv.user_id.toString());
      const title = conv.title
        || firstMsgByConv.get(conv._id.toString())
        || (conv.slug ? formatSlugAsTitle(conv.slug) : null)
        || "New Session";
      return {
        conversationId: conv._id as string,
        title,
        matchCount: 0,
        matches: [] as Array<{
          messageId: string;
          content: string;
          role: string;
          timestamp: number;
        }>,
        updatedAt: conv.updated_at,
        authorName: conversationUser?.name || "Unknown",
        authorAvatar: (conversationUser as any)?.image || (conversationUser as any)?.github_avatar_url || null,
        isOwn: conv.user_id.toString() === userId.toString(),
        messageCount: conv.message_count || 0,
        relevance,
        origin: originMatch(conv, terms),
        workerCount: 0,
        titleMatch: true,
        projectPath: conv.project_path || null,
        agentType: conv.agent_type || null,
        workspace: scope.workspaceOf(conv),
        ...(scope.teamNameOf(conv) ? { teamName: scope.teamNameOf(conv) } : {}),
        identity: await identityFieldsOf(conv, (id: any) => ctx.db.get(id)),
      };
    }));

    return { results, totalMatches: 0, totalSessions: results.length };
  },
});

export const updateSlug = mutation({
  args: {
    conversation_id: v.id("conversations"),
    slug: v.string(),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      throw new Error("Unauthorized");
    }
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }
    if (conversation.user_id.toString() !== authUserId.toString()) {
      throw new Error("Unauthorized: can only update your own conversations");
    }
    await ctx.db.patch(args.conversation_id, {
      slug: args.slug,
    });
  },
});

export const setPrivacy = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.id("conversations"),
    is_private: v.boolean(),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Unauthorized: must be logged in");
    }
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }
    const isOwner = conversation.user_id.toString() === authUserId.toString();
    if (!isOwner) {
      throw new Error("Unauthorized: can only change privacy of your own conversations");
    }

    // Sharing must guarantee a team_id (buildShareUpdate); locking forces the
    // private visibility marker. Never let is_private:false and team_id diverge.
    await refuseHidingTeamSession(ctx, conversation._id, { is_private: args.is_private });
    const updates = args.is_private
      ? PRIVATE_LOCK
      : await buildShareUpdate(ctx, conversation, authUserId);

    // Patches the conversation AND rewrites linked work items' stored access
    // key (tasks/plans/docs follow the session's visibility).
    await patchConversationVisibility(ctx, conversation, updates);
    // Access inputs changed without a comment write: move the comment view
    // head so viewers who regain access can re-materialize (matrix SRV-02).
    await advanceCommentsAccessRevision(ctx, conversation);
  },
});

export const setTeamVisibility = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.id("conversations"),
    team_visibility: v.union(v.literal("summary"), v.literal("full"), v.null()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Unauthorized: must be logged in");
    }
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }
    const isOwner = conversation.user_id.toString() === authUserId.toString();
    if (!isOwner) {
      throw new Error("Unauthorized: can only change visibility of your own conversations");
    }

    await refuseHidingTeamSession(ctx, conversation._id, { team_visibility: args.team_visibility });
    // Setting any team visibility shares the conversation, so guarantee a
    // team_id alongside it (else it's shared-with-nobody).
    const updates = await buildShareUpdate(ctx, conversation, authUserId);
    await patchConversationVisibility(ctx, conversation, {
      ...updates,
      team_visibility: args.team_visibility ?? undefined,
    });
    await advanceCommentsAccessRevision(ctx, conversation);
  },
});

export const setPrivacyBySessionId = mutation({
  args: {
    session_id: v.string(),
    is_private: v.boolean(),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    const conversation = await findConversationByAnyRef(ctx, args.session_id, authUserId);

    if (!conversation) {
      throw new Error(`Conversation not found: ${args.session_id}`);
    }

    // Same contract as setPrivacy: sharing must guarantee a team_id
    // (buildShareUpdate), locking forces the private visibility marker. A raw
    // is_private flip here was the one share path that skipped buildShareUpdate
    // and could mint a "shared with nobody" row (non-private, teamless).
    await refuseHidingTeamSession(ctx, conversation._id, { is_private: args.is_private });
    const updates = args.is_private
      ? PRIVATE_LOCK
      : await buildShareUpdate(ctx, conversation, authUserId);
    await patchConversationVisibility(ctx, conversation, updates);
    await advanceCommentsAccessRevision(ctx, conversation);

    if (args.api_token) await touchDaemonLastSeen(ctx, authUserId);
  },
});

export const makeAllPrivate = mutation({
  args: {},
  handler: async (ctx) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      throw new Error("Unauthorized: must be logged in");
    }

    const conversations = await ctx.db
      .query("conversations")
      .withIndex("by_user_id", (q) => q.eq("user_id", authUserId))
      .filter((q) => q.neq(q.field("is_private"), true))
      .collect();

    let updated = 0;
    for (const conv of conversations) {
      await patchConversationVisibility(ctx, conv, PRIVATE_LOCK);
      updated++;
    }

    return { updated, total: conversations.length };
  },
});


export const backfillShortIds = internalMutation({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const batchSize = args.limit ?? 100;
    // Use cursor-based pagination to avoid full table scan
    const result = await ctx.db
      .query("conversations")
      .paginate({ cursor: args.cursor ?? null, numItems: batchSize });

    let updated = 0;
    for (const conv of result.page) {
      if (!conv.short_id) {
        await ctx.db.patch(conv._id, {
          short_id: conv._id.toString().slice(0, 7),
        });
        updated++;
      }
    }

    return {
      updated,
      cursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

// A conversation's team_id is also the input to the stored workspace ACCESS key
// of every task, doc and plan linked to it, so both backfills below stamp it
// through patchConversationVisibility. That propagation reads the owner's work
// items once per conversation, so a batch that rewrites many conversations can
// exceed a transaction's read limit — each call stops after this many rewrites
// and asks to be re-run. A re-run is free: a stamped row now carries team_id
// and is skipped (ct-49655).
const RESCOPE_BATCH = 10;

export const backfillTeamIds = internalMutation({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const batchSize = args.limit ?? 100;

    // Get all users with team_id or active_team_id to build a lookup map
    const allUsers = await ctx.db
      .query("users")
      .collect();

    const userTeamMap = new Map<string, Id<"teams">>();
    for (const user of allUsers) {
      const teamId = (user as any).active_team_id || user.team_id;
      if (teamId) {
        userTeamMap.set(user._id.toString(), teamId);
      }
    }

    // Paginate through conversations missing team_id
    const result = await ctx.db
      .query("conversations")
      .paginate({ cursor: args.cursor ?? null, numItems: batchSize });

    let updated = 0;
    let rescoped = 0;
    for (const conv of result.page) {
      if (conv.team_id) continue;
      const userTeamId = userTeamMap.get(conv.user_id.toString());
      if (userTeamId) {
        // Why: stamping team_id also decides the stored workspace ACCESS key of
        // every task, doc and plan linked to this conversation. A raw
        // ctx.db.patch leaves them on the old key, so a now team-visible session
        // keeps work items nobody on the team can read (ct-49655).
        rescoped += await patchConversationVisibility(ctx, conv, { team_id: userTeamId });
        updated++;
        if (updated >= RESCOPE_BATCH) break;
      }
    }

    // Capped mid-page: hand back the SAME cursor so the re-run finishes the page.
    const capped = updated >= RESCOPE_BATCH;
    return {
      updated,
      rescoped,
      cursor: capped ? args.cursor ?? null : result.continueCursor,
      isDone: capped ? false : result.isDone,
    };
  },
});


export const backfillUserTeamIds = internalMutation({
  args: { userId: v.string(), teamId: v.string() },
  handler: async (ctx, args) => {
    const userId = args.userId as any;
    const teamId = args.teamId as any;
    let updated = 0;
    let alreadyHad = 0;
    let rescoped = 0;
    let cursor: string | null = null;
    do {
      const result = await ctx.db
        .query("conversations")
        .withIndex("by_user_updated", (q) => q.eq("user_id", userId))
        .paginate({ cursor: cursor ?? null, numItems: 100 });
      for (const conv of result.page) {
        if (conv.team_id) {
          alreadyHad++;
          continue;
        }
        // Why: same as backfillTeamIds — the chokepoint patches the row and
        // rewrites the workspace key of every linked work item (ct-49655).
        rescoped += await patchConversationVisibility(ctx, conv, { team_id: teamId }, userId);
        updated++;
        if (updated >= RESCOPE_BATCH) break;
      }
      cursor = result.continueCursor;
      if (result.isDone || updated >= RESCOPE_BATCH) break;
    } while (true);
    return { updated, alreadyHad, rescoped, isDone: updated < RESCOPE_BATCH };
  },
});

export const getConversationBySessionId = query({
  args: {
    session_id: v.string(),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      return null;
    }

    const conversation = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q) => q.eq("session_id", args.session_id))
      .filter((q) => q.eq(q.field("user_id"), authUserId))
      .first();

    return conversation ? { _id: conversation._id } : null;
  },
});

// Single resolver for /conversation/[id] links.
// Accepts any string: Convex document _id, session_id, or UUID.
// Returns the access level and resolved Convex _id so the frontend
// doesn't need to guess which ID format was used.
// The lookup behind /conversation/<id>: accepts a full Convex id, a Claude
// session UUID, a tombstoned (restored) id, or a 7-char short id — the form
// entity pills fall back to before webGet resolves, and the form `cast link`
// mints. Exported for tests.
export async function resolveConversationForViewer(
  ctx: any,
  id: string,
  authUserId: Id<"users"> | null,
  presentedShareToken?: string | null,
): Promise<{ access_level: "not_found" | "denied" | "owner" | "team" | "shared"; conversation_id: string | null }> {
  let conversation = null;

  // Try as Convex document ID
  const convId = ctx.db.normalizeId("conversations", id);
  if (convId) {
    conversation = await ctx.db.get(convId);
  }

  // Try as session_id
  if (!conversation) {
    conversation = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q: any) => q.eq("session_id", id))
      .first();
  }

  // Tombstone forwarding: a kill/restart that restored a deleted
  // conversation stamped its replacement with the dead id — heal stale
  // links/cards by resolving to the replacement (newest if ever several).
  if (!conversation) {
    const restored = await ctx.db
      .query("conversations")
      .withIndex("by_restored_from", (q: any) => q.eq("restored_from_conversation_id", id))
      .collect();
    conversation = restored.reduce(
      (a: any, b: any) => ((b.updated_at ?? 0) > (a?.updated_at ?? 0) ? b : a),
      null,
    );
  }

  // Short id: ranked resolution (own > accessible > newest) because short ids
  // collide across users. The predicate mirrors the final access check so a
  // colliding inaccessible row can't shadow an accessible one; when nothing is
  // accessible the resolver still returns a candidate, so the caller reports
  // "denied" rather than "not_found".
  if (!conversation && !convId) {
    conversation = await resolveConversationRefRanked(
      ctx,
      id.toLowerCase(),
      authUserId ?? "",
      async (c) => (await checkConversationAccess(ctx, authUserId, c, presentedShareToken)) !== "denied",
    );
  }

  if (!conversation) {
    return { access_level: "not_found" as const, conversation_id: null };
  }

  const accessLevel = await checkConversationAccess(ctx, authUserId, conversation, presentedShareToken);

  if (accessLevel === "denied") {
    return { access_level: "denied" as const, conversation_id: null };
  }

  return {
    access_level: accessLevel,
    conversation_id: conversation._id.toString(),
  };
}

export const resolveConversation = query({
  args: { id: v.string(), share_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    return resolveConversationForViewer(ctx, args.id, authUserId, args.share_token);
  },
});

// A lookup: it answers with the session's address and changes nothing.
export const getSessionLinks = mutation({
  args: {
    session_id: v.string(),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      return { error: "Unauthorized" };
    }

    const conversation = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q) => q.eq("session_id", args.session_id))
      .filter((q) => q.eq(q.field("user_id"), authUserId))
      .first();

    if (!conversation) {
      return { error: "Session not found" };
    }

    return {
      conversation_id: conversation._id,
      title: conversation.title,
      slug: conversation.slug,
      started_at: conversation.started_at,
      // Can the session's team read it? The session trailer hook adds a
      // Codecast-Session link to commits only when it can (sessionTrailer.ts),
      // by the same rule commit ingest uses to trust that link.
      team_visible: await isConversationTeamVisible(ctx, conversation),
    };
  },
});

// What a hit's session did, for the line under its title: commits it made and
// tool calls that failed (session_tallies, kept at message write), and pull
// requests it is linked to (the small link rows, never the pull request rows,
// which carry patches). Absent when none, so the line stays short.
async function searchRowFacts(
  ctx: QueryCtx,
  conv: Doc<"conversations">,
  canSeeTeam: (teamId: Id<"teams">) => Promise<boolean>,
): Promise<{ commits?: number; prs?: number[]; prs_capped?: boolean; failed_tools?: number }> {
  const prs = await linkedPullRequestNumbers(ctx, conv._id, canSeeTeam);
  const tallies = conv.session_tallies;
  return {
    ...(tallies?.commits ? { commits: tallies.commits } : {}),
    ...(prs.numbers.length ? { prs: prs.numbers } : {}),
    ...(prs.capped ? { prs_capped: true } : {}),
    ...(tallies?.failed_tools ? { failed_tools: tallies.failed_tools } : {}),
  };
}

export const searchForCLI = query({
  args: {
    api_token: v.string(),
    query: v.string(),
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
    start_time: v.optional(v.number()),
    end_time: v.optional(v.number()),
    context_before: v.optional(v.number()),
    context_after: v.optional(v.number()),
    project_path: v.optional(v.string()),
    user_only: v.optional(v.boolean()),
    team_id: v.optional(v.id("teams")),
    member_name: v.optional(v.string()),
    mine_only: v.optional(v.boolean()),
    label: v.optional(v.string()),
    titles_only: v.optional(v.boolean()),
    // `cast search -g`: every team the caller belongs to, rows labelled by team.
    all_teams: v.optional(v.boolean()),
    // The calling session (see resolveSearchSelf). It and its workers are
    // left out of the results unless include_self is set.
    self_conversation_id: v.optional(v.string()),
    self_session_id: v.optional(v.string()),
    include_self: v.optional(v.boolean()),
    // An agent is asking (the request names its session): a session started without memory is left out (lib/noMemory.ts).
    agent_read: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      return { error: "Unauthorized" };
    }
    const user = await ctx.db.get(authUserId);
    if (!user) {
      return { error: "User not found" };
    }

    let labelConvIds: Set<string> | null = null;
    if (args.label) {
      const resolved = await resolveLabelConvIds(ctx, authUserId, args.label);
      if ("error" in resolved) return { error: resolved.error };
      labelConvIds = resolved.convIds;
    }

    const scope = await resolveReadScope(ctx, authUserId, user, {
      teamId: args.team_id,
      projectPath: args.project_path,
      allTeams: args.all_teams,
    });
    if ("error" in scope) return { error: scope.error };
    const { teamUsers, teamIds: effectiveTeamIds, ownTeamId: resolvedTeamId } = scope;
    const teamUserMap = scope.userById;
    // A pull request is readable by its team's members (canAccessPullRequest),
    // whichever team this read is scoped to.
    const teamMemberCache = new Map<string, boolean>();
    const canSeeTeam = async (teamId: Id<"teams">) => {
      const key = String(teamId);
      if (!teamMemberCache.has(key)) teamMemberCache.set(key, await isTeamMember(ctx, authUserId, teamId));
      return teamMemberCache.get(key)!;
    };
    const effectiveTeamIdSet = new Set(effectiveTeamIds.map(id => id.toString()));

    const namer = personNamer(ctx, authUserId);
    let filterUserId: string | null = null;
    if (args.mine_only) {
      filterUserId = authUserId.toString();
    } else if (args.member_name) {
      const memberNameLower = args.member_name.toLowerCase();
      const matchingMember = await findMemberByName(namer, teamUsers, memberNameLower);
      if (!matchingMember) {
        return { error: `No team member found matching "${args.member_name}"` };
      }
      filterUserId = matchingMember._id.toString();
    }

    const searchTerm = args.query.trim();
    if (!searchTerm || searchTerm.length < 2) {
      return { error: "Query must be at least 2 characters" };
    }

    const limit = args.limit ?? 10;
    const offset = args.offset ?? 0;
    const startTime = args.start_time;
    const endTime = args.end_time ?? Date.now();
    const contextBefore = args.context_before ?? 0;
    const contextAfter = args.context_after ?? 0;
    const projectPath = args.project_path;
    const userOnly = args.user_only ?? false;
    const parsed = parseSessionQuery(searchTerm);
    if (parsed.errors.length > 0) {
      return { error: parsed.errors.join("\n") };
    }
    let terms = parseSearchTerms(searchTerm);

    // Who this caller may search at all: their own sessions, and teammates'
    // sessions the team feed shows them.
    const isVisibleConv = (conv: any): boolean => {
      if (!scope.isVisible(conv) || (args.agent_read && leavesNoMemory(conv))) return false;
      const isOwn = conv.user_id.toString() === authUserId.toString();
      if (isOwn && resolvedTeamId) {
        // Own sessions: filter by team when team is resolved from directory
        const convTeamId = (conv.team_id ?? conv.active_team_id)?.toString();
        if (!convTeamId || !effectiveTeamIdSet.has(convTeamId)) return false;
      }
      return true;
    };

    // Shared by the message-match path and the titles_only path: every filter
    // that decides whether a conversation is in scope for this caller.
    const isEligibleConv = (conv: any): boolean => {
      if (!isVisibleConv(conv)) return false;

      // Filter by specific member (or self via --mine)
      if (filterUserId && conv.user_id.toString() !== filterUserId) return false;

      // Filter to sessions the caller filed under the given label —
      // project-bounded by default (the CLI passes cwd unless -g).
      if (labelConvIds) {
        if (!labelConvIds.has(conv._id.toString())) return false;
        if (projectPath && !(projectOverlaps(projectPath, conv.project_path) || projectOverlaps(projectPath, conv.git_root))) return false;
      }

      if (startTime && conv.updated_at < startTime) return false;
      if (endTime && conv.updated_at > endTime) return false;
      return true;
    };

    // Every row carries the same liveness fields as a feed card, and ties below
    // relevance break toward sessions an agent can still reach cheaply: a
    // killed or long-quiet session keeps its seat in the results (its history
    // is worth reading) but sorts below a recent one.
    const now = Date.now();
    const classifier = cliSessionClassifier(ctx, now);
    const convRank = (conv: any) => recencyRankOf(conv, now);
    const byRankThenRecency = (a: any, b: any) => convRank(a) - convRank(b) || b.updated_at - a.updated_at;

    // The calling session and its workers leave the results unless asked for;
    // the reply names what it left out, so an empty page never reads as "no
    // prior work" when the only matches were the caller's own.
    const selfId = args.include_self
      ? null
      : await resolveSearchSelf(ctx, authUserId, { conversation_id: args.self_conversation_id, session_id: args.self_session_id });
    const inSelfFamily = selfId ? selfFamilyTest(ctx, selfId) : null;
    const excludedSelf = new Set<string>();
    const withoutSelf = async <T>(rows: T[], convOf: (row: T) => Doc<"conversations">): Promise<T[]> => {
      if (!inSelfFamily) return rows;
      const keep = await Promise.all(rows.map(async (row) => {
        const conv = convOf(row);
        if (!(await inSelfFamily(conv))) return true;
        excludedSelf.add(conv._id.toString());
        return false;
      }));
      return rows.filter((_, i) => keep[i]);
    };
    const selfReport = async () => {
      if (!selfId || excludedSelf.size === 0) return {};
      const self = await ctx.db.get(selfId);
      return { excluded_self: { id: self?.short_id || selfId.toString().slice(0, 7), sessions: excludedSelf.size } };
    };

    // One row shape for every path: what the session is, where it works,
    // whether it is live, and what it did (searchRowFacts).
    const deviceLabels = new Map<string, string | undefined>();
    const machineOf = async (conv: Doc<"conversations">) => {
      const devId = (conv as any).owner_device_id as string | undefined;
      if (!devId) return undefined;
      const devKey = `${conv.user_id.toString()}:${devId}`;
      if (!deviceLabels.has(devKey)) {
        const device = await ctx.db
          .query("devices")
          .withIndex("by_user_device", (q: any) => q.eq("user_id", conv.user_id).eq("device_id", devId))
          .first();
        deviceLabels.set(devKey, device?.label);
      }
      return deviceLabels.get(devKey);
    };
    type SearchRowMatch = { line: number; message_id?: Id<"messages">; role: string; content: string; timestamp: string; tool_calls_count?: number; tool_results_count?: number };
    const rowOf = async (
      conv: Doc<"conversations">,
      title: string,
      hit: { relevance: number; coverage: number; workers?: number; matches?: SearchRowMatch[]; title_match?: boolean },
    ) => {
      const isOwnConv = conv.user_id.toString() === authUserId.toString();
      const owner = teamUserMap.get(conv.user_id.toString()) || (isOwnConv ? user : null);
      const machine = await machineOf(conv);
      const base = {
        id: conv.short_id || conv._id.toString().slice(0, 7),
        // The ref that reaches the row, as the feed's rows carry: agents copy a
        // hit's id into `cast send`, and a shared short id sent jx7fqs8's
        // heads-up for the Desk lead (jx74a65t) to an old subagent (jx74a653).
        short_id: await distinctShortRef(ctx, conv),
        title,
        project_path: conv.project_path || null,
        updated_at: new Date(conv.updated_at).toISOString(),
        message_count: conv.message_count || 0,
        relevance: hit.relevance,
        coverage: hit.coverage,
        // What the session began as and was called before, when that answers
        // the query and the current title may not (searchCore.originMatch).
        origin: originMatch(searchableAs(scope, conv), terms),
        // Worker sessions that matched and are folded into this row.
        ...(hit.workers ? { workers: hit.workers } : {}),
        user: !isOwnConv && owner ? { name: emailHidden(owner) ? await namer.name(owner) : owner.name || null, email: await namer.address(owner) } : undefined,
        ...(scope.contentVisible(conv) && conv.recent_files && conv.recent_files.length > 0 ? { recent_files: conv.recent_files } : {}),
        ...((conv as any).worktree_name &&
        (conv as any).worktree_status !== "merged" &&
        (conv as any).worktree_status !== "archived"
          ? { worktree: (conv as any).worktree_name as string }
          : {}),
        ...(machine ? { machine } : {}),
        ...(await classifier.rowFields(conv)),
        // What a session did is its content: only where content may show.
        ...(scope.contentVisible(conv) ? await searchRowFacts(ctx, conv, canSeeTeam) : {}),
        matches: hit.matches ?? [],
        context: [] as Array<{ line: number; role: string; content: string }>,
        ...(hit.title_match ? { title_match: true } : {}),
        ...scopeLabels(scope, conv),
      };
      const row: typeof base & { missing_terms?: string[] } = base;
      rowConvIds.set(row, conv._id.toString());
      return row;
    };
    const rowConvIds = new WeakMap<object, string>();
    const titleOf = (conv: Doc<"conversations">, firstMessages: Map<string, string>) =>
      conv.title
      || firstMessages.get(conv._id.toString())
      || (conv.slug ? formatSlugAsTitle(conv.slug) : null)
      || "New Session";

    // titles_only: the reliable half of search — only the conversation-table
    // indexes (title/subtitle/idle_summary), never the messages full-text
    // index, which blows the read budget on common tokens (see the
    // fetchMessageSearchPool NOTE). The CLI retries with this after a content
    // search dies, so agents get title/summary hits instead of a hard error.
    // Operators in the query (file:, commit:, pr:, ...) take the operator
    // path, and the flags become the operators they are sugar for: --label is
    // label:, -s/-e are after:/before:, --mine and -m are author:.
    let operatorHits: OperatorHit[] | null = null;
    let operatorTruncated: string[] = [];
    if (parsed.hasFilters) {
      const operatorQuery: SessionQuery = {
        ...parsed,
        labels: [...parsed.labels, ...(args.label ? [args.label] : [])],
        authors: [...parsed.authors, ...(args.mine_only ? ["me"] : args.member_name ? [args.member_name] : [])],
        after: args.start_time !== undefined ? Math.max(parsed.after ?? 0, args.start_time) : parsed.after,
        before: args.end_time !== undefined ? Math.min(parsed.before ?? Infinity, args.end_time) : parsed.before,
      };
      const operatorRun = await searchByOperators(
        ctx,
        operatorQuery,
        {
          viewerId: authUserId,
          users: [user, ...teamUsers.filter((u) => u._id !== authUserId)],
          // Labels stay bounded to this project, as they are for --label.
          // Operators read what a session did: content-visible sessions only.
          contentVisible: (conv) =>
            isVisibleConv(conv) && scope.contentVisible(conv) &&
            (operatorQuery.labels.length === 0 || !projectPath ||
              projectOverlaps(projectPath, conv.project_path) || projectOverlaps(projectPath, conv.git_root)),
          teamIds: effectiveTeamIds,
        },
        // A titles_only retry means the shared message pool blew the budget;
        // the per-session lookups still run.
        { userOnly, skipPool: args.titles_only },
      );
      if ("error" in operatorRun) return { error: operatorRun.error };
      terms = operatorRun.terms;
      operatorHits = await withoutSelf(operatorRun.hits, (hit) => hit.conv);
      operatorTruncated = operatorRun.truncated;
    }

    if (args.titles_only && !operatorHits) {
      const hits = await fetchTitleFieldHits(ctx, terms, (c) => searchableAs(scope, c));
      const tierOf = new Map([...hits.values()].map((h) => [h.conv._id.toString(), relevanceTier(h.relevance)]));
      const visibleConvs = (await withoutSelf([...hits.values()].map(({ conv }) => conv).filter(isEligibleConv), (conv) => conv))
        .sort((a, b) => tierOf.get(b._id.toString())! - tierOf.get(a._id.toString())! || byRankThenRecency(a, b));
      const page = visibleConvs.slice(offset, offset + limit);
      const firstMsgByConv = await resolveFirstMessageTitles(ctx, page.filter(scope.contentVisible));
      const conversations = await Promise.all(page.map((conv) => rowOf(conv, titleOf(conv, firstMsgByConv), {
        relevance: hits.get(conv._id.toString())?.relevance ?? 0,
        coverage: hits.get(conv._id.toString())?.coverage ?? 1,
        title_match: true,
      })));
      // Titles match on half a long query's words too. Messages were not
      // searched here, so no word is named as held nowhere.
      const partial = partialCoverage(visibleConvs.map((conv) => ({ missing: hits.get(conv._id.toString())?.missing ?? [] })), terms);
      if (partial) {
        partial.missing_everywhere = [];
        for (const row of conversations) {
          const missing = hits.get(rowConvIds.get(row) ?? "")?.missing;
          if (missing?.length) row.missing_terms = missing;
        }
      }
      return {
        total_matches: 0,
        conversations,
        search_scope: projectPath || "global",
        titles_only: true,
        ...(partial ? { partial } : {}),
        ...(await selfReport()),
      };
    }

    const { pool: searchResults, saturated: poolSaturated } = operatorHits
      ? { pool: [] as SearchPoolMessage[], saturated: false }
      : await fetchMessageSearchPool(ctx, terms, {
          userId: authUserId,
          teamIds: effectiveTeamIds,
        });

    // Best-coverage selection: full-coverage conversations first, then partial
    // matches for longer queries, so a natural-language task description degrades
    // to best-match instead of no-match. Quoted phrases stay required.
    const messageGroups = groupMessagesByConversation(searchResults, terms, userOnly);
    const rankedMatches = rankConversationsByCoverage(messageGroups, terms);

    // Of the words no result holds, the ones nothing searched holds either: a
    // session below the coverage bar can hold one in its messages, any session
    // in its title or summaries (which reach all time). A word stays named
    // only when every session found holding it is out of scope; past a
    // bounded check it is assumed held, so the claim is never made on a guess.
    const WORD_HOLDER_CHECKS = 25;
    const TITLE_LOOKUPS = 3;
    const SATURATED_GAP_LOOKUPS = 30;
    const GAP_PROBE_TAKE = 5;
    const wordsNoVisibleSessionHolds = async (words: string[]): Promise<string[]> => {
      const index = new Map(terms.words.map((w, i) => [w, i]));
      const holders = new Map<string, string[]>(words.map((w) => [w, []]));
      for (const [convId, messages] of messageGroups) {
        const evidence = emptyEvidence(terms);
        for (const m of messages) addEvidence(evidence, m.content, terms);
        for (const w of words) if (evidence.best[index.get(w)!] > 0) holders.get(w)!.push(convId);
      }
      // A holder counts when the caller may see it: its messages only when its
      // content is visible, its listed fields (searchableAs) otherwise.
      const visible = new Map<string, boolean>();
      const isVisibleHolder = async (convId: string, needsContent: boolean) => {
        const key = `${convId}:${needsContent}`;
        if (!visible.has(key)) {
          const id = ctx.db.normalizeId("conversations", convId);
          const conv = id ? await ctx.db.get(id) : null;
          visible.set(key, !!conv && isEligibleConv(conv) && (!needsContent || scope.contentVisible(conv)) &&
            !(inSelfFamily && (await inSelfFamily(conv))));
        }
        return visible.get(key)!;
      };
      const missing: string[] = [];
      let titleLookups = 0;
      for (const w of words) {
        const ids = holders.get(w)!;
        if (ids.length > WORD_HOLDER_CHECKS) continue;
        let held = false;
        for (const id of ids) if ((held = await isVisibleHolder(id, true))) break;
        if (held) continue;
        if (titleLookups++ >= TITLE_LOOKUPS) continue;
        const wordTerms = parseSearchTerms(w);
        const { rows, saturated } = await titleFieldRows(ctx, wordTerms.lookup);
        for (const conv of rows) {
          const fields = emptyEvidence(wordTerms);
          for (const field of searchFieldsOf(searchableAs(scope, conv))) addEvidence(fields, field, wordTerms);
          if (fields.best[0] > 0 && (held = await isVisibleHolder(conv._id.toString(), false))) break;
        }
        // A capped lookup that found no visible holder proves nothing.
        if (!held && !saturated) missing.push(w);
      }
      return missing;
    };

    const results: Array<Awaited<ReturnType<typeof rowOf>>> = [];

    let totalMatches = 0;

    // Hydrate candidate conversations in parallel (a serial await per candidate
    // was a major latency source), then apply the sync filters before any
    // further reads. Bounded to the best candidates — coverage order means the
    // tail is the weakest matches anyway. The label filter applies before the
    // bound: it's keyed by conversation id alone, and a small labeled set would
    // otherwise vanish whenever it falls outside the top candidates.
    const lci = labelConvIds;
    const rankedEligible = lci
      ? rankedMatches.filter((r) => lci.has(r.convId))
      : rankedMatches;
    // The caller's own family leaves inside the bound and the bound grows by
    // what it took, so a session whose workers hold the top candidates still
    // gets a page of other sessions; at most three bounds' worth of reads.
    const bound = Math.max(50, offset + limit * 3);
    const matched: SearchCandidate[] = [];
    let taken = 0;
    let want = bound;
    while (taken < want && taken < rankedEligible.length && taken < bound * 3) {
      const chunk = rankedEligible.slice(taken, Math.min(want, bound * 3));
      taken += chunk.length;
      const hydratedConvs = await Promise.all(chunk.map(({ messages }) => ctx.db.get(messages[0].conversation_id)));
      const round: SearchCandidate[] = [];
      chunk.forEach((r, i) => {
        const conv = hydratedConvs[i];
        if (!conv) return;
        // A message match is the session's content: only where it may show.
        if (!isEligibleConv(conv) || !scope.contentVisible(conv)) return;
        round.push(searchCandidate(conv, r, terms));
      });
      const kept = await withoutSelf(round, (c) => c.conv);
      matched.push(...kept);
      want += round.length - kept.length;
    }
    // Workers fold into the session that ran them, then relevance tier, then
    // recency rank (live and recent above long-quiet above killed), then the
    // better answer, then the newer session. The caller's family is already
    // out, so its words never pull its parent onto the page either.
    const eligible = await foldWorkersUnderParents(ctx, matched, terms, isEligibleConv);
    eligible.sort((a, b) =>
      relevanceTier(b.relevance) - relevanceTier(a.relevance) ||
      convRank(a.conv) - convRank(b.conv) ||
      b.relevance - a.relevance ||
      b.conv.updated_at - a.conv.updated_at);
    // Operator hits arrive ranked: coverage, then the newest matching change.
    if (operatorHits) eligible.push(...operatorHits.map((hit) => ({ ...hit, workers: 0 })));
    const page = eligible.slice(offset, offset + limit);

    const pageFirstMessages = await resolveFirstMessageTitles(ctx, page.map(({ conv }) => conv).filter(scope.contentVisible));

    for (const candidate of page) {
      const { conv, coverage, relevance, workers } = candidate;

      // Line numbers are the match's rank, not its place in the transcript:
      // exact ones would need every message, which hits read limits. The
      // message id opens the match in place (`cast read <id>#<message_id>`).
      const formattedMatches = searchSnippets({ ...candidate, messages: scope.contentVisible(conv) ? candidate.messages : [] }, terms).map(({ message: m, content }, idx) => ({
        line: idx + 1,
        message_id: m._id,
        role: m.role,
        content,
        timestamp: new Date(m.timestamp).toISOString(),
        tool_calls_count: m.tool_calls_count,
        tool_results_count: m.tool_results_count,
      }));
      totalMatches += formattedMatches.length;

      results.push(await rowOf(conv, titleOf(conv, pageFirstMessages), {
        relevance,
        coverage,
        workers,
        matches: formattedMatches,
      }));
    }

    // A dated window usually points at history the content mirror no longer
    // holds (it only covers the last CONTENT_WINDOW_DAYS days), so a windowed
    // search also sweeps the title/subtitle/summary indexes — those live on
    // the conversations table and reach all time. Title hits rank below every
    // content hit and only fill seats the content page left open.
    let windowTitleRows: typeof results = [];
    const windowTitleMissing = new Map<string, string[]>();
    const hasTimeWindow = !operatorHits && (args.start_time !== undefined || args.end_time !== undefined);
    if (hasTimeWindow) {
      const titleHits = await fetchTitleFieldHits(ctx, terms, (c) => searchableAs(scope, c));
      const contentIds = new Set(eligible.map(({ conv }) => conv._id.toString()));
      const titleConvs = (await withoutSelf([...titleHits.values()].map(({ conv }) => conv)
        .filter((c) => !contentIds.has(c._id.toString()))
        .filter(isEligibleConv), (conv) => conv))
        .sort(byRankThenRecency);
      // Content pages consume the offset first; title rows page through once
      // the content matches are exhausted.
      const titleOffset = Math.max(0, offset - eligible.length);
      const fill = Math.max(0, limit - page.length);
      const titlePage = titleConvs.slice(titleOffset, titleOffset + fill);
      const firstMsgByConv = await resolveFirstMessageTitles(ctx, titlePage.filter(scope.contentVisible));
      windowTitleRows = await Promise.all(titlePage.map((conv) =>
        rowOf(conv, titleOf(conv, firstMsgByConv), { relevance: 0, coverage: 0, title_match: true })));
      for (const conv of titleConvs) {
        windowTitleMissing.set(conv._id.toString(), missingWords(evidenceWithFields({ evidence: emptyEvidence(terms) }, searchFieldsOf(conv), terms), terms));
      }
    }

    // Coverage lets a long query match on half its words. When no result holds
    // them all, the reply says so before the rows, names the words nothing
    // holds, and each row names what it lacks.
    const missingById = new Map<string, string[]>([
      ...eligible.map((c) => [c.conv._id.toString(), c.missing] as [string, string[]]),
      ...windowTitleMissing,
    ]);
    let gapRows = [...missingById.values()];
    // Operator hits came from per-session lookups that are capped too.
    const gapsUnproven = poolSaturated || !!operatorHits;
    if (gapsUnproven && partialCoverage(gapRows.map((missing) => ({ missing })), terms)) {
      // A capped lookup left matches behind, so its gaps prove nothing. Each
      // page row's gaps are looked up in that session alone; the notice then
      // rests on those rows (and title rows, whose fields are whole), and a
      // gap that cannot be checked means no claim at all.
      gapRows = [...windowTitleMissing.values()];
      const tier = await messageSearchTier(ctx);
      let lookups = 0;
      let unknown = false;
      for (const candidate of page) {
        const id = candidate.conv._id.toString();
        const gaps = missingById.get(id) ?? [];
        // A row whose content the caller cannot see was matched on its listed
        // fields alone, which are whole: its gaps stand without a lookup.
        if (!scope.contentVisible(candidate.conv)) { gapRows.push(gaps); continue; }
        // A folded row speaks for its workers too, which one lookup cannot check.
        if (candidate.workers && gaps.length) { unknown = true; break; }
        const remaining: string[] = [];
        for (const w of gaps) {
          if (lookups++ >= SATURATED_GAP_LOOKUPS) { unknown = true; break; }
          const wordTerms = parseSearchTerms(w);
          const found = await tier.search(wordTerms.lookup, { conversation_id: candidate.conv._id }, GAP_PROBE_TAKE);
          // The same messages the search itself counts (-u: what the person wrote).
          const counted = userOnly ? found.filter((m) => m.role === "user") : found;
          if (counted.some((m) => contentMatchesAnyTerm(m.content || "", wordTerms))) continue;
          // A full probe may have stopped short of the match: unknown.
          if (found.length >= GAP_PROBE_TAKE) { unknown = true; break; }
          remaining.push(w);
        }
        if (unknown) break;
        missingById.set(id, remaining);
        gapRows.push(remaining);
      }
      if (unknown) gapRows = [[]];
    }
    const partial = partialCoverage(gapRows.map((missing) => ({ missing })), terms);
    if (partial && partial.missing_everywhere.length > 0) {
      // Operator hits were ranked inside searchByOperators, whose rejected
      // sessions are not at hand here, and a full lookup hides what it left
      // behind: name no word in either case rather than guess.
      partial.missing_everywhere = gapsUnproven ? [] : await wordsNoVisibleSessionHolds(partial.missing_everywhere);
    }
    if (partial) {
      for (const row of [...results, ...windowTitleRows]) {
        const missing = missingById.get(rowConvIds.get(row) ?? "");
        if (missing?.length) row.missing_terms = missing;
      }
    }

    const windowPredatesContent =
      args.start_time !== undefined && args.start_time < Date.now() - MIRROR_WINDOW_MS;
    return {
      total_matches: totalMatches,
      conversations: [...results, ...windowTitleRows].slice(0, limit),
      search_scope: projectPath || "global",
      // Tells the CLI to explain that content matches can't reach the
      // requested window, so title hits are the reliable signal there.
      ...(windowPredatesContent ? { content_window_days: CONTENT_WINDOW_DAYS } : {}),
      ...(operatorTruncated.length ? { truncated: operatorTruncated } : {}),
      ...(partial ? { partial } : {}),
      ...(await selfReport()),
    };
  },
});

// Reactive tail of a conversation's recent messages, for `cast sessions -w
// --messages` via ConvexClient.onUpdate (live push, no polling). Bounded take on
// by_conversation_timestamp so a new message re-runs cheaply and pushes the
// updated tail; the CLI dedupes by message_uuid. api_token authed; resolves a
// short or full conversation id; same access check as every CLI read (readableConversation).
export const conversationMessagesForCLI = query({
  args: {
    api_token: v.string(),
    conversation_id: v.string(),
    limit: v.optional(v.number()),
    full_content: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const access = await readableConversation(ctx, args.api_token, args.conversation_id);
    if ("error" in access) return { error: access.error };
    const { conv } = access;

    const limit = Math.min(Math.max(args.limit ?? 30, 1), 100);
    const recent = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id))
      .order("desc")
      .take(limit * 2 + 20);
    const tail = recent.filter(isNonEmptyMessage).slice(0, limit).reverse();
    const inputCap = args.full_content ? 100000 : 500;
    const resultCap = args.full_content ? 100000 : 1000;

    return {
      conversation: { id: conv._id, title: conv.title || "New Session", message_count: conv.message_count || 0 },
      messages: tail.map((m: any) => ({
        role: m.role,
        content: m.content || "",
        timestamp: new Date(m.timestamp).toISOString(),
        message_uuid: m.message_uuid || undefined,
        tool_calls: m.tool_calls?.map((tc: any) => ({ id: tc.id, name: tc.name, input: (tc.input || "").slice(0, inputCap) })),
        tool_results: m.tool_results?.map((tr: any) => ({ tool_use_id: tr.tool_use_id, content: (tr.content || "").slice(0, resultCap), is_error: tr.is_error })),
      })),
    };
  },
});

/** `cast diff`'s tree input: the changes a fold reads, with text, under a
 *  byte budget. `file_changes_truncated` names a tree missing files. */
async function foldChangesPayload(ctx: QueryCtx, conversationId: Id<"conversations">) {
  const { changes, truncated } = await listConversationFileChanges(ctx, conversationId);
  return { file_changes: changes, file_changes_truncated: truncated || undefined };
}

/** The conversation an API token names and may read, or the reason it may not. */
export async function readableConversation(ctx: QueryCtx, apiToken: string, ref: string) {
  const authUserId = await getAuthenticatedUserIdReadOnly(ctx, apiToken);
  if (!authUserId) return { error: "Unauthorized" as const };
  return readableConversationAs(ctx, authUserId, ref);
}

/** readableConversation for a caller already identified (a scheduled action
 *  acting for the person who asked): the same access rule, no token. */
export async function readableConversationAs(ctx: QueryCtx, authUserId: Id<"users">, ref: string) {
  const user = await ctx.db.get(authUserId);
  if (!user) return { error: "User not found" as const };
  const conv = await resolveConversationRef(ctx, ref, authUserId);
  if (!conv) return { error: "Conversation not found" as const };
  // Owners read their own conversations; team members read non-private ones.
  if (!(await canOwnerOrTeamAccess(ctx, authUserId, conv))) return { error: "Access denied" as const };
  return { conv, user };
}

/**
 * Stream a conversation's message rows from a resume point, so only one row
 * body is in the heap at a time, until READ_STEP_BYTES have been read or
 * `visit` returns true. Returns where the next step resumes, or undefined once
 * the last row is read.
 */
export async function streamMessageRows(
  ctx: QueryCtx,
  conversationId: Id<"conversations">,
  after: ScanCursor | undefined,
  order: "asc" | "desc",
  visit: (m: Doc<"messages">) => boolean | void,
): Promise<ScanCursor | undefined> {
  const from = after && (await scanResumePosition(ctx, conversationId, after));
  const asc = order === "asc";
  const range = (bound: (q: any) => any) =>
    ctx.db.query("messages").withIndex("by_conversation_timestamp", (q) => bound(q.eq("conversation_id", conversationId))).order(order);
  // by_conversation_timestamp orders by (timestamp, _creationTime): a resume
  // reads the rest of the cursor's timestamp from its creation time on, then
  // every later (or, newest first, earlier) timestamp.
  const segments = !from
    ? [range((q) => q)]
    : [
        range((q) => {
          const at = q.eq("timestamp", from.timestamp);
          return asc ? at.gte("_creationTime", from.creation_time) : at.lte("_creationTime", from.creation_time);
        }),
        range((q) => (asc ? q.gt("timestamp", from.timestamp) : q.lt("timestamp", from.timestamp))),
      ];
  let bytes = 0;
  let last: ScanPosition | undefined = from;
  let samePosition = after?.skip ?? 0;
  let toSkip = after?.skip ?? 0;
  for (const rows of segments) {
    for await (const m of rows) {
      const at: ScanPosition = { timestamp: m.timestamp, creation_time: m._creationTime };
      if (toSkip > 0 && from && comparePosition(at, from) === 0) {
        toSkip--;
        continue;
      }
      toSkip = 0;
      samePosition = last && comparePosition(at, last) === 0 ? samePosition + 1 : 1;
      last = at;
      bytes += approxMessageBytes(m as any);
      if (visit(m) === true || bytes >= READ_STEP_BYTES) return { ...at, skip: samePosition };
    }
  }
  return undefined;
}

/** The conversation among those sharing `ref`'s short id that holds
 *  `messageId`, when the caller can read it; otherwise `resolved` unchanged. */
async function conversationHoldingMessage(
  ctx: QueryCtx,
  userId: Id<"users">,
  ref: string,
  messageId: string,
  resolved: Doc<"conversations">,
): Promise<Doc<"conversations">> {
  const id = ctx.db.normalizeId("messages", messageId);
  const message = id ? await ctx.db.get(id) : null;
  if (!message || message.conversation_id === resolved._id) return resolved;
  const holder = (await otherShortIdMatches(ctx, ref, resolved)).find((c) => String(c._id) === String(message.conversation_id));
  if (!holder || !(await canOwnerOrTeamAccess(ctx, userId, holder))) return resolved;
  return holder as Doc<"conversations">;
}

/** The other conversations the caller can read that answer to the same short
 *  id, so `cast read` can say the one it opened may not be the one they meant
 *  and print the longer prefix that picks each. Absent when there are none. */
export async function sameShortIdPayload(
  ctx: QueryCtx,
  userId: Id<"users">,
  ref: string,
  conv: Doc<"conversations">,
): Promise<{ same_short_id?: Array<{ id: string; title: string; updated_at: string }> }> {
  const others = [];
  for (const other of await otherShortIdMatches(ctx, ref, conv)) {
    if (!(await canOwnerOrTeamAccess(ctx, userId, other))) continue;
    others.push({
      id: String(other._id),
      title: other.title || (other.slug ? formatSlugAsTitle(other.slug) : null) || "New Session",
      updated_at: new Date(other.updated_at).toISOString(),
    });
    if (others.length >= 5) break;
  }
  return others.length ? { same_short_id: others } : {};
}

/**
 * One scan step of a read: the ids of the non-empty messages after `after`,
 * oldest first, or newest first for a tail read. `cursor` is absent once the
 * last row is read.
 */
export const scanConversationLines = internalQuery({
  args: {
    api_token: v.string(),
    conversation_id: v.string(),
    after: v.optional(scanCursorValidator), // streamMessageRows' resume point
    newest_first: v.optional(v.boolean()),
    // Anchor on a message (its Convex _id, as in the web's `#msg-<id>` links).
    around_message_id: v.optional(v.string()),
    // Also return the conversation's materialized file changes (Edit/Write
    // calls plus disk-observed Bash changes); `cast diff` folds them into its tree.
    include_file_changes: v.optional(v.boolean()),
    // Also return which of `ids` hold this text (messageHasFindTerms).
    grep: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const access = await readableConversation(ctx, args.api_token, args.conversation_id);
    if ("error" in access) return { error: access.error };
    const after = args.after;
    // A short id with a message anchor (`cast read jx78gqj#<message>`, what
    // `cast search` prints) means the conversation holding that message, even
    // when a newer one shares the short id.
    const conv = !after && args.around_message_id
      ? await conversationHoldingMessage(ctx, access.user._id, args.conversation_id, args.around_message_id, access.conv)
      : access.conv;
    const findTerms = args.grep !== undefined ? parseFindTerms(args.grep) : undefined;

    const ids: string[] = [];
    const matches: number[] = [];
    // Which of `ids` a compaction wrote (a tail read skips a trailing one).
    const compaction: number[] = [];
    let anchorIndex: number | undefined;
    let firstUserMessage = "";
    let scanned = 0;
    const cursor = await streamMessageRows(ctx, conv._id, after, args.newest_first ? "desc" : "asc", (m) => {
      if (m._id === args.around_message_id) anchorIndex = ids.length;
      if (isNonEmptyMessage(m)) {
        if (findTerms?.length && messageHasFindTerms(m, findTerms)) matches.push(ids.length);
        if (args.newest_first && isCompactionRow(m)) compaction.push(ids.length);
        ids.push(m._id);
      }
      // The title falls back to the first user prompt among the first rows.
      if (!after && !args.newest_first && !firstUserMessage && scanned < 10 && m.role === "user" && !m.tool_results?.length) {
        const text = m.content?.trim();
        if (text) firstUserMessage = text.length > 120 ? `${clipText(text, 120)}...` : text;
      }
      scanned++;
    });

    return {
      ids,
      ...(findTerms ? { matches } : {}),
      ...(args.newest_first ? { compaction } : {}),
      anchor_index: anchorIndex,
      cursor,
      ...(after ? {} : {
        conversation: {
          id: conv._id,
          title: conv.title || firstUserMessage || (conv.slug ? formatSlugAsTitle(conv.slug) : null) || "New Session",
          agent_type: conv.agent_type || "claude_code",
          project_path: conv.project_path || null,
          message_count: conv.message_count || 0,
          updated_at: new Date(conv.updated_at).toISOString(),
          // The prefix that reaches it, for the header and every hint: a ref
          // that already picks it out (jx74a65t) lists no others, and the
          // shared short id it would otherwise print opens the other session.
          short_id: await distinctShortRef(ctx, conv),
          ...(await sameShortIdPayload(ctx, access.user._id, args.conversation_id, conv)),
        },
      }),
      ...(args.include_file_changes ? await foldChangesPayload(ctx, conv._id) : {}),
    };
  },
});

/**
 * One step of resolving a session's lines to its messages, for a viewer
 * signed in on the web (a `jx72x09:3091` reference, messageLines.ts). Lines
 * number the non-empty messages from 1, as `cast read` does. Resumes at
 * `after` with `next_line` the line of the first non-empty row there, and
 * stops at the last wanted line or after READ_STEP_BYTES.
 */
export const scanLinesForViewer = internalQuery({
  args: {
    user_id: v.id("users"),
    session: v.string(),
    lines: v.array(v.number()),
    after: v.optional(scanCursorValidator),
    next_line: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const access = await readableConversationAs(ctx, args.user_id, args.session);
    if ("error" in access) return { error: access.error };
    const wanted = new Set(args.lines);
    const last = Math.max(0, ...args.lines);
    const found: { line: number; id: string }[] = [];
    let line = args.next_line ?? 1;
    const cursor = await streamMessageRows(ctx, access.conv._id, args.after, "asc", (m) => {
      if (!isNonEmptyMessage(m)) return;
      if (wanted.has(line)) found.push({ line, id: m._id });
      line++;
      return line > last;
    });
    return { conversation_id: access.conv._id as string, found, cursor: line > last ? undefined : cursor, next_line: line };
  },
});

/**
 * One fetch step of a read: the messages behind `ids`, numbered from
 * `first_line`, until READ_PAGE_SIZE rows or READ_STEP_BYTES are read.
 * `consumed` says how many ids it covered, so the caller asks for the rest.
 */
export const readConversationLines = internalQuery({
  args: {
    api_token: v.string(),
    conversation_id: v.string(),
    ids: v.array(v.string()),
    first_line: v.number(),
    // Each id's own line, for ids that are not consecutive lines (a --grep read).
    lines: v.optional(v.array(v.number())),
    full_content: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const access = await readableConversation(ctx, args.api_token, args.conversation_id);
    if ("error" in access) return { error: access.error };
    const { conv } = access;
    const fullContent = args.full_content === true;
    const cap = (text: string | undefined, max: number) =>
      fullContent || !text || text.length <= max ? text : `${clipText(text, max)}...`;

    const messages = [];
    let consumed = 0;
    let bytes = 0;
    for (const raw of args.ids.slice(0, READ_PAGE_SIZE)) {
      if (consumed > 0 && bytes >= READ_STEP_BYTES) break;
      const line = args.lines?.[consumed] ?? args.first_line + consumed;
      consumed++;
      const id = ctx.db.normalizeId("messages", raw);
      const m = id ? await ctx.db.get(id) : null;
      // A row deleted since the scan keeps its line number but shows nothing.
      if (!m || m.conversation_id !== conv._id) continue;
      bytes += approxMessageBytes(m as any);
      messages.push({
        // The message's Convex _id — the anchor the web's `#msg-<id>` deep links
        // use, so `cast link` can mint a resolvable permalink to a line that
        // `cast read` just showed.
        id: m._id,
        line,
        role: m.role,
        content: m.content || "",
        timestamp: new Date(m.timestamp).toISOString(),
        message_uuid: m.message_uuid || undefined,
        // Codecast's own "continue" to a stopped session, nobody's words. Present only when true (pendingMessageWrites.ts isCodecastResume).
        ...((await isCodecastResume(ctx, m)) ? { codecast_resume: true } : {}),
        tool_calls: m.tool_calls?.map((tc) => ({ id: tc.id, name: tc.name, input: cap(tc.input, 500) })),
        tool_results: m.tool_results?.map((tr) => ({ tool_use_id: tr.tool_use_id, content: cap(tr.content, 1000), is_error: tr.is_error })),
      });
    }
    return { messages, consumed };
  },
});

export const exportConversationMessagesPage = query({
  args: {
    api_token: v.string(),
    conversation_id: v.string(),
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const access = await readableConversation(ctx, args.api_token, args.conversation_id);
    if ("error" in access) return { error: access.error };
    const { conv } = access;

    // The cursor is a JSON resume point from streamMessageRows. Pages stop at
    // READ_STEP_BYTES as well as at `limit`, because one page of image rows
    // can otherwise exceed the 64 MB heap.
    let after: ScanCursor | undefined;
    // Taken at the first page and carried by the cursor, so all pages of one export agree.
    let early: Doc<"messages"> | null = null;
    if (!args.cursor) early = conv.early_summary ? await ctx.db.get(conv.early_summary.message_id) : null;
    else {
      try {
        const parsed = JSON.parse(args.cursor);
        if (typeof parsed?.creation_time !== "number" || typeof parsed?.skip !== "number") throw new Error();
        if (parsed.timestamp !== undefined && typeof parsed.timestamp !== "number") throw new Error();
        // A cursor without a timestamp is from an older release (scanResumePosition).
        after = { ...(parsed.timestamp !== undefined ? { timestamp: parsed.timestamp } : {}), creation_time: parsed.creation_time, skip: parsed.skip };
        const earlyId = typeof parsed.early === "string" ? ctx.db.normalizeId("messages", parsed.early) : null;
        const row = earlyId && (await ctx.db.get(earlyId));
        if (row && row.conversation_id === conv._id) early = row;
      } catch {
        return { error: "Invalid cursor" };
      }
    }
    const pageSize = Math.max(1, Math.min(args.limit ?? 500, 1000));
    const messages: any[] = [];
    let read = 0;
    const place = earlySummaryPlacer(early, after?.timestamp);
    const next = await streamMessageRows(ctx, conv._id, after, "asc", (row) => {
      read++;
      for (const { row: m, timestamp, covers_until } of place(row)) {
        if (!isNonEmptyMessage(m)) continue;
        messages.push({
          role: m.role,
          content: m.content || "",
          thinking: m.thinking || undefined,
          timestamp: new Date(timestamp).toISOString(),
          message_uuid: m.message_uuid || undefined,
          tool_calls: m.tool_calls,
          tool_results: m.tool_results,
          subtype: m.subtype || undefined,
          covers_until: covers_until ? new Date(covers_until).toISOString() : undefined,
        });
      }
      return read >= pageSize;
    });

    return {
      conversation: {
        id: conv._id,
        title: conv.title || "New Session",
        session_id: conv.session_id,
        agent_type: conv.agent_type,
        project_path: conv.project_path || null,
        git_root: conv.git_root || null,
        git_remote_url: normalizeRemoteAddress(conv.git_remote_url || null),
        model: conv.model || null,
        ...(modelIsFromDefault(conv, conv.model) ? { model_default: true } : {}),
        message_count: conv.message_count || 0,
        started_at: new Date(conv.started_at).toISOString(),
        updated_at: new Date(conv.updated_at).toISOString(),
      },
      messages,
      next_cursor: next ? JSON.stringify(early ? { ...next, early: early._id } : next) : null,
      done: !next,
    };
  },
});

/** The daemon's word on whether a cloud agent session's agent is archived on the provider's site. */
export const setCloudAgentArchived = mutation({
  args: {
    conversation_id: v.id("conversations"),
    archived: v.boolean(),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) throw new Error("Conversation not found");
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) throw new Error("Authentication failed: invalid token or session");
    if (!(await canOwnerOrTeamAccess(ctx, authUserId, conversation))) {
      throw new Error("Unauthorized: can only update your own conversations");
    }
    if ((conversation.cloud_agent_archived ?? false) === args.archived) return;
    // Explicit false, never a removed field: the web merges a row per key and
    // keeps a field the payload omits, so a cleared flag would read archived.
    await ctx.db.patch(args.conversation_id, { cloud_agent_archived: args.archived });
  },
});

export const updateTitle = mutation({
  args: {
    conversation_id: v.id("conversations"),
    title: v.string(),
    api_token: v.optional(v.string()),
    // A provider's own name for the session (a cloud agent's task title):
    // stored as custom so the auto-titlers leave it, and allowed to replace a
    // custom title only while that title is one of the provider's earlier
    // names (`replaces`), never one a person gave it.
    title_is_custom: v.optional(v.boolean()),
    replaces: v.optional(v.array(v.string())),
    // The local agent's own guess (Claude Code's ai-title): fills the title
    // only while no title pass has run (a pass always writes a subtitle), so it
    // replaces the opening-prompt placeholder and yields to a generated title.
    agent_guess: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }

    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    // Team WRITE access follows real visibility, not the routing team — a
    // member of a private session's routing team must not rename it.
    if (!(await canOwnerOrTeamAccess(ctx, authUserId, conversation))) {
      throw new Error("Unauthorized: can only update your own conversations");
    }

    const title = storedTitle(args.title) ?? args.title;
    const replaceable = args.agent_guess
      ? !conversation.title_is_custom && conversation.subtitle === undefined
      : !conversation.title_is_custom || (!!conversation.title && !!args.replaces?.includes(conversation.title));
    const changed = replaceable && (conversation.title !== title || (!!args.title_is_custom && !conversation.title_is_custom));
    if (changed) {
      await ctx.db.patch(args.conversation_id, {
        title,
        ...(args.title_is_custom ? { title_is_custom: true } : {}),
      });
    }

    // A daemon re-announces every cloud agent's title after a restart, all at
    // once: a no-op among them must not write the account row, or they
    // contend on it and fail (OCC on users, 2026-09-30).
    if (args.api_token && (changed || args.replaces === undefined)) {
      await touchDaemonLastSeen(ctx, conversation.user_id);
    }
  },
});

export const setAvailableSkills = mutation({
  args: {
    conversation_id: v.optional(v.id("conversations")),
    skills: v.string(),
    project_path: v.optional(v.string()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) return;
    const user = await ctx.db.get(authUserId);
    if (!user) return;
    const key = args.project_path || "global";
    const skillsJson = JSON.stringify(JSON.parse(args.skills));
    const skillsRow = await ctx.db
      .query("user_skills")
      .withIndex("by_user_project", (q) => q.eq("user_id", authUserId).eq("project_path", key))
      .first();
    if (skillsRow) {
      if (skillsRow.skills_json !== skillsJson) {
        await ctx.db.patch(skillsRow._id, { skills_json: skillsJson, updated_at: Date.now() });
      }
    } else {
      await ctx.db.insert("user_skills", { user_id: authUserId, project_path: key, skills_json: skillsJson, updated_at: Date.now() });
    }
    if (user.available_skills !== undefined) {
      const legacy = await ctx.db.query("user_skills")
        .withIndex("by_user_project", (q) => q.eq("user_id", authUserId).eq("project_path", undefined))
        .first();
      if (!legacy) await ctx.db.insert("user_skills", { user_id: authUserId, skills_json: user.available_skills, updated_at: Date.now() });
      await ctx.db.patch(authUserId, { available_skills: undefined });
    }
    // Deliberately NOT stamped on the conversation doc: nothing reads
    // conversations.available_skills (getConversationWithMeta strips it, the
    // web reads currentUser.available_skills), and at ~10KB per session it was
    // 60% of every inbox scan's bytes. conversation_id stays accepted so older
    // daemons keep working; the legacy field is shed by the doc diet sweep.
  },
});

export const updateProjectPath = mutation({
  args: {
    session_id: v.string(),
    project_path: v.string(),
    git_root: v.optional(v.string()),
    // The checkout's origin, stamped with the root so a session created
    // without git info (codex rollouts before 2026-09) gains its repository
    // identity in the same sweep. Older daemons omit it.
    git_remote_url: v.optional(v.string()),
    // The reporting machine. A session another machine runs (moved to a cloud
    // host, say) keeps that machine's path: the copy of its transcript left
    // behind here must not pull it back to this folder.
    device_id: v.optional(v.string()),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    args = withNormalizedRemotes(args);
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed");
    }

    const conversation = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q) => q.eq("session_id", args.session_id))
      .filter((q) => q.eq(q.field("user_id"), authUserId))
      .first();

    if (!conversation) {
      // `known: false`: the daemon stops asking until it has a conversation for the session.
      return { updated: false, known: false };
    }
    if (args.device_id && conversation.owner_device_id && conversation.owner_device_id !== args.device_id) {
      return { updated: false, known: true };
    }

    if (
      conversation.project_path === args.project_path &&
      (!args.git_root || conversation.git_root === args.git_root) &&
      (!args.git_remote_url || conversation.git_remote_url === args.git_remote_url)
    ) {
      return { updated: false, known: true };
    }

    const patch: Record<string, any> = { project_path: args.project_path };
    if (args.git_root) {
      patch.git_root = args.git_root;
    }
    if (args.git_remote_url) {
      patch.git_remote_url = args.git_remote_url;
    }

    // The path is being stamped after creation (pre-warmed/stub conversations
    // are born pathless → private+teamless), so re-resolve team/privacy the
    // way creation would have. Explicit user choices win inside the helper.
    // Only a changed PATH re-resolves. Learning the checkout root of a path
    // the row already had (the boot sweep backfilling codex worktrees that
    // were created without git info) stamps identity and nothing else: a
    // mapping on that checkout then reaches these rows when the owner sets
    // or re-saves it, never as a side effect of a daemon upgrade.
    const restamp = conversation.project_path === args.project_path
      ? null
      : buildPathRestampUpdate(
          { ...conversation, git_remote_url: args.git_remote_url ?? conversation.git_remote_url },
          await sharingRulesFor(ctx, conversation),
          args.git_root || args.project_path
        );
    if (restamp) Object.assign(patch, restamp);
    // A session that has just learned where it lives (a remote it lacked, or a path it was born without) is placed by its owner's repo link.
    if ((args.git_remote_url && !conversation.git_remote_url) || !conversation.project_path) Object.assign(patch, await linkPlacement(ctx, authUserId, conversation, { git_remote_url: args.git_remote_url ?? conversation.git_remote_url, git_root: args.git_root ?? conversation.git_root, project_path: args.project_path, owner_device_id: args.device_id ?? conversation.owner_device_id }));

    // A restamp can flip visibility (born-blank → team-shared), so linked
    // work items must follow; a plain path patch has nothing to propagate.
    if (restamp) await patchConversationVisibility(ctx, conversation, patch);
    else await ctx.db.patch(conversation._id, patch);

    return { updated: true, id: conversation._id };
  },
});

export const setSkipTitleGeneration = mutation({
  args: {
    conversation_id: v.id("conversations"),
    skip: v.boolean(),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }

    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication failed: invalid token or session");
    }

    // Team WRITE access follows real visibility, not the routing team — a
    // member of a private session's routing team must not rename it.
    if (!(await canOwnerOrTeamAccess(ctx, authUserId, conversation))) {
      throw new Error("Unauthorized: can only update your own conversations");
    }

    await ctx.db.patch(args.conversation_id, {
      skip_title_generation: args.skip,
    });

    if (args.api_token) await touchDaemonLastSeen(ctx, conversation.user_id);
  },
});

export const listPrivateConversations = query({
  args: {
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Unauthorized: valid API token required");
    }

    return privateConversationList(ctx.db, authUserId);
  },
});

export const publishToDirectory = mutation({
  args: {
    conversation_id: v.id("conversations"),
    title: v.string(),
    description: v.optional(v.string()),
    tags: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      throw new Error("Unauthorized: must be logged in");
    }

    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }

    const isOwner = conversation.user_id.toString() === authUserId.toString();
    if (!isOwner) {
      throw new Error("Unauthorized: can only publish your own conversations");
    }

    if (!conversation.share_token) {
      throw new Error("Conversation must be shared before publishing to directory");
    }

    const existingPublic = await ctx.db
      .query("public_conversations")
      .filter((q) => q.eq(q.field("conversation_id"), args.conversation_id))
      .first();

    if (existingPublic) {
      await ctx.db.patch(existingPublic._id, {
        title: args.title,
        description: args.description,
        tags: args.tags,
      });
      return existingPublic._id;
    }

    const messages = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", args.conversation_id))
      .order("asc")
      .take(10);

    let previewText = "";
    for (const msg of messages) {
      if (msg.role === "user" && msg.content) {
        const text = msg.content.trim();
        if (text) {
          previewText = clipText(text, 200);
          break;
        }
      }
    }

    if (!previewText) {
      previewText = "No preview available";
    }

    const publicConversationId = await ctx.db.insert("public_conversations", {
      conversation_id: args.conversation_id,
      user_id: conversation.user_id,
      title: args.title,
      description: args.description,
      tags: args.tags,
      preview_text: previewText,
      agent_type: conversation.agent_type,
      message_count: conversation.message_count,
      created_at: Date.now(),
      view_count: 0,
    });

    return publicConversationId;
  },
});

export const listPublicConversations = query({
  args: {
    search: v.optional(v.string()),
    sort: v.optional(v.union(v.literal("recent"), v.literal("popular"))),
    agent_type: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 20;
    const sort = args.sort ?? "recent";

    // A listing stands on its session's share link: with the link off, or the
    // session gone, its title and first words are nobody's to read or search.
    const linked = await Promise.all((await ctx.db.query("public_conversations").collect())
      .map(async (pc) => ({ ...pc, share_token: (await ctx.db.get(pc.conversation_id))?.share_token })));
    let publicConversations = linked.filter((pc) => pc.share_token);

    if (args.agent_type) {
      publicConversations = publicConversations.filter(
        (pc) => pc.agent_type === args.agent_type
      );
    }

    if (args.search && args.search.trim().length > 0) {
      const searchLower = args.search.toLowerCase();
      publicConversations = publicConversations.filter((pc) => {
        const titleMatch = pc.title.toLowerCase().includes(searchLower);
        const descMatch = pc.description?.toLowerCase().includes(searchLower);
        const previewMatch = pc.preview_text.toLowerCase().includes(searchLower);
        return titleMatch || descMatch || previewMatch;
      });
    }

    if (sort === "popular") {
      publicConversations.sort((a, b) => b.view_count - a.view_count);
    } else {
      publicConversations.sort((a, b) => b.created_at - a.created_at);
    }

    const results = await Promise.all(
      publicConversations.slice(0, limit).map(async (pc) => {
        const user = await ctx.db.get(pc.user_id);

        return {
          _id: pc._id,
          title: pc.title,
          description: pc.description,
          tags: pc.tags,
          preview_text: pc.preview_text,
          agent_type: pc.agent_type,
          message_count: pc.message_count,
          created_at: pc.created_at,
          view_count: pc.view_count,
          author_name: publicPersonLabel(user),
          author_avatar: user?.image || user?.github_avatar_url,
          share_token: pc.share_token ?? null,
        };
      })
    );

    return results;
  },
});

// === Chained fork copy ===
//
// A single Convex mutation can write at most ~8192 documents / 16 MB. Large
// conversations would blow past that, so the fork mutations split message
// copying across multiple transactions linked by `scheduler.runAfter(0, ...)`.
//
// The fork target conversation carries the cursor + total + cutoff (see
// schema.ts). The kickoff mutation copies the first batch synchronously
// (so small forks finish in one round-trip), then if more remains schedules
// `_continueFork`, which advances the cursor batch by batch until done.
//
// The per-batch logic lives in forkCopy.ts so it can be unit-tested without
// dragging in Convex's module graph.

// Wraps the Convex MutationCtx in the minimal interface advanceForkCopy needs.
// Keeping this adapter local means forkCopy.ts has no Convex imports and can
// run in plain `bun:test`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeForkCtx(ctx: any): ForkCopyCtx {
  return {
    db: {
      get: (id) => ctx.db.get(id),
      queryMessages: async ({ conversationId, cursorGt, cutoffLte, limit }) => {
        const builder = ctx.db
          .query("messages")
          .withIndex("by_conversation_timestamp", (qq: any) =>
            qq.eq("conversation_id", conversationId as Id<"conversations">)
          )
          .filter((qq: any) =>
            cutoffLte !== undefined
              ? qq.and(qq.gt(qq.field("timestamp"), cursorGt), qq.lte(qq.field("timestamp"), cutoffLte))
              : qq.gt(qq.field("timestamp"), cursorGt)
          );
        return builder.order("asc").take(limit);
      },
      insertMessage: (row) => ctx.db.insert("messages", row),
      insertDaemonCommand: (row) => ctx.db.insert("daemon_commands", row),
      patchConv: (id, patch) => ctx.db.patch(id as Id<"conversations">, patch),
    },
    scheduleContinue: async (forkId) => {
      await ctx.scheduler.runAfter(0, internal.conversations._continueFork, {
        forkId: forkId as Id<"conversations">,
      });
    },
  };
}

export const _continueFork = internalMutation({
  args: { forkId: v.id("conversations") },
  handler: async (ctx, args) => {
    await advanceForkCopy(makeForkCtx(ctx), args.forkId);
  },
});

// A fork continues the same thread of work, so it inherits the FORKER's label
// on the source conversation. Labels are per-user filing (bucket_assignments),
// which makes this naturally correct for foreign sources too: forking someone
// else's session inherits nothing unless you had labeled it yourself. Archived
// labels don't propagate.
async function inheritLabelAssignment(
  ctx: MutationCtx,
  userId: Id<"users">,
  sourceConvId: Id<"conversations">,
  newConvId: Id<"conversations">,
) {
  const sourceAssignment = await ctx.db
    .query("bucket_assignments")
    .withIndex("by_user_conversation", (q: any) =>
      q.eq("user_id", userId).eq("conversation_id", sourceConvId))
    .first();
  if (!sourceAssignment?.bucket_id) return;
  const bucket = await ctx.db.get(sourceAssignment.bucket_id);
  if (!bucket || bucket.archived_at) return;
  await assignConversationToBucketForUser(ctx, userId, newConvId, sourceAssignment.bucket_id);
}

/**
 * What every fork does to its origin, whichever path made it (a shared link,
 * a message, the daemon's branch of a cloud agent): counts it, unless it is a
 * continuation rather than a fork (an agent switch), and files it under the
 * forker's label on the origin.
 */
async function recordFork(
  ctx: MutationCtx,
  userId: Id<"users">,
  origin: Pick<Doc<"conversations">, "_id" | "fork_count">,
  forkId: Id<"conversations">,
  opts: { counted?: boolean } = {},
) {
  if (opts.counted !== false) await ctx.db.patch(origin._id, { fork_count: (origin.fork_count ?? 0) + 1 });
  await inheritLabelAssignment(ctx, userId, origin._id, forkId);
  await inheritLink(ctx, forkId, origin._id, userId);
}

export const forkConversation = mutation({
  args: {
    share_token: v.string(),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      throw new Error("Unauthorized: must be logged in to fork conversations");
    }

    const originalConversations = await ctx.db
      .query("conversations")
      .withIndex("by_share_token", (q) => q.eq("share_token", args.share_token))
      .collect();

    if (originalConversations.length === 0) {
      throw new Error("Conversation not found");
    }

    const original = originalConversations[0];
    // A hosted conversation is not forkable: its transcript holds untrusted tool
    // results (mail, web pages) and its turns spend its owner's wallet, so a
    // copy in another account would be a hosted row nobody's engine serves.
    if (isHostedAgentType(original.agent_type)) {
      throw new Error("A hosted assistant conversation cannot be forked");
    }
    refuseOpencodeProfileFork(original, authUserId, original.agent_type);

    // The fork is owned by authUserId, a DIFFERENT user than the original's
    // owner. team_id must be resolved under the FORKER's own directory mappings,
    // not copied from the original — otherwise the fork silently carries the
    // original owner's team, and a later share (buildShareUpdate keeps an
    // existing team_id) publishes it to a team the forker may not belong to.
    // A fork of your own session keeps its sharing, as a spawned child does
    // (inheritedChildPrivacy); a fork of someone else's follows your own
    // folder rules, as a fork from one message does.
    // Its share link already opens someone else's to anyone holding it.
    const byFolder = await resolveCreationPrivacy(
      ctx,
      authUserId,
      original.git_root || original.project_path,
      undefined,
      undefined,
      original.git_remote_url,
    );
    const inherited = inheritedChildPrivacy(original, authUserId);
    const forkPrivacy = inherited ? await copyPrivacy(ctx, original, inherited, !byFolder.is_private) : byFolder;
    const forkTeamId = forkPrivacy.team_id;

    // Trust the denormalized message_count for display; the actual copy is
    // driven by advanceForkCopy walking the source by timestamp cursor and
    // does not need an exact precomputed total.
    const now = Date.now();
    const newConversationId = await ctx.db.insert("conversations", {
      user_id: authUserId, runs_in_parent: false,
      ...(await noMemoryFor(ctx, undefined, original)),
      team_id: forkTeamId,
      agent_type: original.agent_type,
      session_id: `forked-${original.session_id}-${crypto.randomUUID()}`,
      slug: original.slug,
      title: original.title,
      subtitle: original.subtitle,
      project_hash: original.project_hash,
      project_path: original.project_path,
      model: original.model,
      model_from_default: original.model_from_default,
      ...claudeProfileCarry(original, authUserId, original.agent_type),
      ...codexProfileCarry(original, authUserId, original.agent_type),
      ...cleanChatCarry(original, authUserId),
      started_at: now,
      updated_at: now,
      message_count: 0,
      is_private: forkPrivacy.is_private,
      auto_shared: forkPrivacy.auto_shared || undefined,
      ...(forkPrivacy.team_visibility ? { team_visibility: forkPrivacy.team_visibility } : {}),
      status: "completed",
      forked_from: original._id,
      fork_status: "copying",
      fork_copy_total: original.message_count ?? 0,
      fork_copied: 0,
      fork_copy_cursor: 0,
      // Snapshot the source at fork time — new messages added to the source
      // after this point are NOT pulled into the fork. Without this, batches
      // run across separate transactions could accidentally track the
      // source's ongoing activity.
      fork_cutoff_timestamp: now,
    });
    await ctx.db.patch(newConversationId, {
      short_id: newConversationId.toString().slice(0, 7),
    });

    await recordFork(ctx, authUserId, original, newConversationId);

    // Copy the first batch synchronously so small forks finish in one RTT.
    // If more remains, advanceForkCopy schedules _continueFork to chain
    // subsequent batches as separate transactions.
    await advanceForkCopy(makeForkCtx(ctx), newConversationId);

    return newConversationId;
  },
});

// opencode forks resolve to a REAL session id via the daemon's serve sidecar
// (POST /session/:id/fork). That needs the parent's real ses_ id to fork from, so
// forkFromMessage passes it down only when this is a same-agent opencode fork whose
// parent already has a resolved ses_ id (not itself an unresolved synthetic fork) and
// the client advertises the forkApi capability. Extracted for unit testing.
//
// The atTip / forkMessageId gate is what keeps a PARTIAL fork honest: opencode's serve
// fork always cuts at a messageID (the message after the fork point) — at tip a full
// fork (no messageID) matches the copy, but a mid-history fork that couldn't resolve
// that messageID must NOT go through the API (it would fork the parent's FULL history
// while the copy shows a truncated one); it falls through to the honest blank spawn.
// A fork the daemon runs through the client's OWN resume-flag fork (registry
// `forkCmd`, e.g. grok). The client copies its whole session state, so this is
// honest only at the tip and only for a plain same-agent fork whose parent has a
// session id the client can resume; the parent's transcript must be on the
// parent's machine, so a cloud fork (worktree on another host) is excluded.
// Extracted for unit testing.
export function nativeForkEligible(opts: {
  isPlainFork: boolean;
  daemonAgentType: string;
  sourceSessionId?: string;
  atTip: boolean;
  cloud: boolean;
}): boolean {
  return opts.isPlainFork && opts.atTip && !opts.cloud &&
    typeof opts.sourceSessionId === "string" && opts.sourceSessionId.length > 0 &&
    agentForksNatively(opts.daemonAgentType);
}

// Clients with a native fork need a real UUID for the child (grok's --session-id
// rejects anything else); a caller-supplied key of another shape is replaced.
const UUID_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function opencodeApiForkEligible(opts: {
  isPlainFork: boolean;
  daemonAgentType: string;
  sourceAgentType?: string;
  sourceSessionId?: string;
  atTip: boolean;
  forkMessageId?: string;
}): boolean {
  const base =
    opts.isPlainFork &&
    opts.daemonAgentType === "opencode" &&
    opts.sourceAgentType === "opencode" &&
    typeof opts.sourceSessionId === "string" &&
    opts.sourceSessionId.startsWith("ses_") &&
    AGENT_CLIENTS.opencode.capabilities.forkApi === true;
  if (!base) return false;
  return opts.atTip || !!opts.forkMessageId;
}

export const forkFromMessage = mutation({
  args: {
    conversation_id: v.string(),
    message_uuid: v.optional(v.string()),
    api_token: v.optional(v.string()),
    session_id: v.optional(v.string()),
    // The branch's seed prompt (cast fork "<direction>"). It titles the new
    // row (sibling branches otherwise all read "Fork: <parent title>") and is
    // queued to the branch as the human's own next turn: raw text, no sender,
    // stamped with a fork-seed client_id so the web can mark it (see
    // @codecast/shared/contracts/forkSeed). Enqueued in this same transaction
    // so a retried fork can never seed twice or create a branch nobody seeds.
    direction: v.optional(v.string()),
    target_agent_type: v.optional(v.union(
      v.literal("claude_code"),
      v.literal("codex"),
      v.literal("cursor"),
      v.literal("gemini"),
      v.literal("opencode"),
      v.literal("pi"),
      v.literal("grok"),
      v.literal("muse"),
      v.literal("antigravity"),
    )),
    // `cast fork --cloud`: the branch runs on the cloud host, in a worktree the
    // CLI already acquired there. Routing goes to that device, the row and the
    // daemon args carry the worktree as project path, and the JSONL-copy fast
    // path is off (the parent's transcript is not on that machine — the
    // deferred resume rebuilds the branch from the server copy).
    cloud_device_id: v.optional(v.string()),
    cloud_project_path: v.optional(v.string()),
    cloud_worktree: v.optional(v.object({
      name: v.string(),
      branch: v.optional(v.string()),
      path: v.optional(v.string()),
    })),
    // What that worktree started from (the parent checkout's branch/HEAD/
    // dirty state, or origin/main); stamped as cloud_seed with the fork time.
    cloud_seed: v.optional(cloudSeedArg),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) {
      throw new Error("Unauthorized");
    }

    const original = await resolveConversationRef(ctx, args.conversation_id, userId);
    if (!original) {
      throw new Error("Conversation not found");
    }

    if (!(await canOwnerOrTeamAccess(ctx, userId, original))) {
      throw new Error("Access denied");
    }
    // Every fork ends in a daemon resume or fork command, so a hosted original
    // is refused before any row is written: hosted stays hosted.
    if (isHostedAgentType(original.agent_type)) {
      throw new Error("A hosted assistant conversation cannot be forked");
    }

    // Idempotency on the client-supplied session_id. The fork command rides the
    // dispatch outbox, which is at-least-once: dispatchWithRetry resends the
    // SAME args (session_id included) on any client-side error, and the outbox
    // re-drives on reconnect. Without this guard a delivery that succeeded
    // server-side but lost its response spawns a SECOND full-copy fork under the
    // same session_id — the user works in one and the other is left as an empty
    // "Fork: …" branch. Returning the existing row collapses every redelivery
    // onto one conversation; the indexed read makes Convex's OCC serialize a
    // truly-concurrent pair (the loser retries and finds the winner's insert).
    if (args.session_id) {
      const existing = await ctx.db
        .query("conversations")
        .withIndex("by_session_id", (q) => q.eq("session_id", args.session_id!))
        .filter((q) => q.eq(q.field("user_id"), userId))
        .first();
      if (existing) {
        return {
          conversation_id: existing._id,
          short_id: existing.short_id ?? existing._id.toString().slice(0, 7),
        };
      }
    }

    // Resolve cutoff (for partial forks) without scanning the source. The
    // denormalized message_count on the conversation gives us an upper-bound
    // estimate for display; we don't need an exact total to drive the copy
    // chain (advanceForkCopy walks until the source runs dry). Avoiding a
    // full-source scan here is what keeps the kickoff mutation under
    // Convex's per-transaction read limit for huge conversations.
    const now = Date.now();

    // The fork is a snapshot at this moment in time. Partial forks cap at the
    // fork-point message's timestamp; full / agent-switch forks cap at "now"
    // so messages added to the source after fork-time aren't pulled in by
    // subsequent batches.
    let cutoffTimestamp: number;
    let isPartial = false;
    let atTip = true; // no fork point = snapshot at "now" = the tip
    // opencode's serve fork truncates to the state STRICTLY BEFORE a messageID
    // (verified live), while our copy is INCLUSIVE of the fork point
    // (timestamp <= cutoff). So to make the live opencode session hold exactly the
    // copied messages, it must fork at the message immediately AFTER the fork point.
    // Resolved only for opencode partial forks; undefined at tip (a full fork, no
    // messageID, already matches).
    let opencodeForkMessageId: string | undefined;
    if (args.message_uuid) {
      // Scope the lookup to THIS conversation. Forks copy messages verbatim,
      // preserving message_uuid (forkCopy.ts), so a given uuid exists in the
      // original AND every fork of it — the global by_message_uuid index is
      // non-unique and .first() can return another fork's copy, spuriously
      // failing the conversation match. by_conversation_uuid resolves the
      // message within `original` directly.
      const forkPointMsg = await ctx.db
        .query("messages")
        .withIndex("by_conversation_uuid", (q) =>
          q.eq("conversation_id", original._id).eq("message_uuid", args.message_uuid!))
        .first();
      if (!forkPointMsg) {
        throw new Error("Fork point message not found");
      }
      cutoffTimestamp = forkPointMsg.timestamp;
      isPartial = true;
      // Fork-at-tip: the fork point is the source's newest message, so the
      // fork's history is the source's transcript verbatim — the daemon can
      // copy the local JSONL byte-for-byte (keeping Claude's prompt cache
      // warm) instead of rebuilding from an export.
      const newestMsg = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q) =>
          q.eq("conversation_id", original._id))
        .order("desc")
        .first();
      atTip = !!newestMsg && (newestMsg._id === forkPointMsg._id || forkPointMsg.timestamp >= newestMsg.timestamp);
      // The messageID opencode forks at = the first message strictly after the fork
      // point (same timestamp boundary the copy uses, so ties are handled the same
      // way on both sides). For an opencode source only; other agents don't use it.
      if (!atTip && original.agent_type === "opencode") {
        const nextMsg = await ctx.db
          .query("messages")
          .withIndex("by_conversation_timestamp", (q) =>
            q.eq("conversation_id", original._id).gt("timestamp", forkPointMsg.timestamp))
          .order("asc")
          .first();
        opencodeForkMessageId = nextMsg?.message_uuid;
      }
    } else {
      cutoffTimestamp = now;
    }
    // Partial forks: exact total is unknown without a scan, so leave it
    // undefined; the UI shows progress without a denominator in that case.
    // Full forks: trust the denormalized message_count for display.
    const totalToCopy = isPartial ? undefined : (original.message_count ?? 0);

    const isAgentSwitch = !!args.target_agent_type && !args.message_uuid;
    const agentType = args.target_agent_type || original.agent_type;
    const agentLabels: Record<string, string> = { claude_code: "Claude", codex: "Codex", cursor: "Cursor", gemini: "Gemini" };
    const isCrossAgentSwitch = !!args.target_agent_type && args.target_agent_type !== original.agent_type;
    const titlePrefix = isCrossAgentSwitch ? `${agentLabels[args.target_agent_type!] || args.target_agent_type}: ` : "Fork: ";
    // The daemon_command is deferred so it can't race a half-copied fork. It
    // gets inserted by advanceForkCopy when fork_status flips to "complete".
    const daemonAgentType = localAgentTypeOf(agentType);
    // Refuse up front what the daemon could not honor, so no row is written for
    // a branch that would never carry its history: a fork into a client whose
    // transcript codecast cannot rebuild, or a mid-history fork on a client that
    // can only copy its whole context (native fork). The UI hides these
    // affordances from the same registry facts; this is the API's guard.
    const targetLabel = AGENT_CLIENTS[daemonAgentType].displayName;
    if (isCrossAgentSwitch && !canSessionBecomeAgent(agentType, original.message_count)) {
      throw new Error(`${targetLabel} cannot take over an existing session's history; start a new ${targetLabel} session instead`);
    }
    if (!atTip && !agentForksFromAnyMessage(agentType)) {
      throw new Error(`${targetLabel} can only fork from the latest message`);
    }
    const isPlainFork = !args.target_agent_type || args.target_agent_type === original.agent_type;
    const isNativeFork = nativeForkEligible({
      isPlainFork,
      daemonAgentType,
      sourceSessionId: original.session_id,
      atTip,
      cloud: !!args.cloud_device_id,
    });
    const forkSessionId = isNativeFork
      ? (args.session_id && UUID_SESSION_ID_RE.test(args.session_id) ? args.session_id : crypto.randomUUID())
      : (args.session_id || `forked-${original.session_id}-${crypto.randomUUID()}`);

    // A fork defaults to the same visibility a fresh session in this directory
    // would get: re-resolve from the forker's directory mappings rather than
    // hardcoding private. This keeps a fork consistent with its project's
    // sharing policy (same git_root → same policy), so forking a team-shared
    // session stays team-visible — and forking someone else's session follows
    // YOUR mappings, never inadvertently broadcasting under their settings.
    // Agent-switch forks are pure continuations and inherit the source's exact
    // visibility instead. The repository matters as much as the path: forking a
    // teammate's session hands over THEIR checkout path, which none of the
    // forker's path mappings name, while the forker's repo mapping does.
    // Either way the original caps the answer (copyPrivacy): a copy is never
    // open to people the original is closed to.
    const byFolder = await resolveCreationPrivacy(
      ctx,
      userId,
      original.git_root || original.project_path,
      original.team_id,
      undefined,
      original.git_remote_url,
    );
    const forkPrivacy = isAgentSwitch
      ? await copyPrivacy(ctx, original, {
          team_id: original.team_id,
          is_private: original.is_private,
          auto_shared: original.auto_shared ? (true as const) : undefined,
          team_visibility: original.team_visibility,
        }, !byFolder.is_private)
      : await copyPrivacy(ctx, original, byFolder);

    // The fork lives where the parent's transcript lives: route daemon commands
    // to the parent's owner device (it has the JSONL and the checkout). Falls
    // back to project-root routing when the parent has no live owner.
    // A fork under the source's provider profile stays on the source's machine, or is refused here. One of a session without memory (inherited, noMemoryFor below) is refused on a machine that cannot start it.
    refuseOpencodeProfileFork(original, userId, daemonAgentType);
    const profileTarget = await claudeProfileForkTarget(ctx, userId, original, daemonAgentType, args.cloud_device_id) ?? await codexProfileForkTarget(ctx, userId, original, daemonAgentType, args.cloud_device_id);
    const ownerTarget = await noMemoryTarget(ctx, userId, profileTarget ?? args.cloud_device_id ?? await resolveOwnerDevice(ctx, userId, {
      projectPath: original.project_path,
      gitRoot: original.git_root,
      ownerDeviceId: original.owner_device_id ?? null,
    }), original.no_memory);
    // A fork is a new session: refused when it would itself run on a machine reserved for its records.
    await refuseNewWorkOn(ctx, userId, ownerTarget);
    const forkProjectPath = args.cloud_project_path ?? original.project_path;
    const forkAccount = isPlainFork ? claudeAccountFork(original, userId, daemonAgentType, ownerTarget ?? undefined) : { fields: {}, command: {} };
    // Fast path applies when the fork's history is the parent's transcript
    // verbatim AND the same claude binary will resume it — the daemon copies
    // the parent's JSONL instead of waiting for the server copy + rebuild.
    const fastPathEligible = atTip && isPlainFork && daemonAgentType === "claude" &&
      (original.agent_type === "claude_code" || !original.agent_type) && !args.cloud_device_id;
    // opencode forks through its serve sidecar: POST /session/:id/fork mints a
    // REAL, resumable ses_ id from the parent session (a synthetic forked-<id>
    // never resolves in opencode.db — that's the bug this fixes). The daemon needs
    // the parent's real opencode session id to call fork(), so pass it through.
    const isOpencodeApiFork = opencodeApiForkEligible({
      isPlainFork,
      daemonAgentType,
      sourceAgentType: original.agent_type,
      sourceSessionId: original.session_id,
      atTip,
      forkMessageId: opencodeForkMessageId,
    });

    const newConversationId = await ctx.db.insert("conversations", {
      user_id: userId, runs_in_parent: false,
      ...(await noMemoryFor(ctx, undefined, original)),
      ...forkPrivacy,
      agent_type: agentType,
      session_id: forkSessionId,
      slug: original.slug,
      // A direction-seeded branch is titled by what IT will do, not by its
      // parent — otherwise N sibling branches all render as identical
      // "Fork: <parent>" cards. previewText compresses the prompt to one line.
      title: (() => {
        const directionSnippet = previewText(args.direction);
        if (directionSnippet) return `${titlePrefix}${directionSnippet}`;
        return original.title ? `${titlePrefix}${original.title}` : undefined;
      })(),
      subtitle: original.subtitle,
      project_hash: original.project_hash,
      project_path: forkProjectPath,
      model: isAgentSwitch ? undefined : original.model,
      model_from_default: isAgentSwitch ? undefined : original.model_from_default,
      ...claudeProfileCarry(original, userId, daemonAgentType),
      ...codexProfileCarry(original, userId, daemonAgentType),
      ...forkAccount.fields,
      ...cleanChatCarry(original, userId),
      started_at: now,
      updated_at: now,
      message_count: 0,
      status: "active",
      forked_from: isAgentSwitch ? undefined : original._id,
      parent_message_uuid: isAgentSwitch ? "agent-switch" : args.message_uuid,
      parent_conversation_id: isAgentSwitch ? original._id : undefined,
      git_commit_hash: original.git_commit_hash,
      git_branch: original.git_branch,
      git_remote_url: original.git_remote_url,
      git_root: original.git_root,
      cli_flags: original.cli_flags,
      worktree_name: args.cloud_worktree?.name ?? original.worktree_name,
      worktree_branch: args.cloud_worktree ? args.cloud_worktree.branch : original.worktree_branch,
      worktree_path: args.cloud_worktree ? args.cloud_worktree.path : original.worktree_path,
      worktree_status: args.cloud_worktree ? ("active" as const) : original.worktree_status,
      ...(args.cloud_worktree ? { cloud_workspace: "isolated" as const } : {}),
      ...(args.cloud_seed ? { cloud_seed: { ...args.cloud_seed, at: now } } : {}),
      fork_status: "copying",
      fork_copy_total: totalToCopy,
      fork_copied: 0,
      fork_copy_cursor: 0,
      fork_cutoff_timestamp: cutoffTimestamp,
      owner_device_id: ownerTarget ?? undefined,
    });

    const forkDaemonArgs = {
      fork: true,
      session_id: forkSessionId,
      agent_type: daemonAgentType,
      conversation_id: newConversationId,
      project_path: forkProjectPath || original.git_root,
      // Copy-the-JSONL hints. The deferred (post-copy) command may also use
      // them: copy-first is cache-stable even when the rebuild would be safe.
      ...(fastPathEligible ? { fork_fast_path: true, parent_session_id: original.session_id } : {}),
      // Every other plain Claude fork names its parent as well, so the daemon opens the fork on the
      // backend (terminal or Agent SDK) the parent runs in. Under its own name: a daemon that
      // predates this reads parent_session_id as the copy-the-transcript hint and
      // attributes it to a server, and must see the command it always saw.
      ...(isPlainFork && daemonAgentType === "claude" && !fastPathEligible ? { fork_of_session_id: original.session_id } : {}),
      // Whether the source's pinned account came along (carried on the row) or could not (another machine).
      ...forkAccount.command,
      // Native fork (registry forkCmd): the daemon launches the client's own
      // fork of the parent; it needs the parent's session id.
      ...(isNativeFork ? { parent_session_id: original.session_id } : {}),
      // opencode API fork: carry the parent's real ses_ id so the daemon can call
      // OpencodeServer.fork(parent) and resume the minted id (see daemon resume_session).
      // fork_message_id (partial forks only) truncates the fork to match the copy.
      ...(isOpencodeApiFork
        ? {
            fork_api: true,
            parent_session_id: original.session_id,
            ...(opencodeForkMessageId ? { fork_message_id: opencodeForkMessageId } : {}),
          }
        : {}),
      _target_device_id: ownerTarget ?? undefined,
    };
    await ctx.db.patch(newConversationId, {
      short_id: newConversationId.toString().slice(0, 7),
      // A native fork gets no deferred resume at copy completion: the immediate
      // fork_session below is the only command that can launch it (the daemon
      // cannot rebuild the client's transcript), and a second resume while the
      // branch's seed is mid-delivery re-clears delivery state and injects the
      // seed twice.
      ...(isNativeFork ? {} : { fork_daemon_args: JSON.stringify(forkDaemonArgs) }),
    });

    // At-tip forks don't need the server-side message copy to start the
    // session — the daemon copies the parent's local JSONL. Emit immediately
    // (strict: no export fallback while the copy is mid-flight) so the tmux
    // session spins up in parallel with the copy. A dedicated command name:
    // pre-fast-path daemons report "Unknown command" and stay inert instead of
    // reconstituting a truncated fork from the half-copied export. The
    // deferred resume_session emitted at copy completion is the safety net
    // (resuming an already-attached session reuses the live tmux pane).
    // A native fork needs no server copy either — the client copies its own
    // state — so it launches immediately the same way, and it is the fork's
    // only daemon command (see fork_daemon_args above).
    if (fastPathEligible || isNativeFork) {
      await ctx.db.insert("daemon_commands", {
        user_id: userId,
        command: "fork_session",
        args: JSON.stringify({ ...forkDaemonArgs, _target_device_id: undefined, fork_fast_path_strict: true }),
        created_at: now,
        target_device_id: ownerTarget ?? undefined,
      });
    }

    // Agent-switch continuations inherit the label too (they're the same
    // thread of work under a different agent, exactly like the visibility
    // inheritance above) but are not counted as forks.
    await recordFork(ctx, userId, original, newConversationId, { counted: !isAgentSwitch });

    // Carry the original's git side row (diff + status) over to the fork's.
    const originalGitDiff = await getConvGitDiff(ctx, original._id);
    await setConvGitDiff(
      ctx,
      newConversationId,
      originalGitDiff.git_diff ?? undefined,
      originalGitDiff.git_diff_staged ?? undefined,
      originalGitDiff.git_status ?? original.git_status ?? undefined,
    );

    // Copy first batch synchronously so small forks finish in one round-trip;
    // larger ones chain via _continueFork.
    await advanceForkCopy(makeForkCtx(ctx), newConversationId);

    // Seed the branch. The direction lands as the person's next instruction —
    // the same rail the web composer uses, marked human so the wake rules for
    // a person writing into a thread apply — never as a session-to-session
    // message from the parent: that wrapper tells the branch who forked it
    // and invites it to report back, which is the one thing a branch must
    // not do. Delivery waits for the branch's session to come up.
    let seedMessageId: Id<"pending_messages"> | undefined;
    const seed = args.direction?.trim();
    if (seed) {
      const branch = await ctx.db.get(newConversationId);
      if (branch) {
        seedMessageId = await enqueuePendingMessage(ctx, branch, userId, {
          content: seed,
          client_id: forkSeedClientId(forkSessionId),
          human: true,
        });
      }
    }

    return {
      conversation_id: newConversationId,
      short_id: newConversationId.toString().slice(0, 7),
      seed_message_id: seedMessageId,
    };
  },
});

type TreeNode = {
  id: string;
  short_id?: string;
  title: string;
  message_count: number;
  parent_message_uuid?: string;
  started_at: number;
  status: string;
  agent_type?: string;
  is_current: boolean;
  // The prompt that started THIS branch: the first user message after the
  // fork point. Sibling forks share a title, so this is what actually
  // tells them apart in the branch map.
  branch_label?: string;
  // Messages on this branch after the fork point (the branch's own work,
  // excluding history inherited from the parent).
  branch_message_count?: number;
  children: TreeNode[];
};

export const getConversationTree = query({
  args: {
    conversation_id: v.string(),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserIdReadOnly(ctx, args.api_token);
    if (!userId) {
      return { error: "Unauthorized" };
    }

    const conv = await resolveConversationRef(ctx, args.conversation_id, userId);
    if (!conv) {
      return { error: "Conversation not found" };
    }

    if (!(await canOwnerOrTeamAccess(ctx, userId, conv))) {
      return { error: "Access denied" };
    }

    // Walk up to find root. Every node of the tree is judged on its own, the
    // way the requested one was (and getAccessibleForkChildren judges forks):
    // a fork can be private where its origin is shared, and the other way
    // round. The walk stops below the first ancestor the caller cannot open,
    // and buildTree leaves out any branch they cannot open.
    let root = conv;
    const visited = new Set<string>([root._id.toString()]);
    while (root.forked_from) {
      const parent = await ctx.db.get(root.forked_from);
      if (!parent || visited.has(parent._id.toString())) break;
      if (!(await canOwnerOrTeamAccess(ctx, userId, parent))) break;
      visited.add(parent._id.toString());
      root = parent;
    }

    // Recursively build tree from root
    // First real user prompt out of a small message window, tags/whitespace
    // stripped. Slash-command wrappers (<command-message>…) reduce to their
    // inner text, which still reads usefully ("commit and deploy…").
    const firstUserPrompt = (
      msgs: Array<{ role: string; content?: unknown }>,
    ): string | undefined => {
      const clean = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      for (const m of msgs) {
        if (m.role === "user" && typeof m.content === "string") {
          const c = clean(m.content);
          if (c) return c.slice(0, 140);
        }
      }
      for (const m of msgs) {
        if (typeof m.content === "string") {
          const c = clean(m.content);
          if (c) return c.slice(0, 140);
        }
      }
      return undefined;
    };

    // Per-branch summary. For a fork we locate the fork point by its uuid (one
    // indexed lookup), then range-scan ONLY the divergent messages after it —
    // never the history copied down from the parent. For the root (no fork
    // point) we summarize from the top. Bounded by .take so a huge branch costs
    // a constant ~30 reads.
    const summarizeBranch = async (
      node: typeof root,
    ): Promise<{ label?: string; count?: number }> => {
      const hasForkPoint =
        !!node.parent_message_uuid && node.parent_message_uuid !== "agent-switch";
      if (hasForkPoint) {
        const forkPoint = await ctx.db
          .query("messages")
          .withIndex("by_conversation_uuid", (q) =>
            q.eq("conversation_id", node._id).eq("message_uuid", node.parent_message_uuid!),
          )
          .first();
        if (forkPoint) {
          const ts = forkPoint.timestamp;
          const head = await ctx.db
            .query("messages")
            .withIndex("by_conversation_timestamp", (q) =>
              q.eq("conversation_id", node._id).gt("timestamp", ts),
            )
            .order("asc")
            .take(30);
          // The count is message_count minus the inherited history. fork_copied
          // is the count copied down; fall back to the raw count for legacy
          // forks that predate the cursor.
          const count =
            typeof node.fork_copied === "number"
              ? Math.max(0, node.message_count - node.fork_copied)
              : node.message_count;
          return { label: firstUserPrompt(head), count };
        }
      }
      const head = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", node._id))
        .order("asc")
        .take(30);
      return { label: firstUserPrompt(head), count: node.message_count };
    };

    const buildTree = async (node: typeof root): Promise<TreeNode> => {
      const forks = await ctx.db
        .query("conversations")
        .withIndex("by_forked_from", (q) => q.eq("forked_from", node._id))
        .collect();
      const children: typeof forks = [];
      for (const fork of forks) {
        if (await canOwnerOrTeamAccess(ctx, userId, fork)) children.push(fork);
      }

      const [summary, childTrees] = await Promise.all([
        summarizeBranch(node),
        Promise.all(children.map((c) => buildTree(c))),
      ]);

      return {
        id: node._id.toString(),
        short_id: node.short_id,
        title: node.title || "New Session",
        message_count: node.message_count,
        parent_message_uuid: node.parent_message_uuid,
        started_at: node.started_at,
        status: node.status,
        agent_type: node.agent_type,
        is_current: node._id.toString() === conv!._id.toString(),
        branch_label: summary.label,
        branch_message_count: summary.count,
        children: childTrees,
      };
    };

    const tree = await buildTree(root);
    return { tree };
  },
});

export const getForkBranchMessages = query({
  args: {
    conversation_id: v.string(),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserIdReadOnly(ctx, args.api_token);
    if (!userId) {
      return { error: "Unauthorized" };
    }

    const conv = await resolveConversationRef(ctx, args.conversation_id, userId);
    if (!conv) {
      return { error: "Conversation not found" };
    }

    if (!(await canOwnerOrTeamAccess(ctx, userId, conv))) {
      return { error: "Access denied" };
    }

    const allMessages = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", conv!._id)
      )
      .order("asc")
      .collect();

    if (!conv.parent_message_uuid) {
      return { messages: allMessages, fork_point_uuid: null };
    }

    const forkPointIdx = allMessages.findIndex(
      (m) => m.message_uuid === conv!.parent_message_uuid
    );

    if (forkPointIdx === -1) {
      return { messages: allMessages, fork_point_uuid: conv.parent_message_uuid };
    }

    const divergentMessages = allMessages.slice(forkPointIdx + 1);
    return {
      messages: divergentMessages,
      fork_point_uuid: conv.parent_message_uuid,
    };
  },
});

// Lazy backfill for conversations older than the image_preview_url
// denormalization: the web client calls this when it renders a conversation
// whose loaded messages contain images but whose row lacks the preview. The
// URL is recomputed SERVER-side from the conversation's own messages (bounded
// newest-first scan) — a client can trigger the backfill but never supply the
// value. Idempotent and write-once: a set preview short-circuits.
export const backfillImagePreview = mutation({
  args: {
    conversation_id: v.id("conversations"),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      throw new Error("Unauthorized");
    }
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }
    if (conversation.user_id.toString() !== authUserId.toString()) {
      throw new Error("Can only backfill your own conversations");
    }
    if (conversation.image_preview_url) return;
    const recent = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", args.conversation_id))
      .order("desc")
      .take(300);
    for (const msg of recent) {
      const url = await latestImagePreviewUrl(ctx, [msg]);
      if (url) {
        await ctx.db.patch(args.conversation_id, { image_preview_url: url });
        return;
      }
    }
  },
});

export const toggleFavorite = mutation({
  args: {
    conversation_id: v.id("conversations"),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      throw new Error("Unauthorized");
    }

    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }

    if (conversation.user_id.toString() !== authUserId.toString()) {
      throw new Error("Can only favorite your own conversations");
    }

    return await toggleFavoriteWithRevision(ctx, conversation);
  },
});

/** Retry-safe desired-state favorite command; never model this as a toggle. */
export const setFavoriteV2 = mutation({
  args: {
    command_id: v.string(),
    conversation_id: v.id("conversations"),
    is_favorite: v.boolean(),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    return runLocalCommand(ctx, {
      principalId: userId,
      commandId: args.command_id,
      commandName: "favorites.set/v2",
      arguments: {
        conversationId: args.conversation_id,
        isFavorite: args.is_favorite,
      },
    }, async () => {
      const conversation = await ctx.db.get(args.conversation_id);
      if (!conversation) {
        return {
          status: "rejected" as const,
          code: "MISSING",
          message: "Conversation not found",
        };
      }
      if (String(conversation.user_id) !== String(userId)) {
        return {
          status: "rejected" as const,
          code: "FORBIDDEN",
          message: "Can only favorite your own conversations",
        };
      }
      await setFavoriteWithRevision(ctx, conversation, args.is_favorite, "receipt");
      return {
        status: "acknowledged" as const,
        result: {
          conversationId: conversation._id,
          isFavorite: args.is_favorite,
        },
        // A no-op still advances once for this new command receipt: its
        // optimistic overlay needs positive authoritative coverage to settle.
        coverageViews: [favoriteCoverageForConversation(conversation)],
      };
    });
  },
});

export const setConversationIcon = mutation({
  args: {
    conversation_id: v.id("conversations"),
    icon: v.optional(v.string()),
    icon_color: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) throw new Error("Unauthorized");
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) throw new Error("Conversation not found");
    if (conversation.user_id.toString() !== authUserId.toString()) throw new Error("Can only update your own conversations");
    const patch: Record<string, any> = {};
    if (args.icon !== undefined) patch.icon = args.icon;
    if (args.icon_color !== undefined) patch.icon_color = args.icon_color;
    await ctx.db.patch(args.conversation_id, patch);
  },
});

export const listFavorites = query({
  args: {},
  handler: async (ctx) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      return [];
    }

    const favorites = await ctx.db
      .query("conversations")
      .withIndex("by_user_favorite", (q) =>
        q.eq("user_id", authUserId).eq("is_favorite", true)
      )
      .collect();

    return favorites
      .sort((a, b) => b.updated_at - a.updated_at)
      .map((conv) => ({
        _id: conv._id,
        title: conv.title,
        session_id: conv.session_id,
        updated_at: conv.updated_at,
        message_count: conv.message_count,
        agent_type: conv.agent_type,
        is_favorite: conv.is_favorite,
      }));
  },
});

/** Complete principal favorite relation; conversation fields live elsewhere. */
export const listFavoritesV2 = query({
  args: {},
  handler: async (ctx) => {
    const identity = { contractId: FAVORITES_VIEW_CONTRACT_ID, viewKey: FAVORITES_VIEW_KEY };
    const userId = await getAuthUserId(ctx);
    if (!userId) return unauthenticatedView(identity);

    const [favorites, viewRevision] = await Promise.all([
      ctx.db
        .query("conversations")
        .withIndex("by_user_favorite", (q) =>
          q.eq("user_id", userId).eq("is_favorite", true))
        .collect(),
      readLocalViewRevision(ctx, userId, identity.contractId, identity.viewKey),
    ]);
    const projected = favorites
      .map(projectFavoriteMembership)
      .sort((left, right) =>
        String(left.conversation_id).localeCompare(String(right.conversation_id)));
    return grantedView(identity, { grantKeys: [FAVORITES_GRANT_KEY], viewRevision }, {
      favorites: projected,
    });
  },
});

// Favorites as FULL inbox session rows — the data source for the Favorites
// top-level view. Deliberately a separate channel from listInboxSessions:
//   • It enriches via enrichInboxSessionRow, so a favorite is byte-identical to
//     an inbox row (same SessionCard, keyboard nav, project chips — no second
//     shape to maintain, no schema drift clobbering rich rows with thin ones).
//   • It is NOT windowed to the last 30 days. A favorite is a kept reference;
//     the one you starred three months ago must still resolve. The index scan
//     walks only this user's favorites, so the unbounded set is naturally small.
//   • The client merges these into the same `sessions` cache but does NOT fold
//     them into liveInboxIds — so an old favorite reaches the shelf without
//     re-entering the active desk as if it were live work. A favorite that is
//     also recently active rides listInboxSessions too and shows in both.
// Mirrors listInboxSessions' include_liveness handling: the live web client
// opts out and gets agent_status/is_idle/... from the sessionsLiveness overlay
// (keyed by id, covers these rows for free) so this query doesn't re-run on
// every heartbeat.
export const listFavoriteSessions = query({
  args: {
    include_liveness: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { sessions: [] };
    const includeLiveness = args.include_liveness !== false;
    const now = Date.now();

    const favorites = await ctx.db
      .query("conversations")
      .withIndex("by_user_favorite", (q) =>
        q.eq("user_id", userId).eq("is_favorite", true)
      )
      .take(500);

    const maps = includeLiveness
      ? await buildUserSessionMaps(ctx, userId, now)
      : EMPTY_INBOX_MAPS;

    const getDoc = makeMemoGet(ctx);
    const listed = listingRule(ctx, userId);
    const results: any[] = [];
    for (const conv of favorites) {
      if (!shouldShowInInbox(conv)) continue;
      // clusterCutoff 0: favorites are deliberately kept — never gap-hide them.
      const { row } = await enrichInboxSessionRow(ctx, conv, maps, now, false, { adopted: true }, getDoc, listed);
      await stampInboxViewerFields(row, conv, userId, await sessionOwnerRow(ctx, conv._id, userId), getDoc);
      results.push(row);
    }

    sortInboxRows(results);
    if (!includeLiveness) for (const row of results) stripInboxLiveness(row);
    return { sessions: results };
  },
});

// The Killed shelf — a user's kills newest-first, paged ON DEMAND from the
// sidebar's Killed bucket ("Load more"). The inbox scan excludes killed rows
// at the index (window-cap efficiency, see scanInboxConversations), and the
// shared working-set selection mirrors that exclusion on every replica, so a
// kill reaches a client only as a stamp on a row it already cached. This is
// the one channel that serves the rows themselves: kills older than the
// client's cache, and kills on a client that never held the row. One-shot
// pagination, never a subscription — it costs nothing until someone reaches
// for history. Rows go through enrichInboxSessionRow like favorites do, so a
// shelf row is byte-identical to an inbox row and can never clobber a cached
// rich row with a thin one. Subagent children are skipped: they render nested
// under their parent, and the parent is what the shelf lists.
export const listKilledSessions = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { page: [], isDone: true, continueCursor: "" };
    const now = Date.now();
    const result = await ctx.db
      .query("conversations")
      .withIndex("by_user_killed", (q) => q.eq("user_id", userId).gt("inbox_killed_at", 0))
      .order("desc")
      .paginate(args.paginationOpts);
    const getDoc = makeMemoGet(ctx);
    const listed = listingRule(ctx, userId);
    const rows: any[] = [];
    for (const conv of result.page) {
      if (isOrphanOrSubagent(conv) || isRunLog(conv)) continue;
      const { row } = await enrichInboxSessionRow(ctx, conv, EMPTY_INBOX_MAPS, now, false, { adopted: true }, getDoc, listed);
      await stampInboxViewerFields(row, conv, userId, await sessionOwnerRow(ctx, conv._id, userId), getDoc);
      stripInboxLiveness(row);
      rows.push(row);
    }
    return { page: rows, isDone: result.isDone, continueCursor: result.continueCursor };
  },
});

// The Closed shelf's other half: the user's closes newest-first, paged with
// listKilledSessions from the Closed bucket's "Load older". A closed row is in
// the inbox scan (it is not killed), but only inside the scan's recency window;
// this serves the older ones. A row whose close was later undone keeps a stale
// inbox_closed_at, which isClosedSession reads as not closed, so it is skipped.
export const listClosedSessions = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { page: [], isDone: true, continueCursor: "" };
    const now = Date.now();
    const result = await ctx.db
      .query("conversations")
      .withIndex("by_user_closed", (q) => q.eq("user_id", userId).gt("inbox_closed_at", 0))
      .order("desc")
      .paginate(args.paginationOpts);
    const getDoc = makeMemoGet(ctx);
    const listed = listingRule(ctx, userId);
    const rows: any[] = [];
    for (const conv of result.page) {
      if (!isClosedSession(conv) || isOrphanOrSubagent(conv) || isRunLog(conv)) continue;
      const { row } = await enrichInboxSessionRow(ctx, conv, EMPTY_INBOX_MAPS, now, false, { adopted: true }, getDoc, listed);
      await stampInboxViewerFields(row, conv, userId, await sessionOwnerRow(ctx, conv._id, userId), getDoc);
      stripInboxLiveness(row);
      rows.push(row);
    }
    return { page: rows, isDone: result.isDone, continueCursor: result.continueCursor };
  },
});

export const getMessageFeed = query({
  args: {
    filter: v.union(v.literal("my"), v.literal("team")),
    limit: v.optional(v.number()),
    cursor: v.optional(v.number()),
    // The workspace the viewer is looking at; unset reads the active-team
    // pointer. "team" shows that one team, never every team the viewer is in.
    activeTeamId: v.optional(v.id("teams")),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return { messages: [], nextCursor: null };
    }
    const user = await ctx.db.get(userId);
    if (!user) {
      return { messages: [], nextCursor: null };
    }

    const limit = args.limit ?? 30;
    const cursor = args.cursor; // exclusive upper bound on message timestamp

    // --- 1. Candidate conversations ---------------------------------------
    // The feed is driven by the conversations the viewer can see, NOT by a
    // global scan of every message in the system. "my" = the viewer's own
    // conversations; "team" = those plus teammates' team-visible ones. This
    // keeps cost proportional to the viewer's own data. The old query walked
    // the global by_timestamp index in batches of 200 full docs and discarded
    // everything the viewer couldn't see — catastrophic for "my" (where the
    // viewer's messages are sparse among everyone's) and it blew the 100MB
    // read-byte cap, because each message doc carries its tool_results blobs
    // and a 1024-float embedding.
    const CONV_CAP = 500; // viewer's own conversations considered
    const TEAM_MEMBER_CONV_CAP = 50; // recent conversations per teammate

    type ConvDoc = NonNullable<Awaited<ReturnType<typeof ctx.db.get<"conversations">>>>;
    const candidates = new Map<
      string,
      { conv: ConvDoc; isOwn: boolean; authorName: string }
    >();

    // "team" reads ONE workspace: the active team (membership-proven), else
    // the viewer's personal workspace. The viewer's own sessions follow their
    // routing (team_id) into the team view, the same split the activity feed
    // makes; a teammate's must pass that team's visibility filter. Every row
    // carries the workspace its conversation belongs to, so a client holding
    // rows from a workspace it viewed earlier cannot show them in this one.
    const scopeTeamId =
      args.filter === "team"
        ? await resolveInboxTeamScope(ctx, userId, args.activeTeamId)
        : null;
    const inScope = (conv: ConvDoc) =>
      args.filter !== "team" ||
      (scopeTeamId ? String(conv.team_id ?? "") === String(scopeTeamId) : !conv.team_id);

    const ownAuthor = emailHidden(user) ? personNameFor(user, { userId }) : user.name || user.email?.split("@")[0] || "Unknown";
    const namer = personNamer(ctx, userId);
    const ownConvs = await ctx.db
      .query("conversations")
      .withIndex("by_user_updated", (q) => q.eq("user_id", userId))
      .order("desc")
      .take(CONV_CAP);
    for (const conv of ownConvs) {
      if (!inScope(conv)) continue;
      candidates.set(conv._id.toString(), { conv, isOwn: true, authorName: ownAuthor });
    }

    if (scopeTeamId) {
      const ff = await createTeamFeedFilter(ctx, scopeTeamId);
      for (const member of ff.memberships) {
        if (String(member.user_id) === String(userId)) continue;
        if (currentMembershipVisibility(member) === "hidden") continue;
        const memberUser = await ctx.db.get(member.user_id);
        const memberAuthor = memberUser ? await beforeOrNamed(namer, memberUser, memberUser.name || memberUser.email?.split("@")[0] || "Unknown") : "Unknown";
        const memberConvs = await ctx.db
          .query("conversations")
          .withIndex("by_team_user_updated", (q) =>
            q.eq("team_id", scopeTeamId).eq("user_id", member.user_id)
          )
          .order("desc")
          .take(TEAM_MEMBER_CONV_CAP);
        for (const conv of memberConvs) {
          if (candidates.has(conv._id.toString())) continue;
          if (!ff.contentVisible(conv as any)) continue; // the feed is prompt text: content, not summary
          candidates.set(conv._id.toString(), { conv, isOwn: false, authorName: memberAuthor });
        }
      }
    }

    // --- 2. Merge user-role messages across conversations -----------------
    // Only user-role messages are ever rendered in the feed (the client drops
    // every other role), so we read just those via by_conversation_role_timestamp
    // — never touching the large assistant/tool docs the old query paid to read
    // and throw away. The merge + early-exit lives in messageFeed.ts so it can be
    // unit-tested; here we just supply the candidates and an index-backed fetcher.
    // Provenance travels with the candidate so the merge can mark prompts an
    // agent wrote. A subagent row is agent-written end to end; a row another
    // session started with `cast spawn`, or a scheduled run, is agent-written
    // only in its seed. Short ids are the first 7 chars of the conversation id.
    const feedCandidates: FeedCandidate[] = [...candidates.values()].map(
      ({ conv, isOwn, authorName }) => {
        const agentSource = conv.parent_conversation_id ?? conv.spawned_by_conversation_id;
        return {
          conversation_id: conv._id,
          updated_at: conv.updated_at,
          title: conv.title || (conv.slug ? formatSlugAsTitle(conv.slug) : "New Session"),
          session_id: conv.session_id,
          isOwn,
          authorName,
          isSubagent: conv.is_subagent === true,
          machineSeeded: !!(conv.spawned_by_conversation_id || conv.agent_task_id),
          agentSource: agentSource ? agentSource.toString().slice(0, 7) : undefined,
        };
      }
    );

    const page = await mergeUserMessageFeed({
      candidates: feedCandidates,
      cursor,
      limit,
      fetchUserMessages: (conversationId, cur, take) =>
        ctx.db
          .query("messages")
          .withIndex("by_conversation_role_timestamp", (q) => {
            const base = q
              .eq("conversation_id", conversationId as Id<"conversations">)
              .eq("role", "user");
            return cur !== undefined ? base.lt("timestamp", cur) : base;
          })
          .order("desc")
          .take(take),
      fetchSeedMessageId: async (conversationId) => {
        const first = await ctx.db
          .query("messages")
          .withIndex("by_conversation_role_timestamp", (q) =>
            q
              .eq("conversation_id", conversationId as Id<"conversations">)
              .eq("role", "user")
          )
          .order("asc")
          .take(1);
        return first[0]?._id ?? null;
      },
    });
    return {
      ...page,
      messages: page.messages.map((m) => {
        const conv = candidates.get(String(m.conversation_id))?.conv;
        return { ...m, workspace: conv?.team_id ? `team:${conv.team_id}` : `user:${userId}` };
      }),
    };
  },
});

export const clearParentMessageUuid = mutation({
  args: {
    conversation_id: v.id("conversations"),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Unauthorized");
    }
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      throw new Error("Conversation not found");
    }
    if (conversation.user_id.toString() !== authUserId.toString()) {
      throw new Error("Can only modify your own conversations");
    }
    await ctx.db.patch(args.conversation_id, {
      parent_message_uuid: undefined,
    });
    return true;
  },
});

export const feedForCLI = query({
  args: {
    // Optional so the WEB can call this too (session auth) — the new-session
    // page previews exactly what the stable-context hook will inject, from the
    // same query with the same params. The CLI always passes a token.
    api_token: v.optional(v.string()),
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
    start_time: v.optional(v.number()),
    end_time: v.optional(v.number()),
    query: v.optional(v.string()),
    project_path: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    member_name: v.optional(v.string()),
    mine_only: v.optional(v.boolean()),
    live_only: v.optional(v.boolean()),
    state: v.optional(v.string()),
    label: v.optional(v.string()),
    // `cast feed -g`: every team the caller belongs to, rows labelled by team.
    // Unset, the feed reads one workspace: the named or mapped team, else the
    // active team, else personal.
    all_teams: v.optional(v.boolean()),
    // `cast sessions --team/-g`: only rows that are an inbox card of their
    // own, and not stashed. A nested worker (a subagent, a flow station) reports to its parent
    // and a run's own log lives on the run page, so neither files under
    // NEEDS YOU or DONE beside the session that owns it.
    inbox_cards: v.optional(v.boolean()),
    // An agent is asking (the request names its session): a session started without memory is left out (lib/noMemory.ts).
    agent_read: v.optional(v.boolean()),
    // With inbox_cards: the stashed ones too (`-a`).
    show_all: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      return { error: "Unauthorized" };
    }
    const user = await ctx.db.get(authUserId);
    if (!user) {
      return { error: "User not found" };
    }

    const limit = args.limit ?? 10;
    const offset = args.offset ?? 0;
    const projectPath = args.project_path;
    const startTime = args.start_time;
    const endTime = args.end_time ?? Date.now();
    const query = args.query?.trim();

    const scope = await resolveReadScope(ctx, authUserId, user, {
      teamId: args.team_id,
      projectPath: args.project_path,
      allTeams: args.all_teams,
    });
    if ("error" in scope) return { error: scope.error };
    const { teamUsers, teamIds: effectiveTeamIds, ownTeamId: resolvedTeamId } = scope;
    const teamUserMap = scope.userById;
    const effectiveTeamIdSet = new Set(effectiveTeamIds.map(id => id.toString()));

    const namer = personNamer(ctx, authUserId);
    let filterUserId: string | null = null;
    if (args.mine_only) {
      filterUserId = authUserId.toString();
    } else if (args.member_name) {
      const memberNameLower = args.member_name.toLowerCase();
      const matchingMember = await findMemberByName(namer, teamUsers, memberNameLower);
      if (!matchingMember) {
        return { error: `No team member found matching "${args.member_name}"` };
      }
      filterUserId = matchingMember._id.toString();
    }

    // Label filter: the labeled set IS the candidate pool. Labels exist to park
    // old sessions, which the recency-window fetches below would miss, so when a
    // label is given we hydrate its conversations directly instead.
    let labelConvIds: Set<string> | null = null;
    let labeledConvs: NonNullable<Awaited<ReturnType<typeof ctx.db.get<"conversations">>>>[] = [];
    if (args.label) {
      const resolved = await resolveLabelConvIds(ctx, authUserId, args.label);
      if ("error" in resolved) return { error: resolved.error };
      const hydrated = await Promise.all(
        [...resolved.convIds].slice(0, 200).map((id) => ctx.db.get(id as Id<"conversations">))
      );
      labeledConvs = hydrated.filter((c): c is (typeof labeledConvs)[number] => c !== null);
      // Labels are project-bounded by default: the CLI passes cwd unless -g.
      if (args.project_path) {
        const bound = args.project_path;
        labeledConvs = labeledConvs.filter((c) =>
          projectOverlaps(bound, c.project_path) || projectOverlaps(bound, (c as any).git_root)
        );
      }
      labelConvIds = new Set(labeledConvs.map((c) => c._id.toString()));
    }

    let matchingConvIds: Set<string> | null = null;
    let queryMatchedOwnConversations: typeof ownConversations = [];
    let queryMatchedTeamConversations: typeof ownConversations = [];
    if (query && query.length >= 2) {
      // Single combined lookup (see fetchMessageSearchPool), then best-coverage
      // selection instead of a strict all-terms AND.
      const terms = parseSearchTerms(query);
      const { pool: searchResults } = await fetchMessageSearchPool(ctx, terms, {
        userId: authUserId,
        teamIds: effectiveTeamIds,
      });

      const rankedMatches = rankConversationsByCoverage(groupMessagesByConversation(searchResults, terms), terms);
      matchingConvIds = new Set(rankedMatches.map((r) => r.convId));

      const matchedConvs = await Promise.all(
        Array.from(matchingConvIds).slice(0, 25).map(async (convId) => {
          try {
            return await ctx.db.get(convId as Id<"conversations">);
          } catch {
            return null;
          }
        })
      );
      const validConvs = matchedConvs.filter((c): c is NonNullable<typeof c> => c !== null);

      // Filter own conversations by team when team is resolved
      queryMatchedOwnConversations = validConvs.filter(c => {
        if (c.user_id.toString() !== authUserId.toString()) return false;
        if (resolvedTeamId) {
          const convTeamId = ((c as any).team_id ?? (c as any).active_team_id)?.toString();
          if (!convTeamId || !effectiveTeamIdSet.has(convTeamId)) return false;
        }
        return true;
      });

      const teamUserIdSet = new Set(teamUsers.filter(u => u._id.toString() !== authUserId.toString()).map(u => u._id.toString()));
      // A message match is content: only sessions whose content may show.
      queryMatchedTeamConversations = validConvs.filter(c =>
        teamUserIdSet.has(c.user_id.toString()) && scope.contentVisible(c)
      );
    }

    const fetchLimit = query
      ? Math.min(offset + limit + 20, 100)
      : Math.min(offset + limit + 50, 200);
    // When the caller sets a date window, bound the index range itself. The
    // recency fetches below only see the newest rows per user, so an older
    // window post-filtered against them always came back empty — the range
    // has to ride by_user_updated for old windows to return their own top-N.
    const hasTimeWindow = args.start_time !== undefined || args.end_time !== undefined;
    const boundByWindow = <Q extends { gte: any; lte: any }>(q: Q): Q => {
      let qq: any = q;
      if (args.start_time !== undefined) qq = qq.gte("updated_at", args.start_time);
      if (args.end_time !== undefined) qq = qq.lte("updated_at", args.end_time);
      return qq;
    };
    let ownConversations = labelConvIds
      ? labeledConvs.filter((c) => c.user_id.toString() === authUserId.toString())
      : await ctx.db
          .query("conversations")
          .withIndex("by_user_updated", (q) => boundByWindow(q.eq("user_id", authUserId)))
          .order("desc")
          .take(fetchLimit);

    // Merge in query-matched conversations that might be older
    if (queryMatchedOwnConversations.length > 0) {
      const existingIds = new Set(ownConversations.map(c => c._id.toString()));
      const additionalConvs = queryMatchedOwnConversations.filter(c => !existingIds.has(c._id.toString()));
      ownConversations = [...ownConversations, ...additionalConvs];
    }

    // Include non-private team conversations whose team_id matches effective teams
    let teamConversations: typeof ownConversations = [];
    if (effectiveTeamIds.length > 0 && !args.mine_only) {
      const visibleTeamMembers = teamUsers.filter(u =>
        u._id.toString() !== authUserId.toString() &&
        (u.activity_visibility || "detailed") !== "hidden"
      );

      const visibleMemberIds = new Set(visibleTeamMembers.map(u => u._id.toString()));
      const isVisibleTeamConv = (c: typeof ownConversations[number]) => scope.isVisible(c);

      if (labelConvIds) {
        teamConversations = labeledConvs.filter(c =>
          visibleMemberIds.has(c.user_id.toString()) && isVisibleTeamConv(c)
        );
      } else {
        const teamMemberConvos = await Promise.all(
          visibleTeamMembers.map(async (member) => {
            const convos = await ctx.db
              .query("conversations")
              .withIndex("by_user_updated", (q) => boundByWindow(q.eq("user_id", member._id)))
              .order("desc")
              // Recency justifies 10 per member on the hot path; a dated window
              // is a deliberate archaeology query, so give it real coverage.
              .take(hasTimeWindow ? 50 : 10);
            return convos.filter(isVisibleTeamConv);
          })
        );
        teamConversations = teamMemberConvos.flat();
      }

      // Merge in query-matched team conversations that might be older than top-20
      if (queryMatchedTeamConversations.length > 0) {
        const existingTeamIds = new Set(teamConversations.map(c => c._id.toString()));
        const additionalTeam = queryMatchedTeamConversations.filter(c => !existingTeamIds.has(c._id.toString()));
        teamConversations = [...teamConversations, ...additionalTeam];
      }
    }

    const isOwnConversation = (c: typeof ownConversations[number]) => c.user_id.toString() === authUserId.toString();

    // Sessions this user OWNS belong in their feed even in --mine scope (they're
    // run by another account, so the scans above miss them when mine_only skips
    // team conversations entirely). Explicit assignment outranks default team
    // visibility — mirror computeInboxSessions. Reads the canonical owner SET
    // (session_owners), so a SECONDARY owner is included, not just the primary
    // held in the owner_user_id cache.
    const myOwnerRows = args.member_name
      ? []
      : (await ownerRowsForUser(ctx, authUserId, 50)).rows;
    const myOwnedIds = new Set<string>(
      myOwnerRows.map((r: any) => r.conversation_id.toString())
    );
    const isOwnedByMe = (c: { _id: { toString(): string } }) =>
      myOwnedIds.has(c._id.toString());

    const ownedConversations: typeof ownConversations = [];
    for (const r of myOwnerRows) {
      let conv: any = null;
      try { conv = await ctx.db.get((r as any).conversation_id); } catch { conv = null; }
      if (!conv || isOwnConversation(conv)) continue;
      ownedConversations.push(conv);
    }

    const candidateById = new Map<string, typeof ownConversations[number]>();
    for (const c of [...ownConversations, ...teamConversations, ...ownedConversations]) {
      candidateById.set(c._id.toString(), c);
    }

    let filteredConversations = [...candidateById.values()]
      .filter((c): c is typeof ownConversations[number] => {
        if (filterUserId && c.user_id.toString() !== filterUserId && !(args.mine_only && isOwnedByMe(c))) return false;
        if (labelConvIds && !labelConvIds.has(c._id.toString())) return false;
        if (c.ended_at) return false;
        if (args.agent_read && leavesNoMemory(c)) return false;
        if (args.inbox_cards && (isOrphanOrSubagent(c) || isRunLog(c))) return false;

        // Team filter: when team is resolved from directory, filter own sessions by team
        if (resolvedTeamId && isOwnConversation(c)) {
          const convTeamId = ((c as any).team_id ?? (c as any).active_team_id)?.toString();
          if (!convTeamId || !effectiveTeamIdSet.has(convTeamId)) return false;
        }
        if (startTime && c.updated_at < startTime) return false;
        if (endTime && c.updated_at > endTime) return false;
        if (matchingConvIds && !matchingConvIds.has(c._id.toString())) {
          // Also match on conversation title/subtitle
          const titleText = [c.title, c.subtitle].filter(Boolean).join(" ").toLowerCase();
          const queryLower = query?.toLowerCase() || "";
          const queryTerms = queryLower.split(/\s+/).filter(w => w.length > 1);
          const titleMatch = queryTerms.length > 0 && queryTerms.every(w => titleText.includes(w));
          if (!titleMatch) return false;
        }
        return true;
      })
      .sort((a, b) => b.updated_at - a.updated_at);
    // The inbox's own cards leave out what the caller stashed, a teammate's row
    // they put away included (inbox_hides), as `cast sessions` and the board do.
    if (args.inbox_cards && !args.show_all) {
      const hidden = await viewerHiddenConversationIds(ctx, authUserId);
      const stashed = await Promise.all(filteredConversations.map(async (c) =>
        (!isOwnConversation(c) && !isOwnedByMe(c) && hidden.has(c._id.toString())) || stashedForViewer(ctx, authUserId, c)));
      filteredConversations = filteredConversations.filter((_, i) => !stashed[i]);
    }

    const now = Date.now();
    const classifier = cliSessionClassifier(ctx, now);
    const liveStatusMap = new Map<string, string | undefined>();
    const managedMap = new Map<string, any>();
    for (const conv of filteredConversations) {
      const managed = await classifier.managedFor(conv);
      if (managed) managedMap.set(conv._id.toString(), managed);
      if (classifier.isLiveManaged(managed)) {
        liveStatusMap.set(conv._id.toString(), managed.agent_status);
      }
    }
    if (args.live_only) {
      filteredConversations = filteredConversations.filter(c => liveStatusMap.has(c._id.toString()));
    }

    const stateFilter = normalizeWorkStateFilter(args.state);
    if (stateFilter === "pinned") {
      filteredConversations = filteredConversations.filter(c => !!c.inbox_pinned_at);
    } else if (stateFilter === "hibernated") {
      filteredConversations = filteredConversations.filter(c => managedMap.get(c._id.toString())?.agent_status === "hibernated");
    } else if (stateFilter === "live") {
      filteredConversations = filteredConversations.filter(c => liveStatusMap.has(c._id.toString()));
    } else if (stateFilter) {
      // A work_state filter needs every candidate classified before paginating.
      const matching: typeof filteredConversations = [];
      for (const c of filteredConversations) {
        if ((await classifier.classify(c)).work_state === stateFilter) matching.push(c);
      }
      filteredConversations = matching;
    }

    const allConversations = filteredConversations.slice(offset, offset + Math.min(limit, 100));

    // Rows are classified as they are built below (cached if a state filter
    // above already classified the full set). Keeps the no-filter feed —
    // including the daemon's stable-context build — bounded to ~limit
    // awaiting_input reads.

    const results: Array<{
      id: string;
      session_id: string;
      title: string;
      subtitle: string | null;
      project_path: string | null;
      updated_at: string;
      message_count: number;
      agent_type?: string;
      is_live?: boolean;
      agent_status?: string;
      work_state?: WorkState;
      is_unresponsive?: boolean;
      awaiting_input?: boolean;
      // The agent owner a wait is with, under the owners model (cliSessionClassifier rowFields).
      with_owner?: string;
      is_killed?: boolean;
      is_completed?: boolean;
      recency_rank?: RecencyRank;
      is_pinned?: boolean;
      // The pinned state's declared status: `--until done` reads a done pin parked dormant as done (sessionsUntil).
      thread_state_status?: string | null;
      // Waiting in the work queue: `--until` keeps waiting on it (sessionsUntil).
      start_queued?: boolean;
      user?: { name: string | null; email: string | null };
      // Second-party owner (the member responsible for steering), when set.
      owner?: { name: string | null; email: string | null };
      owned_by_me?: boolean;
      preview: Array<{
        line: number;
        role: string;
        content: string;
        tool_calls_count?: number;
        tool_results_count?: number;
      }>;
      // Last few real prose messages — what the session is doing NOW. The head
      // preview alone misrepresents long sessions by their founding prompt.
      tail?: Array<{ line: number; role: string; content: string }>;
      idle_summary?: string;
      recent_files?: string[];
      worktree?: string;
      git_branch?: string;
      machine?: string;
      last_activity_at?: string;
      workspace?: string;
      team?: string;
    }> = [];

    // Machine label per unique (runner, device) pair, so a card names the
    // machine a session runs on. A session on another machine cannot be the
    // author of local working-tree edits — without this line agents guess.
    const deviceLabels = new Map<string, string>();
    for (const conv of allConversations) {
      const devId = (conv as any).owner_device_id as string | undefined;
      if (!devId) continue;
      const key = `${conv.user_id.toString()}:${devId}`;
      if (deviceLabels.has(key)) continue;
      const device = await ctx.db
        .query("devices")
        .withIndex("by_user_device", (q: any) => q.eq("user_id", conv.user_id).eq("device_id", devId))
        .first();
      if (device?.label) deviceLabels.set(key, device.label);
    }

    // Only load messages for conversations in the final result set, and only
    // for sessions whose content the caller may read: a teammate's session
    // shared as a summary shows its title and summary, never its messages.
    for (const conv of allConversations) {
      const readsContent = scope.contentVisible(conv);
      const messages = readsContent
        ? await ctx.db
            .query("messages")
            .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conv._id))
            .order("asc")
            .take(6)
        : [];

      let firstUserMessage = "";
      for (const msg of messages) {
        const hasToolResults = msg.tool_results && msg.tool_results.length > 0;
        if (msg.role === "user" && !hasToolResults) {
          const text = msg.content?.trim();
          if (text) {
            firstUserMessage = clipText(text, 120);
            if (text.length > 120) firstUserMessage += "...";
            break;
          }
        }
      }

      const title = conv.title
        || firstUserMessage
        || (conv.slug ? formatSlugAsTitle(conv.slug) : null)
        || "New Session";

      const preview: Array<{
        line: number;
        role: string;
        content: string;
        tool_calls_count?: number;
        tool_results_count?: number;
      }> = [];

      let lineNum = 0;
      for (const msg of messages) {
        lineNum++;
        if (msg.role === "user") {
          const hasToolResults = msg.tool_results && msg.tool_results.length > 0;
          if (!hasToolResults && msg.content?.trim()) {
            let content = msg.content.trim();
            if (content.length > 200) content = clipText(content, 200) + "...";
            preview.push({
              line: lineNum,
              role: "user",
              content,
            });
          }
        } else if (msg.role === "assistant" && preview.length > 0) {
          let content = msg.content?.trim() || "";
          if (!content) continue;
          if (content.length > 60) content = clipText(content, 60) + "...";
          preview.push({
            line: lineNum,
            role: "assistant",
            content,
            tool_calls_count: msg.tool_calls?.length,
            tool_results_count: msg.tool_results?.length,
          });
          if (preview.length >= 6) break;
        }
      }

      // Activity tail: newest real prose (user text or assistant text), with
      // ordinals that line up with `cast read <id> <line>`. Skipped for rows
      // short enough that the head preview already covers them.
      const headPreview = preview.slice(0, 2);
      const headMaxLine = headPreview.length > 0 ? headPreview[headPreview.length - 1].line : 0;
      const totalMessages = conv.message_count || 0;
      const recentMsgs = readsContent
        ? await ctx.db
            .query("messages")
            .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conv._id))
            .order("desc")
            .take(12)
        : [];
      const lastActivityAt = recentMsgs[0]?.timestamp;
      const tail: Array<{ line: number; role: string; content: string }> = [];
      for (let i = 0; i < recentMsgs.length && tail.length < 2; i++) {
        const msg = recentMsgs[i];
        const line = Math.max(1, totalMessages - i);
        if (line <= headMaxLine) break;
        if (msg.role !== "user" && msg.role !== "assistant") continue;
        if (msg.tool_results && msg.tool_results.length > 0) continue;
        const text = msg.content?.trim();
        if (!text) continue;
        // A compaction's summary is no one's words; the tail shows the answer before it.
        if (isCompactionSummaryMessage(text)) continue;
        // Collapse whitespace: the tail is a one-line snippet on a card, and
        // raw newlines from long assistant turns would break the card layout.
        const flat = text.replace(/\s+/g, " ");
        tail.unshift({
          line,
          role: msg.role,
          content: flat.length > 200 ? clipText(flat, 200) + "..." : flat,
        });
      }

      const owner = teamUserMap.get(conv.user_id.toString()) || (conv.user_id.toString() === authUserId.toString() ? user : null);
      const isOwnConv = conv.user_id.toString() === authUserId.toString();

      // Second-party owner display (distinct from `owner` above, which is the
      // RUNNER — historical local name). Owner docs are usually teammates and
      // already loaded; fall back to a direct get for cross-team edge cases.
      const sessionOwnerId = (conv as any).owner_user_id?.toString();
      let sessionOwner: { name: string | null; email: string | null } | undefined;
      if (sessionOwnerId) {
        const ownerDoc =
          teamUserMap.get(sessionOwnerId) ||
          (sessionOwnerId === authUserId.toString() ? user : await ctx.db.get((conv as any).owner_user_id as Id<"users">));
        if (ownerDoc) sessionOwner = { name: emailHidden(ownerDoc) ? await namer.name(ownerDoc) : ownerDoc.name || null, email: await namer.address(ownerDoc) };
      }

      results.push({
        id: conv._id,
        session_id: conv.session_id,
        title,
        subtitle: conv.subtitle || null,
        project_path: conv.project_path || null,
        updated_at: new Date(conv.updated_at).toISOString(),
        message_count: conv.message_count || 0,
        agent_type: conv.agent_type,
        ...(await classifier.rowFields(conv)),
        is_pinned: !!conv.inbox_pinned_at,
        thread_state_status: conv.thread_state_status ?? null,
        start_queued: conv.start_queue_key != null,
        user: !isOwnConv && owner ? { name: emailHidden(owner) ? await namer.name(owner) : owner.name || null, email: await namer.address(owner) } : undefined,
        ...(sessionOwner ? { owner: sessionOwner } : {}),
        ...(sessionOwnerId === authUserId.toString() ? { owned_by_me: true } : {}),
        // With a tail present the head shrinks to the goal + first reply; a
        // short row (no tail beyond the head) keeps the old 4-message preview.
        preview: tail.length > 0 ? headPreview : preview.slice(0, 4),
        ...(tail.length > 0 ? { tail } : {}),
        ...(conv.idle_summary ? { idle_summary: conv.idle_summary } : {}),
        ...(readsContent && conv.recent_files && conv.recent_files.length > 0 ? { recent_files: conv.recent_files } : {}),
        ...((conv as any).worktree_name &&
        (conv as any).worktree_status !== "merged" &&
        (conv as any).worktree_status !== "archived"
          ? { worktree: (conv as any).worktree_name }
          : {}),
        ...(conv.git_branch ? { git_branch: conv.git_branch } : {}),
        ...((conv as any).owner_device_id && deviceLabels.get(`${conv.user_id.toString()}:${(conv as any).owner_device_id}`)
          ? { machine: deviceLabels.get(`${conv.user_id.toString()}:${(conv as any).owner_device_id}`) }
          : {}),
        ...(lastActivityAt ? { last_activity_at: new Date(lastActivityAt).toISOString() } : {}),
        ...scopeLabels(scope, conv),
      });
    }

    return {
      conversations: await withDistinctShortIds(ctx, results),
      scope: projectPath || "global",
    };
  },
});

export const listProjectHashes = query({
  args: { api_token: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) throw new Error("Not authenticated");

    const conversations = await ctx.db
      .query("conversations")
      .withIndex("by_user_id", (q) => q.eq("user_id", authUserId))
      .take(args.limit || 100);

    const hashes = new Map<string, { count: number; sample_title: string | null }>();
    for (const conv of conversations) {
      const hash = conv.project_hash || "__no_project__";
      const existing = hashes.get(hash);
      if (existing) {
        existing.count++;
      } else {
        hashes.set(hash, { count: 1, sample_title: conv.title || null });
      }
    }

    return Array.from(hashes.entries())
      .map(([hash, data]) => ({ hash, count: data.count, sample_title: data.sample_title }))
      .sort((a, b) => b.count - a.count);
  },
});

export const deleteByProjectHash = mutation({
  args: { project_hash: v.string(), api_token: v.optional(v.string()), conv_id: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) throw new Error("Not authenticated");

    let convId: Id<"conversations"> | null = null;
    if (args.conv_id) {
      // Continuation branch: the id is client-supplied, so prove ownership
      // before deleting anything. Deletion is owner-only — team visibility
      // never grants it.
      const cid = ctx.db.normalizeId("conversations", args.conv_id);
      const conv = cid ? await ctx.db.get(cid) : null;
      if (!conv) return { deleted: 0, hasMore: false, conv_id: null };
      if (conv.user_id.toString() !== authUserId.toString()) {
        throw new Error("Not authorized");
      }
      convId = conv._id;
    } else {
      const convs = await ctx.db
        .query("conversations")
        .withIndex("by_user_id", (q) => q.eq("user_id", authUserId))
        .take(100);
      const conv = convs.find(c => c.project_hash === args.project_hash);
      if (!conv) return { deleted: 0, hasMore: false, conv_id: null };
      convId = conv._id;
    }

    const msgs = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", convId))
      .take(50);

    for (const m of msgs) await ctx.db.delete(m._id);
    await forgetNarrative(ctx, convId);

    const hasMoreMsgs = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", convId))
      .first();

    if (!hasMoreMsgs) {
      const doc = await ctx.db.get(convId);
      if (doc) await releaseDeadParentChildrenLater(ctx, doc);
      if (doc) await dropHeldStart(ctx, doc);
      if (doc) await keepIdOffTemporaryList(ctx, doc);
      await ctx.db.delete(convId);
      return { deleted: 1, hasMore: false, conv_id: null };
    }
    return { deleted: 0, hasMore: true, conv_id: convId };
  },
});

export const getMessageCountsForReconciliation = query({
  args: {
    session_ids: v.array(v.string()),
    // Daemon-side hints: { session_id (local JSONL UUID) → conversation_id it's
    // already bound to }. Necessary because `conversations.session_id` only
    // stores the FIRST UUID a conversation was bound to; resumed sessions get
    // new JSONL UUIDs that never appear on any conversation row, so the
    // by_session_id index returns nothing and the daemon's reconciliation
    // would falsely flag them as `missing_backend` and reset their sync
    // position — the storm fix.
    conversation_id_hints: v.optional(
      v.array(
        v.object({
          session_id: v.string(),
          conversation_id: v.id("conversations"),
        })
      )
    ),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) {
      throw new Error("Authentication required");
    }

    // `refused` marks a session createConversation will never accept from this
    // account (its owner deleted it, or it moved to another account). The
    // daemon skips those instead of resetting their read position: an absent
    // row read as `missing_backend`, and every pass re-read the whole
    // transcript into the same refusal (one user's 17 deleted sessions made
    // ~200 refused creates an hour on 2026-12-01).
    const results: Array<{
      session_id: string;
      conversation_id: string;
      message_count: number;
      updated_at: number;
      refused?: "deleted" | "moved";
    }> = [];

    const hintMap = new Map<string, Id<"conversations">>();
    for (const hint of args.conversation_id_hints ?? []) {
      hintMap.set(hint.session_id, hint.conversation_id);
    }

    for (const sessionId of args.session_ids.slice(0, 100)) {
      const hintedConvId = hintMap.get(sessionId);
      const conv = hintedConvId
        ? await ctx.db.get(hintedConvId)
        : await ctx.db
            .query("conversations")
            .withIndex("by_session_id", (q) => q.eq("session_id", sessionId))
            .first();

      if (conv && !isExpiredTemporary(conv) && conv.user_id.toString() === authUserId.toString()) {
        results.push({
          session_id: sessionId,
          conversation_id: conv._id,
          message_count: conv.message_count || 0,
          updated_at: conv.updated_at || conv._creationTime,
        });
        continue;
      }
      const refused = await isDeletedSession(ctx, authUserId, sessionId)
        ? "deleted" as const
        : await conversationMovedAwayFrom(ctx, authUserId.toString(), sessionId, (c) => isSessionOwner(ctx, c._id, authUserId))
          ? "moved" as const
          : null;
      if (refused) results.push({ session_id: sessionId, conversation_id: "", message_count: 0, updated_at: 0, refused });
    }

    return results;
  },
});

// Teammates' conversations updated after `since`: one bounded, newest-first
// range per visible member on by_team_user_updated (the viewer and hidden
// members are skipped, and the index bound means rows older than `since` are
// never read). Fanning out per member instead of scanning the whole team keeps
// the viewer's OWN rows out of the read set, so a live subscriber never re-runs
// on the viewer's own heartbeats, and it reuses the index the team feed pages
// on. `perMember(memberCount)` caps reads per member so total work is bounded
// regardless of team size.
export async function collectTeammateConversationsSince(
  ctx: Pick<QueryCtx, "db">,
  teamId: Id<"teams">,
  viewerId: Id<"users">,
  since: number,
  perMember: (memberCount: number) => number,
) {
  const feedFilter = await createTeamFeedFilter(ctx, teamId);
  const visibleMembers = feedFilter.memberships.filter((m) =>
    m.user_id.toString() !== viewerId.toString() &&
    currentMembershipVisibility(m) !== "hidden"
  );
  const take = Math.max(1, perMember(visibleMembers.length));
  const perMemberRows = await Promise.all(
    visibleMembers.map((m) =>
      ctx.db
        .query("conversations")
        .withIndex("by_team_user_updated", (q) =>
          q.eq("team_id", teamId).eq("user_id", m.user_id).gt("updated_at", since)
        )
        .order("desc")
        .take(take)
        .then((rows) => rows.filter((c) => feedFilter.isVisible(c)))
    )
  );
  return { feedFilter, visibleMembers, rows: perMemberRows.flat() };
}

// Total doc reads one unread recount may spend across all teammates. The badge
// is a count, not a list: when a member has more than their share of unread
// rows the number saturates rather than the query scanning further.
export const TEAM_UNREAD_MAX_READS = 100;

// Sidebar "Feed" badge: teammates' feed-visible conversations updated since the
// viewer last opened the feed (markTeamConversationsSeen). A live subscription
// on every connected client, so the read set must stay small: only rows past
// the viewer's read mark are read, and never the viewer's own.
export const getTeamUnreadCount = query({
  args: {
    teamId: v.optional(v.id("teams")),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return 0;
    }
    const user = await ctx.db.get(userId);
    if (!user) {
      return 0;
    }

    const requestedTeamId = args.teamId || user.active_team_id;
    const effectiveTeamId = requestedTeamId
      ? await resolveInboxTeamScope(ctx, userId, requestedTeamId)
      : null;
    if (!effectiveTeamId) {
      return 0;
    }

    const lastSeen = user.team_conversations_last_seen || 0;
    const { rows } = await collectTeammateConversationsSince(
      ctx, effectiveTeamId, userId, lastSeen,
      (members) => Math.max(3, Math.floor(TEAM_UNREAD_MAX_READS / Math.max(members, 1))),
    );
    return rows.length;
  },
});


export const markTeamConversationsSeen = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    await ctx.db.patch(userId, {
      team_conversations_last_seen: Date.now(),
    });

    return { success: true };
  },
});


// Debug function to investigate why a conversation isn't showing in team feed
export const debugConversationVisibility = query({
  args: {
    conversation_id: v.id("conversations"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { error: "Not authenticated" };

    const user = await ctx.db.get(userId);
    if (!user) return { error: "User not found" };

    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return { error: "Conversation not found" };
    // A debugging read of someone's sharing setup (owner email, paths,
    // mappings): the conversation's own owner, or staff. Anyone else gets the
    // same answer as for an id that does not exist.
    if (!isStaff(user) && !(await isConversationOwner(ctx, userId, conversation))) {
      return { error: "Conversation not found" };
    }

    const convOwner = await ctx.db.get(conversation.user_id);

    // Get the team this conversation belongs to
    const convTeam = conversation.team_id ? await ctx.db.get(conversation.team_id) : null;

    // Get the user's active team
    const userTeamId = user.team_id;
    const userTeam = userTeamId ? await ctx.db.get(userTeamId) : null;

    // Check team membership for conversation owner
    const ownerTeamMembership = convOwner && userTeamId
      ? await ctx.db
          .query("team_memberships")
          .withIndex("by_user_team", (q) => q.eq("user_id", conversation.user_id).eq("team_id", userTeamId))
          .first()
      : null;

    // Check directory mappings for the owner
    const ownerMappings = userTeamId
      ? await ctx.db
          .query("directory_team_mappings")
          .withIndex("by_user_team", (q) => q.eq("user_id", conversation.user_id).eq("team_id", userTeamId))
          .collect()
      : [];

    const projectPath = conversation.git_root || conversation.project_path;
    const isProjectMapped = ownerMappings.some(
      m => projectPath && (projectPath === m.path_prefix || projectPath.startsWith(m.path_prefix + "/"))
    );

    return {
      conversation: {
        _id: conversation._id,
        title: conversation.title,
        team_id: conversation.team_id,
        user_id: conversation.user_id,
        is_private: conversation.is_private,
        project_path: conversation.project_path,
        git_root: conversation.git_root,
      },
      convOwner: convOwner ? {
        _id: convOwner._id,
        name: convOwner.name,
        team_id: convOwner.team_id,
      } : null,
      convTeam: convTeam ? { _id: convTeam._id, name: convTeam.name } : null,
      currentUser: {
        _id: user._id,
        team_id: user.team_id,
      },
      userTeam: userTeam ? { _id: userTeam._id, name: userTeam.name } : null,
      checks: {
        teamsMatch: conversation.team_id?.toString() === user.team_id?.toString(),
        ownerInTeam: !!ownerTeamMembership,
        ownerVisibility: ownerTeamMembership?.visibility || "no membership",
        ownerHasMappings: ownerMappings.length > 0,
        projectPath,
        isProjectMapped,
        wouldShowWithPermissiveDefault: ownerMappings.length === 0 || isProjectMapped,
      },
    };
  },
});

export const getConversationMeta = query({
  args: {
    conversation_id: v.id("conversations"),
    share_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      return null;
    }

    // OG-unfurl meta. The caller (bot-meta middleware) is unauthenticated, so
    // this resolves to "shared" only when the unfurled URL PRESENTED the share
    // token (?share=) — a bare conversation id reveals nothing, shared link or
    // not, because ids circulate far more freely than links (issue #27).
    // /share/<token> URLs unfurl via getSharedConversationMeta instead. An
    // authed viewer (owner/team) also passes. Mirrors that query's shape (no
    // project_path).
    const viewerId = await getAuthUserId(ctx);
    const level = await checkConversationAccess(ctx, viewerId, conversation, args.share_token);
    if (level === "denied") {
      return null;
    }

    const user = await ctx.db.get(conversation.user_id);

    // Names in the text are rewritten for a link holder before the preview is clipped from it.
    const messages = await publicTranscriptMessages(ctx, conversation, level, await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) =>
        q.eq("conversation_id", args.conversation_id)
      )
      .order("asc")
      .take(10));

    let firstUserMessage = "";
    for (const msg of messages) {
      const hasToolResults = msg.tool_results && msg.tool_results.length > 0;
      if (msg.role === "user" && !hasToolResults) {
        const text = msg.content?.trim();
        if (text) {
          firstUserMessage = clipText(text, 200);
          if (text.length > 200) firstUserMessage += "...";
          break;
        }
      }
    }

    const title = conversation.title
      || firstUserMessage
      || (conversation.slug ? formatSlugAsTitle(conversation.slug) : null)
      || "Coding Session";

    // idle_summary is the purpose-built one-liner (same preference as the
    // session card's sessionCardSummary); subtitle is a multi-bullet block, so
    // only its first bullet fits a link preview.
    const description = conversation.idle_summary?.trim()
      || conversation.subtitle?.split("\n").find((l) => l.trim())?.trim().replace(/^[-*]\s+/, "")
      || (conversation.title ? firstUserMessage : null)
      || `${conversation.message_count || 0} messages${publicPersonName(user) ? ` by ${publicPersonName(user)}` : ""}${conversation.project_path ? ` in ${conversation.project_path.split("/").pop()}` : ""}`;

    return {
      title,
      description,
      author: publicPersonName(user),
      message_count: conversation.message_count || 0,
    };
  },
});

export const getConversationMention = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return null;
    // Mention-pill enrichment leaks idle_summary/model/status/project_path.
    // Gate on real access — routing team_id is not a read grant.
    const viewerId = await getAuthUserId(ctx);
    if ((await checkConversationAccess(ctx, viewerId, conversation)) === "denied") {
      return null;
    }
    return {
      _id: conversation._id,
      title: conversation.title || "Session",
      message_count: conversation.message_count || 0,
      project_path: conversation.project_path || null,
      model: conversation.model || null,
      status: conversation.status || null,
      updated_at: conversation.updated_at || conversation._creationTime,
      idle_summary: conversation.idle_summary || null,
      agent_type: conversation.agent_type || null,
    };
  },
});


export const setParentConversation = mutation({
  args: {
    conversation_id: v.id("conversations"),
    parent_conversation_id: v.id("conversations"),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || conv.user_id !== userId) throw new Error("Not found");
    if (conv.parent_conversation_id) return;
    if (args.parent_conversation_id === args.conversation_id) return;
    // The parent must be the caller's too (linkSessions' rule): a link to
    // someone else's conversation surfaces its title in the caller's lists.
    const parent = await ctx.db.get(args.parent_conversation_id);
    if (!parent || !(await isConversationOwner(ctx, userId, parent))) throw new Error("Not found");
    const isSubagent = !conv.parent_message_uuid;
    await ctx.db.patch(args.conversation_id, {
      parent_conversation_id: args.parent_conversation_id,
      is_subagent: isSubagent || undefined,
      ...inheritNoMemory(parent),
    });
  },
});

export const backfillIsSubagent = mutation({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const batchSize = args.limit ?? 200;
    const result = await ctx.db
      .query("conversations")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .paginate({ numItems: batchSize, cursor: args.cursor ?? null });

    let patched = 0;
    for (const conv of result.page) {
      if (conv.is_subagent !== undefined) continue;
      if (conv.parent_conversation_id && !conv.parent_message_uuid) {
        await ctx.db.patch(conv._id, { is_subagent: true });
        patched++;
      }
    }
    const nextCursor = !result.isDone ? result.continueCursor : null;
    return { scanned: result.page.length, patched, nextCursor };
  },
});


export const getConversationsBySessionIds = query({
  args: {
    api_token: v.string(),
    session_ids: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) return { error: "Unauthorized" };

    const results: Array<{
      conversation_id: string;
      session_id: string;
      title: string;
      subtitle: string | null;
      message_count: number;
      updated_at: string;
      preview: string | null;
      agent_type: string | null;
      project_path: string | null;
    }> = [];

    for (const sessionId of args.session_ids.slice(0, 100)) {
      // An agent's session id first; a conversation id (a role's standing session, as the org template bind names it) resolves too.
      const conv = (await findConversationBySessionReference(ctx as any, sessionId, authUserId)) ?? (await findConversationByAnyRef(ctx as any, sessionId, authUserId));
      if (!conv) continue;

      let preview: string | null = null;
      const msgs = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conv._id))
        .take(3);
      const firstUser = msgs.find((m) => m.role === "user" && m.content);
      if (firstUser) {
        preview = typeof firstUser.content === "string"
          ? clipText(firstUser.content, 200)
          : null;
      }

      const title = conv.title || (preview ? preview.slice(0, 80) : "New Session");

      results.push({
        conversation_id: conv._id.toString(),
        session_id: sessionId,
        title,
        subtitle: conv.subtitle || null,
        message_count: conv.message_count ?? 0,
        updated_at: conv.updated_at
          ? new Date(conv.updated_at).toISOString()
          : new Date(conv._creationTime).toISOString(),
        preview,
        agent_type: conv.agent_type || null,
        project_path: conv.project_path || null,
      });
    }

    return { conversations: results };
  },
});

// ---- Shared inbox-session builders --------------------------------------
// Used by BOTH listInboxSessions (the live, windowed subscription) and
// listInboxSessionsPaginated (the additive completeness-floor crawl). Extracted
// so the two queries emit BYTE-IDENTICAL enriched rows — schema drift between
// the live channel and the crawl would clobber rich rows with thin ones when the
// store overlays by id (sessions sync is isDelta). See inbox_no_authoritative_sessions_floor.
// How far back a session's last activity (updated_at), or its dismiss/stash
// stamp, may be and still be PROACTIVELY pulled into the inbox. ONE source:
// the shared recency horizon the replica's selection (inWorkingSet) applies,
// so the scan and the selection can never disagree at the horizon. This is a
// fetch bound only: the client deliberately never prunes — its sessions cache
// is isDelta (never-prune), so anything already cached, or opened on demand
// via click/search (injectSession), stays. Pinned sessions keep their own
// window and are unaffected.
const INBOX_SESSION_WINDOW_MS = WORKING_SET_RECENCY_MS;
const INBOX_DISMISSED_WINDOW_MS = WORKING_SET_RECENCY_MS;

// Bounds on the team-mode ("team scope") candidate scan. The board pulls each
// teammate's recent team-visible sessions; caps keep a single recompute within
// the isolate's read budget even for a large team. Teams are small in practice,
// so these are generous — a per-member overflow just means the oldest of that
// member's recent sessions wait for the client's paginated crawl (not built yet
// for team scope; acceptable for the recency-windowed board).
const TEAM_INBOX_MEMBER_CAP = 50;
const TEAM_INBOX_PER_MEMBER_CAP = 60;
// Row caps of the five personal windows. Each window reads cap + 1 so overflow
// costs one row and names itself in `truncated` (sync-convergence C2). Single
// source: the shared caps the replica's selection also applies (C4).
const INBOX_WINDOW_CAP = INBOX_WINDOW_CAPS.recent;
// How many of my owner rows the scan reads to answer ownership for the
// candidates the owner window (INBOX_WINDOW_CAP) missed. One db call; owner
// rows are small, so the bound is on documents read, well inside a query's.
const INBOX_OWNER_LOOKUP_CAP = 2000;
// How many of those candidates are read one by one before the range is.
const INBOX_OWNER_ROW_READS = 150;
// Pinned rows are a deliberate, bounded set (INBOX_PINNED_CAP, inboxProjection.ts):
// the window reads newest-first so the newest pins win, and the pin writers
// refuse past the cap so the limit is enforced where the user can see it.
// Pinned rows past the newest N skip the per-row children scan in non-show-all
// base executions (children are not counted; this was the read that hit the
// system-operation limit on the census).
const INBOX_PINNED_CHILDREN_SCAN = 20;

type InboxSessionMaps = {
  agentStatusMap: Map<string, AgentStatus>;
  agentStatusUpdatedAtMap: Map<string, number>;
  // The settle's own facts next to the status (ct-49533): whether it came from
  // a lifecycle event rather than a turn ending, and which turn it belongs to.
  // One map because both are read off the same managed row at the same instant.
  settleFactsMap: Map<string, { boundary: boolean; turnCompletedAt?: number }>;
  hibernatedAtMap: Map<string, number>;
  tmuxSessionMap: Map<string, string>;
  sdkBackendConvIds: Set<string>; // managed_sessions.backend === "sdk"
  permissionModeMap: Map<string, string>;
  agentStartedAtMap: Map<string, number>;
  // The daemon's last verified open-task report per conversation (see
  // shared/contracts/openTasks): the "↳ Background …" rows the inbox draws
  // without messages, and what vouches for a "waiting" status past the decay.
  openTasksMap: Map<string, { tasks: any[]; at: number }>;
  liveConvIds: Set<string>;
  userDaemonAlive: boolean;
  // The time terms behind liveConvIds / userDaemonAlive, kept so the projection
  // can re-evaluate liveness at a later instant (bucket_stale_at) without a
  // read: newest heartbeat per conversation, and newest across the user's rows.
  lastHeartbeatMap: Map<string, number>;
  latestHeartbeat: number | undefined;
};

// A daemon whose newest heartbeat is inside this window is "alive" for the
// fallback that keeps a quiet, statusless row connected (see daemonAlive below).
const USER_DAEMON_ALIVE_MS = 6 * 60 * 1000;
// …and only rows updated inside this window ride that fallback.
const CONV_DAEMON_ALIVE_MS = 10 * 60 * 1000;

function heartbeatAliveAt(maps: Pick<InboxSessionMaps, "lastHeartbeatMap">, cid: string, now: number): boolean {
  const hb = maps.lastHeartbeatMap.get(cid);
  return hb !== undefined && now - hb < HEARTBEAT_ALIVE_MS;
}

function userDaemonAliveAt(maps: Pick<InboxSessionMaps, "latestHeartbeat">, now: number): boolean {
  return maps.latestHeartbeat !== undefined && now - maps.latestHeartbeat < USER_DAEMON_ALIVE_MS;
}

function noteHeartbeat(maps: Pick<InboxSessionMaps, "lastHeartbeatMap" | "liveConvIds">, cid: string, lastHeartbeat: number | undefined, now: number): void {
  if (typeof lastHeartbeat !== "number") return;
  const prev = maps.lastHeartbeatMap.get(cid);
  if (prev === undefined || lastHeartbeat > prev) maps.lastHeartbeatMap.set(cid, lastHeartbeat);
  if (heartbeatAliveAt(maps, cid, now)) maps.liveConvIds.add(cid);
}

// Whether the daemon's open-task report vouches for a "waiting" on this
// conversation right now (non-empty, daemon heartbeating) — the fifth
// trustedAgentStatus arg.
function verifiedWaitingFor(maps: Pick<InboxSessionMaps, "openTasksMap" | "liveConvIds"> & Partial<Pick<InboxSessionMaps, "lastHeartbeatMap">>, cid: string, now: number): boolean {
  const rep = maps.openTasksMap.get(cid);
  return openTasksVouchForWaiting(rep?.at, rep?.tasks.length ?? 0, isLiveAt(maps, cid, now));
}

// Build the per-user managed-session maps once, then look up by conversation id.
async function buildUserSessionMaps(
  ctx: any,
  userId: Id<"users">,
  now: number,
): Promise<InboxSessionMaps> {
  return sessionMapsFromManagedRows(await managedRowsOf(ctx, userId, now), now);
}

// Liveness maps for a NAMED set of conversations, for a caller that asked for
// specific sessions (`cast sessions <id> -w`). Same facts buildUserSessionMaps
// derives, read per conversation instead of over every managed_sessions row the
// user has: a watch on two sessions re-ran on every heartbeat of every session
// the user ran and read ~2,000 documents a run, 3.5 of the backend's 32 cores
// on 2026-10-02 (ct-53363). Covers the named rows and the children enrichment
// reads for them (the same newest-20 range enrichInboxSessionRow takes), keeps
// only the viewer's own managed rows exactly as the user-wide read does, and
// takes the user's daemon liveness from the user row (see below).
// Teammates read per named lead. The full scan pools every teammate its
// windows hold; a lead with more live teammates than this is beyond any team
// the product spawns.
const NAMED_TEAMMATE_CAP = 50;

export async function buildNamedSessionMaps(
  ctx: any,
  userId: Id<"users">,
  convs: any[],
  now: number,
): Promise<{ maps: InboxSessionMaps; children: any[] }> {
  // Two links make a child: parent_conversation_id (subagents, orphans, the
  // range enrichment reads) and spawned_by_conversation_id (agent team
  // teammates, whose asks surface on the lead through rollupParentIdOf).
  const childLists = await Promise.all(convs.flatMap((conv: any) => [
    ctx.db
      .query("conversations")
      .withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", conv._id))
      .order("desc")
      .take(20),
    ctx.db
      .query("conversations")
      .withIndex("by_spawned_by", (q: any) => q.eq("spawned_by_conversation_id", conv._id))
      .order("desc")
      .take(NAMED_TEAMMATE_CAP),
  ]));
  const covered = new Map<string, any>();
  for (const c of [...convs, ...childLists.flat()]) covered.set(c._id.toString(), c);
  const uid = userId.toString();
  // Whether the user's daemon is alive comes from the daemon's own beat on the
  // user row (users.daemonHeartbeat writes it at most every 50 s), never from
  // the newest managed_sessions heartbeat. That newest row is the top of an
  // index every session heartbeat moves, so reading it made every named watch
  // re-run on every heartbeat of every session the user ran: 16.8 full runs a
  // second and the busiest hours at 88 to 92% CPU on 2026-10-12 to 14
  // (ct-56547). The two agree whenever the daemon is beating its sessions; they
  // differ only for a daemon alive with no session heartbeating, where the
  // daemon's own beat is the truer answer to "is the daemon alive".
  const [user, rowLists] = await Promise.all([
    ctx.db.get(userId),
    Promise.all([...covered.values()].map((c: any) => ctx.db
      .query("managed_sessions")
      .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", c._id))
      .collect())),
  ]);
  const own = rowLists.flat().filter((s: any) => s.user_id?.toString() === uid);
  return { maps: sessionMapsFromManagedRows(own, now, user?.daemon_last_seen), children: childLists.flat() };
}

// The one derivation of InboxSessionMaps from managed_sessions rows, shared by
// the user-wide and the named reads so the two cannot classify a row apart.
// `userLatestHeartbeat` is the newest heartbeat over ALL the user's rows when
// the caller read fewer than all of them.
export function sessionMapsFromManagedRows(
  managedSessions: any[],
  now: number,
  userLatestHeartbeat?: number,
): InboxSessionMaps {
  const liveConvIds = new Set<string>();
  const lastHeartbeatMap = new Map<string, number>();
  let latestHeartbeat: number | undefined;
  for (const s of managedSessions) {
    // Only a daemon's heartbeat vouches for the user's other sessions; a
    // hosted row's heartbeat is a running turn and stays on its own row.
    if (isDaemonManagedRow(s) && typeof s.last_heartbeat === "number" && (latestHeartbeat === undefined || s.last_heartbeat > latestHeartbeat)) {
      latestHeartbeat = s.last_heartbeat;
    }
    if (s.conversation_id) noteHeartbeat({ lastHeartbeatMap, liveConvIds }, s.conversation_id.toString(), s.last_heartbeat, now);
  }

  const agentStatusMap = new Map<string, any>();
  const agentStatusUpdatedAtMap = new Map<string, number>();
  const settleFactsMap = new Map<string, { boundary: boolean; turnCompletedAt?: number }>();
  const hibernatedAtMap = new Map<string, number>();
  const tmuxSessionMap = new Map<string, string>();
  const sdkBackendConvIds = new Set<string>();
  const permissionModeMap = new Map<string, string>();
  const agentStartedAtMap = new Map<string, number>();
  const openTasksMap = new Map<string, { tasks: any[]; at: number }>();
  for (const s of managedSessions) {
    if (!s.conversation_id) continue;
    const cid = s.conversation_id.toString();
    if (s.tmux_session) tmuxSessionMap.set(cid, s.tmux_session);
    if (s.backend === "sdk") sdkBackendConvIds.add(cid);
    if (s.permission_mode) permissionModeMap.set(cid, s.permission_mode);
    // Above the agent_status guard on purpose: a session whose status hasn't
    // been reported yet still has a process generation, and that is exactly
    // what decides whether its standing watches are real.
    if (s.agent_started_at !== undefined) agentStartedAtMap.set(cid, s.agent_started_at);
    if (s.open_tasks !== undefined && s.open_tasks_at !== undefined) openTasksMap.set(cid, { tasks: s.open_tasks, at: s.open_tasks_at });
    if (!s.agent_status) continue;
    if (s.agent_status_updated_at !== undefined) agentStatusUpdatedAtMap.set(cid, s.agent_status_updated_at);
    settleFactsMap.set(cid, { boundary: s.agent_status_boundary === true, turnCompletedAt: s.turn_completed_at });
    if (s.hibernated_at !== undefined) hibernatedAtMap.set(cid, s.hibernated_at);
    // Raw status. The heartbeat-staleness coercion lives in trustedAgentStatus
    // (consumers pass liveConvIds membership as heartbeatAlive) so it can weigh
    // the conversation's own activity — a lapsed heartbeat on a session that is
    // actively syncing messages must not read as dead.
    agentStatusMap.set(cid, s.agent_status);
  }

  if (typeof userLatestHeartbeat === "number" && (latestHeartbeat === undefined || userLatestHeartbeat > latestHeartbeat)) {
    latestHeartbeat = userLatestHeartbeat;
  }
  // At the minute, against a six minute window. The newest heartbeat over all
  // of a user's rows moves with every batched heartbeat flush (every few
  // seconds with forty live agents), and it sets every row's
  // daemon_alive_until, so at full precision each flush re-sent the whole
  // liveness overlay to every client (about 28 times a minute on 2026-10-11).
  // Flooring keeps the deadline honest: at most a minute early.
  if (latestHeartbeat !== undefined) latestHeartbeat = Math.floor(latestHeartbeat / 60_000) * 60_000;
  const userDaemonAlive = userDaemonAliveAt({ latestHeartbeat }, now);

  return { agentStatusMap, agentStatusUpdatedAtMap, settleFactsMap, hibernatedAtMap, tmuxSessionMap, sdkBackendConvIds, permissionModeMap, agentStartedAtMap, openTasksMap, liveConvIds, userDaemonAlive, lastHeartbeatMap, latestHeartbeat };
}

// Empty maps for the liveness-excluded path: computeInboxSessions({includeLiveness:false})
// skips the managed_sessions read entirely (that read is what makes the inbox query
// re-run on every heartbeat). The per-row liveness then computes from nothing and is
// stripped below — the live values ride the separate `sessionsLiveness` overlay instead.
const EMPTY_INBOX_MAPS: InboxSessionMaps = {
  agentStatusMap: new Map(),
  agentStatusUpdatedAtMap: new Map(),
  settleFactsMap: new Map(),
  hibernatedAtMap: new Map(),
  tmuxSessionMap: new Map(),
  sdkBackendConvIds: new Set(),
  permissionModeMap: new Map(),
  agentStartedAtMap: new Map(),
  openTasksMap: new Map(),
  liveConvIds: new Set(),
  userDaemonAlive: false,
  lastHeartbeatMap: new Map(),
  latestHeartbeat: undefined,
};

// Liveness for second-party-owned rows: their managed_sessions belong to the
// RUNNING account, which buildUserSessionMaps (scoped to the viewer's user_id)
// never sees. Fetch per conversation — owned foreign rows are sparse — and
// merge with the exact same status-trust rules. Deliberately leaves
// userDaemonAlive untouched: that flag describes the viewer's own daemon.
async function mergeForeignConversationLiveness(
  ctx: any,
  maps: InboxSessionMaps,
  convs: any[],
  now: number,
): Promise<void> {
  const managedRows = await Promise.all(convs.map((conv: any) => ctx.db
    .query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id))
    .first()));
  for (let i = 0; i < convs.length; i++) {
    const conv = convs[i];
    const cid = conv._id.toString();
    const managed = managedRows[i];
    if (!managed) continue;
    noteHeartbeat(maps, cid, managed.last_heartbeat, now);
    if (managed.tmux_session) maps.tmuxSessionMap.set(cid, managed.tmux_session);
    if (managed.backend === "sdk") maps.sdkBackendConvIds.add(cid);
    if (managed.permission_mode) maps.permissionModeMap.set(cid, managed.permission_mode);
    if (managed.agent_started_at !== undefined) maps.agentStartedAtMap.set(cid, managed.agent_started_at);
    if (managed.open_tasks !== undefined && managed.open_tasks_at !== undefined) maps.openTasksMap.set(cid, { tasks: managed.open_tasks, at: managed.open_tasks_at });
    if (managed.hibernated_at !== undefined) maps.hibernatedAtMap.set(cid, managed.hibernated_at);
    if (!managed.agent_status) continue;
    if (managed.agent_status_updated_at !== undefined) {
      maps.agentStatusUpdatedAtMap.set(cid, managed.agent_status_updated_at);
    }
    maps.settleFactsMap.set(cid, { boundary: managed.agent_status_boundary === true, turnCompletedAt: managed.turn_completed_at });
    // Raw status — same contract as buildUserSessionMaps: trustedAgentStatus
    // applies the heartbeat coercion with conversation context.
    maps.agentStatusMap.set(cid, managed.agent_status);
  }
}

// The heartbeat-derived fields that move to the sessionsLiveness overlay. Stripped from
// the base rows when liveness is excluded so the client can't read a stale value before
// the overlay merges (it overlays these back, keyed by id, via syncOverlay).
//
// DERIVED from the shared INBOX_FACT_FIELDS constant (sync-convergence C1):
// the overlay owns exactly those fields, the strip list here and the client's
// preserve list both re-derive from it, and a signature test pins the split.
// The two fast fields change on every streamed message; a client that opts in
// (`fast_fields_in_overlay`) gets them from the overlay instead, so a streaming
// session no longer changes the list result and Convex stops re-pushing the
// whole ~1.7MB list on every token. The wake-cost pair moves on every model
// call the same way.
export const INBOX_FAST_FIELDS = ["message_count", "updated_at", "context_tokens", "last_model_call_at"] as const;
export const INBOX_LIVENESS_FIELDS = INBOX_FACT_FIELDS.filter(
  (f) => !(INBOX_FAST_FIELDS as readonly string[]).includes(f),
);
function stripInboxLiveness(row: any, fastFieldsToo = false): void {
  for (const f of INBOX_LIVENESS_FIELDS) row[f] = null;
  if (fastFieldsToo) for (const f of INBOX_FAST_FIELDS) row[f] = null;
}

// The viewer-relative half of an inbox row: what this row means to the person
// reading it, on top of enrichInboxSessionRow's viewer-free half. EVERY feeder
// of the client's `sessions` cache (the base list, byIds, the completeness
// floor, favorites, the killed shelf) stamps through here, so one row is
// written one way whichever feeder delivered it last (the delta syncTable
// replaces the whole row; a field one feeder omits flaps on every catch-up).
//   - owned_by_me, always a boolean: the viewer holds a session_owners row;
//   - author_name/author_email on a row the viewer does not run;
//   - assigned_ping on an owner row someone else added and the viewer has not
//     acked (ackSessionAssignment clears it);
//   - owner_name/owner_email, the PRIMARY owner's (the row shows one chip; the
//     full owner set is fetched on demand by the session panel).
export async function stampInboxViewerFields(
  row: any,
  conv: any,
  viewerId: Id<"users">,
  myOwnerRow: any | null,
  getDoc: MemoGet,
): Promise<void> {
  const namer = inboxNamer(getDoc, viewerId);
  const own = conv.user_id.toString() === viewerId.toString();
  const author = own ? null : await getDoc(conv.user_id);
  if (!own) {
    row.author_name = author ? await namer.name(author) : null;
    row.author_email = await namer.address(author);
  }
  row.owned_by_me = !!myOwnerRow;
  // The profile is the runner's machine setup: only their row carries it (INBOX_OWNER_ROW_FIELDS), and a session with none keeps the row it always had.
  if (conv.claude_profile && conv.user_id.toString() === viewerId.toString()) Object.assign(row, { claude_profile: conv.claude_profile, claude_profile_model: conv.claude_profile_model ?? null });
  if (conv.codex_profile && conv.user_id.toString() === viewerId.toString()) Object.assign(row, { codex_profile: conv.codex_profile, codex_profile_model: conv.codex_profile_model ?? null });
  if (conv.opencode_profile && conv.user_id.toString() === viewerId.toString()) Object.assign(row, { opencode_profile: conv.opencode_profile, opencode_profile_model: conv.opencode_profile_model ?? null });
  // The Claude account a session is pinned to (its setup-token) and the Codex account its process is signed in as (null when it never recorded one, which is not the machine's current login). A profile is often named for the login's address, so only the session's own person gets them, and the others only when that person hides none (a pooled copy reads as this viewer may read it). Explicitly null so a cleared pin clears in an open tab.
  // The accounts of a run that carries a trigger's pin are its owner's choice of who pays: another reader's row names none, a start error's text included.
  const keptPin = pinKeptFrom(conv, viewerId), readsAccount = !keptPin && readsSessionAccount(viewerId, conv.user_id, author);
  if (keptPin) Object.assign(row, { cc_account: null, codex_account: null });
  else if (readsAccount) Object.assign(row, { cc_account: await liveAccountLabel(getDoc, viewerId, conv), codex_account: conv.codex_account ?? null });
  if (row.session_error) row.session_error = await maskedSessionError(getDoc, viewerId, conv, sessionErrorFor(conv.session_error, readsAccount, sessionAccountNames(conv)));
  await stampPrStatus(row, conv, viewerId, getDoc);
  await stampWorkItems(row, conv, viewerId, getDoc);
  // A team session (the team owns it): this viewer's own triage replaces the
  // row's stamps, and the row says so.
  row.team_session = !!myOwnerRow?.team_id;
  if (myOwnerRow?.team_id) overlayViewerTriage(row, myOwnerRow.triage);
  if (myOwnerRow && !myOwnerRow.seen_at && myOwnerRow.added_by?.toString() !== viewerId.toString()) {
    const byDoc = await getDoc(myOwnerRow.added_by);
    row.assigned_ping = {
      by_name: byDoc ? await namer.name(byDoc) : "A teammate",
      note: myOwnerRow.note ?? null,
      at: myOwnerRow.added_at,
    };
  }
  if (conv.owner_user_id) {
    const ownerDoc = await getDoc(conv.owner_user_id);
    row.owner_name = ownerDoc?.name ?? null;
    row.owner_email = await namer.address(ownerDoc);
  }
}

/** A conversation's open tool blocker as the inbox row carries it, else null. */
function toolBlockerRowField(conv: { tool_blocker?: { tool: string; at: number }; last_turn_at?: number }): { tool: string; at: number } | null {
  return openToolBlocker(conv) ? conv.tool_blocker! : null;
}

// Enrich one conversation into the inbox session row, including the AskUserQuestion
// scrape, idle/grace classification, and plan/task/workflow context. `clusterCutoff`
// of 0 disables the stale-cluster hide (the crawl passes 0 — completeness wins).
async function enrichInboxSessionRow(
  ctx: any,
  conv: any,
  maps: InboxSessionMaps,
  now: number,
  // The row's fold flag (belowFoldFor over the caller's scan; false on the
  // paths that never fold — favorites, the completeness crawl, byIds).
  hidden: boolean,
  skip: InboxEnrichSkip | undefined,
  getDoc: (id: any) => Promise<any>,
  // Which of its children and handoffs this viewer may be shown (lib/ownedChildRows listingRule).
  listed: (conv: any) => Promise<boolean>,
): Promise<{ row: any; subagentChildren: any[]; dismissed: boolean; stashed: boolean; hidden: boolean }> {
  const getListed = async (id: any) => { const doc = await getDoc(id); return doc && (await listed(doc)) ? doc : null; };
  let hasPending = !!conv.has_pending_messages;
  let lastMsgRole = conv.last_message_role;
  let lastUserMessage = conv.last_message_preview || null;

  // Fallback for un-backfilled conversations: single query to get last message
  if (!lastMsgRole && conv.message_count > 0) {
    const lastMsg = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q: any) =>
        q.eq("conversation_id", conv._id)
      )
      .order("desc")
      .first();
    if (lastMsg) {
      lastMsgRole = lastMsg.role;
      if (lastMsg.role === "user" && lastMsg.content?.trim()) {
        lastUserMessage = lastMsg.content
          .replace(/\[Image[:\s][^\]]*\]/gi, "")
          .replace(/<image\b[^>]*\/?>\s*(?:<\/image>)?/gi, "")
          .trim()
          .slice(0, 200);
      }
    }
  }

  if (conv.team_summary_only) lastUserMessage = null;

  const pinned = !!conv.inbox_pinned_at;
  const dismissed = !!conv.inbox_dismissed_at;
  const stashed = !!conv.inbox_stashed_at;
  let producingUntil: number | null = null;

  // Stop trusting a frozen "active" status once the conversation has gone quiet
  // past the trust TTL — otherwise a daemon re-asserting a stale "working" over
  // content-free heartbeats pins the session in WORKING forever. Coerced here, at
  // the single enrichment boundary, so is_idle / the row's agent_status / the CLI
  // classifier all see the same trustworthy value.
  const agentStatus = trustedAgentStatus(
    maps.agentStatusMap.get(conv._id.toString()),
    conv.updated_at,
    now,
    maps.liveConvIds.has(conv._id.toString()),
    verifiedWaitingFor(maps, conv._id.toString(), now),
  );
  // Don't let userDaemonAlive resurrect sessions we know are stopped
  const daemonAlive = agentStatus === "stopped"
    ? false
    : maps.liveConvIds.has(conv._id.toString()) ||
      (userDaemonAliveAt(maps, now) && (now - conv.updated_at) < CONV_DAEMON_ALIVE_MS);

  // Even when the agent reports idle, recent activity (assistant just
  // finished streaming), pending messages, or a trailing user message all
  // mean work is in flight — don't flag as idle yet. The grace is measured
  // from the agent's status-change time, not conv.updated_at, so a syncing
  // message backlog can't hold a finished agent in "working". See
  // deriveSessionActivity / isSessionIdle.
  const activity = deriveSessionActivity({
    agentStatus,
    agentStatusUpdatedAt: maps.agentStatusUpdatedAtMap.get(conv._id.toString()),
    lastMessageRole: lastMsgRole,
    lastMessagePreview: lastUserMessage,
    hasPending,
    status: conv.status,
    updatedAt: conv.updated_at,
    daemonAlive,
    activity: conv.activity,
    agentType: conv.agent_type,
    runsInParent: runsInParentProcess(conv),
    now,
  });
  let isIdle = activity.isIdle;
  const isUnresponsive = activity.isUnresponsive;

  // An open AskUserQuestion poll is the agent blocking on the user — it
  // belongs in "needs input", never "working". The daemon's agent_status is
  // raced (it sends permission_blocked once, then a later "working" signal
  // overwrites it while the poll is still open), so we derive the fact from
  // the authoritative data: the chronologically-latest message is the
  // assistant's AskUserQuestion tool_use (an answer would be a later-timestamped
  // tool_result, so if the poll is still last, it's unanswered).
  //
  // Gate only on the working bucket (!isIdle) to keep this off the idle path.
  // Do NOT pre-filter on conv.last_message_role — that field reflects sync
  // batch order, which can disagree with timestamp order (Claude writes the
  // poll's tool_use line out of order relative to surrounding entries), so it
  // would miss exactly the blocked sessions we care about. The order("desc")
  // read below is authoritative.
  let awaitingInput = dialogAsks(conv, agentStatus);
  if (awaitingInput) isIdle = true;
  else if (!skip?.auq && (!isIdle || agentStatus === "hibernated") && conv.message_count > 0) {
    const lastMsg = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q: any) =>
        q.eq("conversation_id", conv._id)
      )
      .order("desc")
      .first();
    if (lastMsg?.role === "assistant" && lastMsg.tool_calls?.some((tc: any) => tc.name === "AskUserQuestion")) {
      awaitingInput = true;
      isIdle = true; // blocked on the user, not actively working
    }
  }

  const deferred = conv.inbox_deferred_at && conv.inbox_deferred_at >= conv.updated_at;

  let implementationSession: { _id: string; title?: string } | undefined;
  const subagentChildren: any[] = [];
  // Parked (dismissed/stashed) rows skip the children scan entirely: every
  // caller discards their subagent children (a parked parent's children never
  // render), and the "producing child keeps its parent working" refinement is
  // deliberately never applied to parked rows — same rule as
  // enrichLivenessFields, whose overlay value wins on the web client anyway.
  // This scan was one indexed query per shown row, and parked rows are the
  // bulk of a heavy account's window (483 of 547 on the census that hit
  // "too many system operations"). Their implementation-session pointer is
  // re-resolved from the candidate pool by computeInboxSessions.
  if (!skip?.children && !dismissed && !stashed && conv.message_count > 0) {
    // Newest-first: a workflow orchestrator can have dozens of finished
    // children (jx70xxy stood at 72 across four runs); ascending order fills
    // the cap with the oldest wave and never reaches the agents running NOW,
    // so the parent read "idle" while six workers were producing.
    const children = await newestChildren(ctx, conv._id);
    implementationSession = await listedHandoff(children, listed);
    // Until when a subagent child is genuinely PRODUCING, not merely alive (see
    // subagentIsProducing): a settled parent files as working until then
    // (classifyWorkState's childProducing).
    producingUntil = producingUntilOf(children, maps);
    // With the sessions a person dragged under it (lib/ownedChildRows).
    for (const c of await withAdoptedChildren(ctx, conv._id, children, !!skip?.adopted)) {
      if ((c.is_subagent || (c.parent_conversation_id && !c.parent_message_uuid)) && c.message_count > 0
        && (await listed(c))) {
        subagentChildren.push(c);
      }
    }
  }

  let active_plan: { _id: string; short_id: string; title: string; status: string } | undefined;
  if (!skip?.refs && conv.active_plan_id) {
    const p = await getDoc(conv.active_plan_id);
    if (p) active_plan = { _id: p._id, short_id: p.short_id, title: p.title, status: p.status };
  }

  let active_task: { _id: string; short_id: string; title: string; status: string } | undefined;
  if (!skip?.refs && conv.active_task_id) {
    const t = await getDoc(conv.active_task_id);
    if (t) active_task = { _id: t._id, short_id: t.short_id, title: t.title, status: t.status };
  }

  // The card's workflow bar renders from these scalars alone (the run doc is
  // already in hand — zero extra reads): identity, progress, and the latest
  // running agent's "what it's doing" line.
  let workflow_run_status: string | null = null;
  // "workflow" for a Workflow-tool run, which runs inside this session's own agent process.
  let workflow_run_kind: string | null = null;
  let workflow_run_name: string | null = null;
  let workflow_run_agents_done: number | null = null;
  let workflow_run_agents_total: number | null = null;
  let workflow_run_activity: string | null = null;
  let workflow_run_started_at: number | null = null;
  if (!skip?.refs && conv.workflow_run_id) {
    const run = await getDoc(conv.workflow_run_id);
    if (run) {
      workflow_run_status = run.status;
      workflow_run_kind = run.run_kind ?? null;
      workflow_run_name = run.workflow_name ?? null;
      const nodes = run.node_statuses ?? [];
      workflow_run_agents_total = run.agent_count ?? (nodes.length || null);
      workflow_run_agents_done = nodes.filter((n: any) => n.status === "completed").length;
      const runningNode = [...nodes].reverse().find((n: any) => n.status === "running");
      workflow_run_activity = runningNode?.activity || runningNode?.label || null;
      workflow_run_started_at = run.created_at ?? null;
    }
  }

  // An adopted flow station (shared isAdoptedChild) stands alone in the inbox,
  // so its row names the flow it works for: its parent is the run's log, and
  // the run carries the flow's name. Two reads, adopted rows only.
  let flow_name: string | null = null;
  let flow_run_id: string | null = null;
  if (!skip?.refs && isAdoptedChild(conv) && conv.parent_conversation_id) {
    const log = await getDoc(conv.parent_conversation_id);
    if (log && isRunLog(log)) {
      const run = await getDoc(log.workflow_run_id);
      flow_run_id = String(log.workflow_run_id);
      flow_name = run?.workflow_name ?? null;
    }
  }

  // Anchor identity: a personal anchor's bot isn't in the team roster, so the
  // client can't resolve it — stamp the bot's name/avatar here (self-guarded:
  // returns null for ordinary rows) so the sidebar shows the bot chip.
  const acting = skip?.refs ? null : await resolveActingAuthor(ctx, conv, getDoc);

  // Open teammate-comment threads (message, code-line, or global anchors) so
  // the card can surface "someone flagged this" without the conversation being
  // open. Read off the denormalized signal comments.refreshCommentSignal
  // maintains on the row — no per-row comments collect on this hot path.
  const open_comment_threads = conv.unresolved_comment_count ?? 0;

  const row = {
    _id: conv._id,
    session_id: conv.session_id,
    title: conv.title,
    subtitle: conv.subtitle,
    updated_at: conv.updated_at,
    started_at: conv.started_at,
    ...(conv.history_import ? { history_import: true } : {}),
    project_path: conv.project_path,
    rewind_staged: conv.rewind_staged ?? null,
    priority_id: conv.priority_id ?? null,
    // pl-1199 deploy window: phone builds from before milestones went read it. Always null; delete once they have updated.
    priority_step_key: null,
    git_root: conv.git_root,
    git_branch: conv.git_branch,
    git_remote_url: normalizeRemoteAddress(conv.git_remote_url),
    agent_type: conv.agent_type,
    model: conv.model ?? null,
    effort: conv.effort ?? null,
    message_count: conv.message_count,
    transcript_revision: conv.transcript_revision ?? 0,
    idle_summary: conv.idle_summary,
    // The agent's pinned "where this stands" line; the card shows its headline
    // in place of the generated summary. msg_count rides along so the card can
    // say how far the thread has moved since the agent wrote it.
    thread_state: conv.thread_state ?? null,
    thread_state_at: conv.thread_state_at ?? null,
    thread_state_msg_count: conv.thread_state_msg_count ?? null,
    thread_state_status: conv.thread_state_status ?? null,
    is_idle: isIdle,
    awaiting_input: awaitingInput,
    // The conversation status is an input to the live derivation (an
    // unresponsive daemon is only ever an ACTIVE conversation's problem), so
    // every row channel carries it; a replica defaulting it to "active" filed a
    // completed conversation with queued work as unresponsive while the server
    // kept it working (two-replica simulation, ct-47609).
    status: conv.status ?? "active",
    // The is_idle inputs, on the enriched row too (the CLI and liveness-on
    // clients), so every channel that carries is_idle carries what derived it.
    agent_status_updated_at: maps.agentStatusUpdatedAtMap.get(conv._id.toString()) ?? null,
    // The settle's own facts (ct-49533): a boundary settle carries no verdict,
    // and the turn stamp is the identity a completion consumer dedupes on.
    agent_status_boundary: maps.settleFactsMap.get(conv._id.toString())?.boundary === true,
    turn_completed_at: maps.settleFactsMap.get(conv._id.toString())?.turnCompletedAt ?? null,
    hibernated_at: maps.hibernatedAtMap.get(conv._id.toString()) ?? null,
    last_heartbeat: maps.lastHeartbeatMap.get(conv._id.toString()) ?? null,
    last_role_is_user: activity.lastRoleIsUser,
    auq_open: awaitingInput,
    daemon_alive_until: daemonAliveUntil(maps, conv._id.toString(), conv.updated_at),
    producing_until: producingUntil,
    is_unresponsive: isUnresponsive,
    is_connected: !!daemonAlive,
    has_pending: hasPending,
    is_deferred: !!deferred,
    // The raw stamp beside its twin: the defer action writes it on the row for
    // its dispatch, so the row carries the server's value back.
    inbox_deferred_at: conv.inbox_deferred_at ?? null,
    ...dialogRowFields(conv),
    // The user's own rest verdict, current per userRestOf (the raw stamp rides
    // along so the client re-checks currency as updated_at moves), and the
    // settle classifier's verdict, current per isSettleVerdictCurrent — the
    // client's sessionRestState reads these next to agent_status to place a
    // settled row in Needs You / Done / Dormant exactly as classifyWorkState does.
    user_rest: userRestOf(conv),
    inbox_rest: userRestStampOf(conv)?.rest ?? null,
    inbox_rest_at: userRestStampOf(conv)?.at ?? null,
    settle_verdict_at: conv.settle_verdict_at ?? null,
    settle_verdict: isSettleVerdictCurrent(conv) ? (conv.settle_verdict ?? null) : null,
    settle_ask: conv.team_summary_only ? null : currentSettleAsk(conv, isSettleVerdictCurrent(conv)),
    is_pinned: pinned,
    inbox_pinned_at: conv.inbox_pinned_at ?? null,
    ...putAwayRowFields(conv),
    ...processRowFields(conv),
    // The daemon's own status: every reader derives what it means at its own
    // clock (trustedStatusAt), since a verdict does not replay (ct-56054).
    agent_status: maps.agentStatusMap.get(conv._id.toString()) ?? null,
    tmux_session: maps.tmuxSessionMap.get(conv._id.toString()) ?? null,
    claude_backend: maps.sdkBackendConvIds.has(conv._id.toString()) ? "sdk" as const : null,
    permission_mode: maps.permissionModeMap.get(conv._id.toString()) ?? null,
    agent_started_at: maps.agentStartedAtMap.get(conv._id.toString()) ?? null,
    open_tasks: maps.openTasksMap.get(conv._id.toString())?.tasks ?? null,
    open_tasks_at: maps.openTasksMap.get(conv._id.toString())?.at ?? null,
    // What the agent is doing now (see schema.activity); the overlay's twin of
    // this field for liveness-on clients and the CLI.
    activity: conv.activity ?? null,
    last_user_message: lastUserMessage,
    // Newest image in the conversation (see schema) — the inbox row thumbnail.
    // Presence doubles as "this session has images".
    image_preview_url: conv.team_summary_only ? null : (conv.image_preview_url ?? null),
    open_comment_threads,
    // Who spoke last in the open threads and what they said — the chip's
    // "Alice: typo in step 2" without any per-row query. author_id is a users
    // id string or "agent"; the client mutes the chip when it's the viewer.
    last_comment_author: conv.last_comment_author ?? null,
    last_comment_author_id: conv.last_comment_author_id ?? null,
    last_comment_excerpt: conv.team_summary_only ? null : (conv.last_comment_excerpt ?? null),
    last_comment_at: conv.last_comment_at ?? null,
    session_error: conv.session_error,
    // True when the latest turn is an unresolved Claude Code auth/API-error
    // banner ("Please run /login · API Error: 401 …", "You've hit your session
    // limit · resets 11:30pm"). The CLI got signed out, rejected, or
    // rate-limited mid-turn and the session is parked waiting on the user (or
    // the limit reset). Cleared automatically once a real turn supersedes the
    // banner (see messages.ts / apiErrorBatchAction). The kind ("auth" |
    // "limit" | "error") picks the session-pill label.
    pending_api_error: conv.pending_api_error === true,
    pending_api_error_kind: conv.pending_api_error_kind ?? null,
    pending_api_error_at: conv.pending_api_error_at ?? null,
    recovery_until: conv.recovery_until ?? null,
    hosted_stop: conv.hosted_stop ?? null,
    // The setup this session still waits on (contracts openToolBlocker): sent
    // only while open, so the next turn, whoever opens it, clears it everywhere.
    tool_blocker: toolBlockerRowField(conv),
    // Size and last model call: what restarting it would cost (restart bar).
    ...inboxFlatFieldsOf(conv),
    implementation_session: implementationSession,
    active_plan,
    active_task,
    worktree_name: conv.worktree_name,
    worktree_branch: conv.worktree_branch,
    cloud_placement: (conv as any).cloud_placement ?? null,
    cloud_workspace: (conv as any).cloud_workspace ?? null,
    cloud_seed: (conv as any).cloud_seed ?? null, local_mirror: (conv as any).local_mirror ?? null,
    cloud_context_too_large: (conv as any).cloud_context_too_large ?? null,
    cloud_placement_progress: (conv as any).cloud_placement_progress ?? null,
    migration_batch_id: (conv as any).migration?.batch_id ?? null,
    workflow_run_id: conv.workflow_run_id || null,
    // Read by the web's isSub (inboxStore) via isAgentSpawnedConversation so
    // the waiting chime stands down on a workflow sub as the push does.
    is_workflow_sub: conv.is_workflow_sub || false,
    is_workflow_primary: conv.is_workflow_primary || false,
    workflow_run_status,
    workflow_run_kind,
    workflow_run_name,
    flow_name,
    flow_run_id,
    workflow_run_agents_done,
    workflow_run_agents_total,
    workflow_run_activity,
    workflow_run_started_at,
    // Schedule that spawned this conversation as a run (see schema) — lets the
    // sidebar badge and the schedule strip attribute ANY run, not just the
    // latest one webList can resolve from last_run_session_uuid.
    agent_task_id: conv.agent_task_id?.toString() || null,
    // Denormalized armed inject-trigger state (see schema) — the classifier's
    // structural dormancy input, read off the row instead of agent_tasks.
    armed_trigger_kind: conv.armed_trigger_kind ?? null,
    // Denormalized run/blocker wake (see schema), read off the row the same way.
    parked_wake_kind: conv.parked_wake_kind ?? null,
    pending_since: conv.pending_since ?? null, // how long its queue has waited, and a person's message in it (lib/queueWait.ts)
    person_waiting_since: conv.person_waiting_since ?? null,
    send_held: conv.send_held ?? null,
    pending_hold_reason: conv.pending_hold_reason ?? null,
    // What the dormant pin waits on (see schema), for the row's under-line.
    waiting_on: conv.waiting_on ?? null,
    // When the latest turn opened (see schema): a pin older than it parks nothing.
    last_turn_at: conv.last_turn_at ?? null,
    // The pin rule's fallback for a row with no last_turn_at, as its answer:
    // last_user_message_at moves on every tool call, so shipping it would
    // resend the list on each one (rowPinPredatesTurn).
    pin_predates_user_message: pinPredatesUserMessage(conv),
    // Its current settle reached its lead (shared ownerToldThisEpisode), as an
    // answer: the counts it reads move on every message.
    owner_told: ownerToldThisEpisode(conv),
    // The pull request this session shepherds (see schema). Folded onto the row
    // so the inbox card and the thread state panel can show its state without
    // reading pull_requests per card.
    // stampInboxViewerFields fills it for a viewer who reads that pull request.
    pr_status: null,
    ...fleetRowFields(conv),
    // Set while it waits in the work queue (workQueue.ts): its messages are
    // held, so no client may read the wait as a stuck send and resume it.
    start_queue_key: conv.start_queue_key ?? null,
    // Harness /loop state (see loopState.ts) — an armed self-wakeup makes this
    // session a standing machine intent, so the trigger set can row it like an
    // armed trigger. Stopped loops are a server-side tombstone only.
    loop_state: conv.loop_state && conv.loop_state.status !== "stopped" ? conv.loop_state : null,
    forked_from: conv.forked_from?.toString() || null,
    // Parent-link fields so a session emitted via THIS top-level scan self-identifies
    // as a subagent and nests under its parent (a subagent active in the last 30d is
    // pulled in here too — recentConversations has no subagent filter). Without them
    // it renders as a loose flat card. See subagentLinkFields (ct-37439).
    ...subagentLinkFields(conv),
    // Visible-child pointer + agent-team identity (see schema): links a
    // teammate/spawned session to its parent WITHOUT the subagent
    // nesting/hiding that parent_conversation_id implies.
    spawned_by_conversation_id: conv.spawned_by_conversation_id?.toString() || null,
    // The project a person put this session in; workers derive theirs from
    // the links above (shared/contracts/sessionProject).
    project_id: conv.project_id?.toString() || null,
    // Set when the owner's repo link put it there: the project then ranks below a task, a plan and a parent.
    project_via_link: conv.project_via_link || null,
    // Handoff link (see schema): the card reads handed_off_from the way it
    // reads spawned_by, since a handoff run from a human shell has no spawner.
    handed_off_from_conversation_id: conv.handed_off_from_conversation_id?.toString() || null,
    handed_off_to_conversation_id: conv.handed_off_to_conversation_id?.toString() || null,
    handed_off_from_details: await handoffLinkDetails(getListed, conv.handed_off_from_conversation_id),
    handed_off_to_details: await handoffLinkDetails(getListed, conv.handed_off_to_conversation_id),
    agent_team_name: conv.agent_team_name ?? null,
    agent_name: conv.agent_name ?? null,
    parent_message_uuid: conv.parent_message_uuid || null,
    icon: conv.icon,
    icon_color: conv.icon_color,
    ...(await identityFieldsOf(conv, getDoc)),
    team_id: conv.team_id ?? null,
    is_private: conv.is_private ?? false,
    // The team feed reads the viewer's own sharing level off this row
    // (web lib/teamFeedRows), and the sharing actions write it here.
    team_visibility: conv.team_visibility ?? null,
    // A team session: who last wrote in it, for "<name> answered".
    team_answered_by: (conv as any).team_answered_by ?? null,
    team_answered_at: (conv as any).team_answered_at ?? null,
    owner_device_id: (conv as any).owner_device_id ?? null,
    // Second-party owner (the member responsible for steering; see schema).
    // author/owner display names are stamped by computeInboxSessions, which
    // caches the user docs across rows.
    owner_user_id: (conv as any).owner_user_id?.toString() ?? null,
    // The owners model (lib/inboxOwners): its marker, implicit starter and
    // owning session only where the model applies, which every placement reads.
    ...(await inboxOwnerRowFields(ctx, conv)),
    user_id: conv.user_id,
    acting_user_id: (conv as any).acting_user_id ?? null,
    is_anchor: !!(conv as any).anchor_id,
    anchor_id: (conv as any).anchor_id ?? null,
    last_turn_origin: conv.last_turn_origin ?? null,
    author_name: acting ? acting.name : undefined,
    author_avatar: acting ? acting.avatar : undefined,
    // Carried through so the client can filter the same session cache into the
    // Favorites view (a kept, long-term set) without a second row shape. The
    // favorites query below force-loads these regardless of the recency window.
    is_favorite: !!conv.is_favorite,
    clean_chat: !!conv.clean_chat,
    // The page an agent offered as a pane; the card wears a small glyph while
    // the offer is unhandled (web lib/browserPaneOffer).
    browser_pane_offer: conv.browser_pane_offer ?? null,
  };

  return { row: spellAbsentAsNull(row), subagentChildren, dismissed, stashed, hidden };
}

// The owners fields of an inbox row (shared underOwnersModel), with the raw
// stamps the model reads.
async function inboxOwnerRowFields(ctx: any, conv: any): Promise<Record<string, unknown>> {
  const owners = await inboxOwnersOf(ctx, conv);
  // Off the model a row carries none of them (INBOX_MODEL_ONLY_ROW_FIELDS):
  // its shape is the un-flagged one, and the episode key, which every
  // session's push rewrites, never moves a row nothing here reads it on.
  if (!owners) return {};
  return {
    owners_model: owners.owners_model,
    implicit_owner: owners.implicit_owner ?? null,
    owner_session_id: owners.owner_session_id ?? null,
    role_started: conv.role_started ?? null,
    owners_changed_at: conv.owners_changed_at ?? null,
    pin_reopened_at: conv.pin_reopened_at ?? null,
    adopted_at: conv.adopted_at ?? null,
    wait_up_at: conv.wait_up_at ?? null,
    wait_up_count: conv.wait_up_count ?? null,
    wait_up_person: conv.wait_up_person?.toString() ?? null,
    needs_input_notified_key: conv.needs_input_notified_key ?? null,
  };
}

// Build a subagent child row (lighter — children carry no AUQ/plan context).
// `mayOpen` is the viewer's own access to the child (conversationAccessMemo).
async function buildSubagentChildRow(child: any, maps: InboxSessionMaps, now: number, parentId: Id<"conversations">, getDoc: (id: any) => Promise<any>, mayOpen: (conv: any) => Promise<boolean>) {
  const ask = currentSettleAsk(child, isSettleVerdictCurrent(child));
  const childDaemon = maps.liveConvIds.has(child._id.toString());
  const childAgentStatus = trustedAgentStatus(
    maps.agentStatusMap.get(child._id.toString()),
    child.updated_at,
    now,
    childDaemon,
    verifiedWaitingFor(maps, child._id.toString(), now),
  );
  const childRecentlyUpdated = (now - child.updated_at) < 45 * 1000;
  const childHasPending = !!child.has_pending_messages;
  const childAgentIdle = childAgentStatus ? !ACTIVE_AGENT_STATUSES.has(childAgentStatus) : false;
  const childIsIdle = childAgentStatus
    ? childAgentIdle && !childHasPending
    : childDaemon
      ? !childHasPending && !childRecentlyUpdated
      : !childRecentlyUpdated;
  return spellAbsentAsNull({
    _id: child._id,
    session_id: child.session_id,
    title: child.title,
    subtitle: child.subtitle,
    updated_at: child.updated_at,
    started_at: child.started_at,
    project_path: child.project_path,
    rewind_staged: child.rewind_staged ?? null,
    clean_chat: !!child.clean_chat,
    priority_id: child.priority_id ?? null,
    priority_step_key: null, // pl-1199 deploy window, as on the row above
    git_root: child.git_root,
    git_branch: child.git_branch,
    git_remote_url: normalizeRemoteAddress(child.git_remote_url),
    agent_type: child.agent_type,
    model: child.model ?? null,
    message_count: child.message_count,
    transcript_revision: child.transcript_revision ?? 0,
    idle_summary: child.idle_summary,
    thread_state: child.thread_state ?? null,
    thread_state_at: child.thread_state_at ?? null,
    thread_state_msg_count: child.thread_state_msg_count ?? null,
    thread_state_status: child.thread_state_status ?? null,
    // The pin and wake facts placement reads (PLACEMENT_ROW_FIELDS), carried as
    // the top-level row carries them: the server places a child from its doc,
    // the web from this row, so a missing one splits the two.
    ...dialogRowFields(child),
    armed_trigger_kind: child.armed_trigger_kind ?? null,
    parked_wake_kind: child.parked_wake_kind ?? null,
    pending_since: child.pending_since ?? null,
    person_waiting_since: child.person_waiting_since ?? null,
    send_held: child.send_held ?? null,
    pending_hold_reason: child.pending_hold_reason ?? null,
    waiting_on: child.waiting_on ?? null,
    last_turn_at: child.last_turn_at ?? null,
    pin_predates_user_message: pinPredatesUserMessage(child),
    owner_told: ownerToldThisEpisode(child),
    last_turn_origin: child.last_turn_origin ?? null,
    loop_state: child.loop_state && child.loop_state.status !== "stopped" ? child.loop_state : null,
    settle_verdict_at: child.settle_verdict_at ?? null,
    settle_verdict: isSettleVerdictCurrent(child) ? (child.settle_verdict ?? null) : null,
    settle_ask: ask && (await mayOpen(child)) ? ask : null,
    is_idle: childIsIdle,
    awaiting_input: false,
    is_unresponsive: false,
    // The facts placement re-derives the status from (PLACEMENT_LIVENESS_FIELDS),
    // carried exactly as the top-level row carries them. Without the heartbeat a
    // child quiet past the window read stopped while is_connected said live: a
    // station hand mid tool call settled as needs_input (ct-59591).
    status: child.status ?? "active",
    // When its open tool call started (shared subagentProducing), else null:
    // the card's state keeps it Working through one long call.
    tool_call_open_at: openToolCallAt(child),
    agent_status_updated_at: maps.agentStatusUpdatedAtMap.get(child._id.toString()) ?? null,
    agent_status_boundary: maps.settleFactsMap.get(child._id.toString())?.boundary === true,
    turn_completed_at: maps.settleFactsMap.get(child._id.toString())?.turnCompletedAt ?? null,
    hibernated_at: maps.hibernatedAtMap.get(child._id.toString()) ?? null,
    last_heartbeat: maps.lastHeartbeatMap.get(child._id.toString()) ?? null,
    is_connected: !!childDaemon,
    has_pending: !!child.has_pending_messages,
    is_deferred: false,
    inbox_deferred_at: child.inbox_deferred_at ?? null,
    is_pinned: false,
    inbox_pinned_at: null,
    ...putAwayRowFields(child),
    ...processRowFields(child),
    // The child's own rest verdict, carried like every other stamp above (the
    // is_deferred/is_pinned twins over it are hardcoded because a child never
    // holds those). Without these three the verdict is write-only on a
    // subagent row: stored by the dispatch, dropped by every read.
    user_rest: userRestOf(child),
    inbox_rest: userRestStampOf(child)?.rest ?? null,
    inbox_rest_at: userRestStampOf(child)?.at ?? null,
    agent_status: maps.agentStatusMap.get(child._id.toString()) ?? null,
    tmux_session: maps.tmuxSessionMap.get(child._id.toString()) ?? null,
    claude_backend: maps.sdkBackendConvIds.has(child._id.toString()) ? "sdk" as const : null,
    permission_mode: maps.permissionModeMap.get(child._id.toString()) ?? null,
    agent_started_at: maps.agentStartedAtMap.get(child._id.toString()) ?? null,
    open_tasks: maps.openTasksMap.get(child._id.toString())?.tasks ?? null,
    open_tasks_at: maps.openTasksMap.get(child._id.toString())?.at ?? null,
    activity: child.activity ?? null,
    last_user_message: null,
    session_error: child.session_error,
    pending_api_error: child.pending_api_error === true,
    pending_api_error_kind: child.pending_api_error_kind ?? null,
    pending_api_error_at: child.pending_api_error_at ?? null,
    recovery_until: child.recovery_until ?? null,
    hosted_stop: child.hosted_stop ?? null,
    // The setup this session still waits on (contracts openToolBlocker): sent
    // only while open, so the next turn, whoever opens it, clears it everywhere.
    tool_blocker: toolBlockerRowField(child),
    // Size and last model call: what restarting it would cost (restart bar).
    ...wakeFieldsOf(child),
    // Same parent-link fields as the top-level scan (subagentLinkFields), so the
    // two emission paths stay byte-consistent when the client dedups by _id. This
    // path is for confirmed children, so is_subagent is forced true (covers the
    // parent_message_uuid-less child that has no is_subagent flag of its own),
    // except for one a person dragged there (adopted_at): it has its own placement.
    ...subagentLinkFields({ is_subagent: child.is_subagent === true || child.adopted_at == null, parent_conversation_id: parentId }),
    spawned_by_conversation_id: child.spawned_by_conversation_id?.toString() || null,
    agent_team_name: child.agent_team_name ?? null,
    agent_name: child.agent_name ?? null,
    owner_device_id: child.owner_device_id ?? null,
    cloud_placement: child.cloud_placement ?? null,
    cloud_workspace: child.cloud_workspace ?? null,
    cloud_seed: child.cloud_seed ?? null, local_mirror: child.local_mirror ?? null,
    cloud_context_too_large: child.cloud_context_too_large ?? null,
    cloud_placement_progress: child.cloud_placement_progress ?? null,
    migration_batch_id: child.migration?.batch_id ?? null,
    worktree_name: child.worktree_name,
    worktree_branch: child.worktree_branch,
    ...fleetRowFields(child),
    start_queue_key: child.start_queue_key ?? null,
    workflow_run_id: null,
    is_workflow_sub: child.is_workflow_sub || false,
    is_workflow_primary: false,
    workflow_run_status: null,
    workflow_run_kind: null,
    workflow_run_name: null,
    workflow_run_agents_done: null,
    workflow_run_agents_total: null,
    workflow_run_activity: null,
    workflow_run_started_at: null,
    icon: child.icon,
    icon_color: child.icon_color,
    ...(await identityFieldsOf(child, getDoc)),
    team_id: child.team_id ?? null,
    is_private: child.is_private ?? false,
    team_visibility: child.team_visibility ?? null,
    user_id: child.user_id,
  });
}


// Stable inbox ordering shared by the live query (the crawl leaves ordering to
// the client, which re-sorts via sortSessions anyway).
function sortInboxRows(results: any[]) {
  results.sort((a, b) => {
    if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
    const aNew = a.message_count === 0;
    const bNew = b.message_count === 0;
    if (aNew !== bNew) return aNew ? -1 : 1;
    if (a.is_idle !== b.is_idle) return a.is_idle ? -1 : 1;
    if (a.is_deferred !== b.is_deferred) return a.is_deferred ? 1 : -1;
    if (a.is_idle) return a.updated_at - b.updated_at;
    return b.started_at - a.started_at;
  });
}

// The live, windowed inbox computation. Extracted from the query handler so a
// test harness can drive it with an explicit userId (the query is auth-gated and
// can't be invoked via `npx convex run`).
// Shared inbox-conversation scan: the recent/pinned/dismissed/stashed/owned windows,
// explicit-extra hydration, per-user liveness maps, foreign-run liveness merge, and the
// stale-cluster cutoff. Extracted so the full inbox enrichment (computeInboxSessions)
// and the lightweight liveness overlay (computeSessionsLiveness) scan the SAME candidate
// set the same way — they only differ in what they enrich per row.
export async function scanInboxConversations(
  ctx: any,
  userId: Id<"users">,
  now: number,
  opts: {
    includeLiveness: boolean;
    extraConvIds?: string[];
    teamScope?: Id<"teams">;
    // Also read the user's recently updated SUBAGENT rows (one indexed range,
    // never merged into the candidate set). This is the fast-field ownership
    // window: the list strips message_count/updated_at from exactly the child
    // rows in it, and the liveness overlay stamps exactly those children, so
    // the two channels read one window and can never disagree about which
    // child rows carry the fields. The same on the team board, where the
    // window holds the viewer's own children.
    subagentWindow?: boolean;
    // The caller named its sessions (extraConvIds) and wants only those: skip
    // every window and the owner window, admit the named rows by the same
    // rule, and read their liveness per conversation (buildNamedSessionMaps).
    // Each named row classifies exactly as the full scan would; it never
    // folds, the way a deliberately named row never does.
    namedOnly?: boolean;
  },
): Promise<{
  conversations: any[];
  maps: InboxSessionMaps;
  // The subagent window (see opts.subagentWindow): newest INBOX_WINDOW_CAP
  // subagent rows inside the recency window. Empty when not requested.
  recentSubagents: any[];
  // Rows that reached the candidate set by a deliberate act rather than by
  // recency: a label's filed extras, and sessions ASSIGNED to this user but run
  // by another account. Both are exempt from the cluster cutoff (they are old
  // by design — a parked label, a decision handed over days ago) and excluded
  // from the gap analysis so their age can't bridge a gap that should hide the
  // caller's own cruft.
  deliberateIds: Set<string>;
  clusterCutoff: number;
  // The shared selection's members and its fold set (computeFold, riders
  // included): a member's fold flag is read from here, never from the cut.
  selectionIds: ReadonlySet<string>;
  belowFold: ReadonlySet<string>;
  // Whose inbox (the shared selection's viewer).
  viewer: string;
  // Conversations in this user's owner set — drives the owned_by_me flag during
  // enrichment without a per-row session_owners lookup.
  ownedByMeIds: Set<string>;
  // My owner ROWS by conversation id — enrichment stamps assigned_ping off the
  // unacknowledged handoffs (added by someone else, seen_at unset).
  myOwnerRowById: Map<string, any>;
  // My owner row for one conversation, exact whatever the owner window held
  // (see the scan): what every stamp of owned_by_me and assigned_ping reads.
  ownerRowFor: (conv: any) => Promise<any | null>;
  /** Whether the viewer may be shown a session linked to a row (listingRule). */
  listed: (conv: any) => Promise<boolean>;
  // Every cap that fired, by name. Never silent (sync-convergence C2).
  truncated: Set<InboxTruncation>;
  // Pinned rows past the newest INBOX_PINNED_CHILDREN_SCAN, in pin order.
  pinnedOverflowIds: Set<string>;
  // Rows only the escalated window seats: a wait someone else's session put
  // to the viewer. They skip the children scan, as pinned overflow does.
  escalatedOnlyIds: Set<string>;
  // Named path only: teammates of the named rows the windows would have
  // pooled, for groupPoolChildren. Never rows of their own.
  poolChildren: any[];
  // Plan handoffs by parent, newest first, among every session the scan read.
  handoffs: Map<string, any[]>;
}> {
  const dismissedCutoff = now - INBOX_DISMISSED_WINDOW_MS;
  const sessionWindowCutoff = now - INBOX_SESSION_WINDOW_MS;
  const truncated = new Set<InboxTruncation>();

  // Recent window is bounded by both the row cap AND the 30d activity window:
  // the index range stops the scan at the cutoff so old sessions are never read.
  // Pinned, dismissed, stashed and snoozed rows have their own queries below
  // and are excluded here AT THE INDEX (the four stamps pinned to absent): a
  // filed row is not recent material (shared inWorkingSet), and a stashed
  // agent keeps heartbeating, so on a busy account those fresh stamps filled
  // the 200 recent seats and cut every settled plain row older than two days
  // out of the set — dropped, not folded, so the show-old toggle had nothing
  // to show (2026-09-23).
  //
  // Subagent rows are excluded AT THE INDEX for every window. shouldShowInInbox
  // drops them anyway, but a busy account has more subagents than sessions in
  // its windows (320 of 621 candidates on one census — dismiss/stash cascade
  // to children, so the hide windows were mostly subagents), so reading them
  // cost more than the rows that survive, and they crowded real sessions out of
  // the 200-row caps. is_subagent is written as both `false` and absent, so a
  // top-level window is the union of two index ranges, merged newest-first.
  // Each range reads cap + 1 so a full window is distinguishable from an
  // overflowing one at the cost of one row.
  // The named path reads no window at all. A query starts the moment it is
  // built, not when it is awaited, so a window must not even be constructed:
  // its read set alone would re-run the caller on every write it covers.
  const noWindows = !!opts.namedOnly;
  // Every session a read below returns, noted before a cap, a skip or a drop
  // can take it: a parent still points to a handoff that is no row here.
  const sessionsRead: any[] = [];
  const noted = <T extends any[]>(rows: T): T => { for (const c of rows) sessionsRead.push(c); holdRead(ctx, rows); return rows; };
  const topLevelWindow = (
    rangeFor: (isSubagent: false | undefined) => Promise<any[]>,
    sortKey: string,
    kind: InboxTruncation,
  ) => noWindows ? Promise.resolve([] as any[]) : Promise.all([rangeFor(undefined), rangeFor(false)])
    .then(([a, b]: [any[], any[]]) => {
      const merged = noted([...a, ...b]).sort((x, y) => y[sortKey] - x[sortKey]);
      if (merged.length > INBOX_WINDOW_CAP) truncated.add(kind);
      return merged.slice(0, INBOX_WINDOW_CAP);
    });

  const plainRange = (q: any, isSubagent: boolean | undefined) => q
    .eq("user_id", userId)
    .eq("is_subagent", isSubagent)
    .eq("inbox_pinned_at", undefined)
    .eq("inbox_dismissed_at", undefined)
    .eq("inbox_stashed_at", undefined)
    .eq("inbox_snoozed_until", undefined)
    .gte("updated_at", sessionWindowCutoff);
  const recentConversationsQ = topLevelWindow((isSubagent) => ctx.db
    .query("conversations")
    .withIndex("by_user_plain_updated", (q: any) => plainRange(q, isSubagent))
    .order("desc")
    .filter(recentEligible(now))
    .take(INBOX_WINDOW_CAP + 1), "updated_at", "recent");
  const ownConversationsQ = topLevelWindow((isSubagent) => ownPlainRows(ctx, userId, isSubagent, { now, cutoff: sessionWindowCutoff, take: INBOX_WINDOW_CAP + 1 }), "updated_at", "recent");

  // Newest pins first, so overflow drops the oldest pin, never a fresh one.
  const pinnedConversationsQ = noWindows ? Promise.resolve([] as any[]) : ctx.db
    .query("conversations")
    .withIndex("by_user_pinned", (q: any) =>
      q.eq("user_id", userId).gt("inbox_pinned_at", 0)
    )
    .order("desc")
    .take(INBOX_PINNED_CAP + 1)
    .then((rows: any[]) => {
      if (rows.length > INBOX_PINNED_CAP) truncated.add("pinned");
      return noted(rows).slice(0, INBOX_PINNED_CAP);
    });

  // Nested rows the person adopted (talked to): the one window that admits a
  // nested row as a member (shared isAdoptedChild), newest adoption first,
  // inside the same 30-day horizon as the hide windows.
  const adoptedConversationsQ = noWindows ? Promise.resolve([] as any[]) : ctx.db
    .query("conversations")
    .withIndex("by_user_adopted", (q: any) =>
      q.eq("user_id", userId).gte("inbox_adopted_at", dismissedCutoff)
    )
    .order("desc")
    .take(INBOX_WINDOW_CAPS.adopted + 1)
    .then((rows: any[]) => {
      if (rows.length > INBOX_WINDOW_CAPS.adopted) truncated.add("adopted");
      return noted(rows).slice(0, INBOX_WINDOW_CAPS.adopted);
    });

  // Killed rows are excluded at the index for the same reason: a kill stamps
  // inbox_dismissed_at alongside inbox_killed_at (applyHideTransition), so the
  // dismissed window was mostly retired rows the filter throws away. A pinned
  // killed row still shows, and the pinned window below covers it.
  const dismissedConversationsQ = topLevelWindow((isSubagent) => ctx.db
    .query("conversations")
    .withIndex("by_user_live_dismissed", (q: any) =>
      q.eq("user_id", userId).eq("is_subagent", isSubagent).eq("inbox_killed_at", undefined).gte("inbox_dismissed_at", dismissedCutoff)
    )
    .order("desc")
    .take(INBOX_WINDOW_CAP + 1), "inbox_dismissed_at", "dismissed");

  // Stashed (set aside, agent still alive) mirror the dismissed window so the
  // Stashed bucket is populated even for rows older than the recent window.
  const stashedConversationsQ = topLevelWindow((isSubagent) => ctx.db
    .query("conversations")
    .withIndex("by_user_live_stashed", (q: any) =>
      q.eq("user_id", userId).eq("is_subagent", isSubagent).eq("inbox_killed_at", undefined).gte("inbox_stashed_at", dismissedCutoff)
    )
    .order("desc")
    .take(INBOX_WINDOW_CAP + 1), "inbox_stashed_at", "stashed");

  const snoozedConversationsQ = topLevelWindow((isSubagent) => ctx.db
    .query("conversations")
    .withIndex("by_user_live_snoozed", (q: any) =>
      q.eq("user_id", userId).eq("is_subagent", isSubagent).eq("inbox_killed_at", undefined).gt("inbox_snoozed_until", 0)
    )
    .order("desc")
    .take(INBOX_WINDOW_CAP + 1), "inbox_snoozed_until", "snoozed");

  // Sessions this user OWNS — run by another member's account (e.g. Mr Bot) but
  // assigned to them — surface in the OWNER's inbox alongside their own.
  // Explicit assignment outranks default team visibility: routing a session into
  // someone's inbox is a deliberate act by someone who already had access.
  //
  // Reads the canonical owner SET (session_owners), NOT the denormalized
  // owner_user_id cache: a session may have several owners and the cache only
  // holds the primary, so a secondary owner's inbox would otherwise miss it.
  // Owner rows are keyed by user alone (no denormalized updated_at — that would
  // make every conversation heartbeat fan out and patch all of its owner rows),
  // so hydrate here and apply the same recency/status window as the main scan.
  //
  // "Is this row mine?" for a candidate the window missed is ownerRowFor's.
  let ownerWindowComplete = false;
  // Live team sessions (the team owns them): read alongside the person rows,
  // a window of their own. A team past its window is recovered by id below.
  const teamOwnersP = noWindows ? Promise.resolve({ rows: [] as any[], truncated: false, truncatedTeamIds: [] as string[] }) : userMembershipsMemo(ctx, userId).then((ms) => teamOwnerRowsForUser(ctx, userId, INBOX_WINDOW_CAP, ms));
  let overflowedTeams = new Set<string>();
  const ownerRowsQ = noWindows ? Promise.resolve([] as any[]) : ctx.db
    .query("session_owners")
    .withIndex("by_user", (q: any) => q.eq("user_id", userId))
    .order("desc")
    .take(INBOX_WINDOW_CAP + 1)
    .then(async (rows: any[]) => {
      ownerWindowComplete = rows.length <= INBOX_WINDOW_CAP;
      if (!ownerWindowComplete) truncated.add("owned");
      const team = await teamOwnersP;
      overflowedTeams = new Set(team.truncatedTeamIds);
      if (team.truncated) truncated.add("owned");
      const window = rows.slice(0, INBOX_WINDOW_CAP);
      const seen = new Set(window.map((r: any) => String(r.conversation_id)));
      for (const r of team.rows) if (!seen.has(String(r.conversation_id))) window.push(r);
      return window;
    });
  // The five window scans are independent — issue them in ONE batched round
  // trip. This scan backs the heartbeat-hot sessionsLiveness/listInboxSessions
  // queries, whose latency was almost entirely sequential await depth (each
  // await is a db round trip; under load the sum crossed the system-op
  // timeout: "Your request timed out performing too many system operations").
  // The subagent window is a sibling range of the same index the recent
  // window reads (is_subagent: true). Children never crowd the top-level caps:
  // they are returned on their own, not merged into the candidate set. The
  // index pins the filing stamps to absent, so a parked parent's children
  // (stamped by the hide cascade, discarded by every caller) are never read.
  // Read on the team board too: the viewer's own rows there come from these
  // same windows, and an Agent-tool child reaches its lead only through this.
  const recentSubagentsQ: Promise<any[]> = opts.subagentWindow && !noWindows
    ? ctx.db
      .query("conversations")
      .withIndex("by_user_plain_updated", (q: any) => plainRange(q, true))
      .order("desc")
      .filter((q: any) => q.or(
        q.eq(q.field("status"), "active"),
        q.eq(q.field("status"), "completed")
      ))
      .take(INBOX_WINDOW_CAP)
      .then((rows: any[]) => { holdRead(ctx, rows); return rows; })
    : Promise.resolve([]);
  // The owners model's two windows, read only for a viewer the model can
  // reach (one of their teams has session_owners; the memo shares the read
  // with the per-row check). Each reads only rows that are the viewer's, so
  // its cap counts members (the shared inWorkingSet's twin):
  //   - nested: a subagent the viewer released from its parent and owns as
  //     its implicit starter (shared nestedSeat), newest release first. The
  //     recent index reads top-level rows only. A child whose parent died
  //     without a release has no seat here: its wait escalates (escalateWait).
  //   - escalated: a wait that reached the viewer whom no owner row names
  //     (wait_up_person), newest first.
  const modelWindowsQ: Promise<{ nested: any[]; escalated: any[] }> = noWindows
    ? Promise.resolve({ nested: [], escalated: [] })
    : ownersModelOnMemo(ctx, { user_id: userId }).then(async (on) => {
      if (!on) return { nested: [], escalated: [] };
      const [nested, escalated] = await Promise.all([
        ctx.db
          .query("conversations")
          .withIndex("by_user_subagent_released", (q: any) => q.eq("user_id", userId).eq("is_subagent", true).gte("parent_released_at", 0))
          .order("desc")
          .filter((q: any) => q.and(
            q.or(q.eq(q.field("status"), "active"), q.eq(q.field("status"), "completed")),
            q.gte(q.field("updated_at"), sessionWindowCutoff),
            q.or(q.neq(q.field("history_import"), true), q.gte(q.field("updated_at"), now - HISTORY_IMPORT_INBOX_MS)),
            // Unfiled (isFiled), and owned by its starter alone: no person
            // owner, no role, not a role's start, started by the viewer.
            q.eq(q.field("inbox_pinned_at"), undefined),
            q.eq(q.field("inbox_dismissed_at"), undefined),
            q.eq(q.field("inbox_stashed_at"), undefined),
            q.eq(q.field("inbox_snoozed_until"), undefined),
            q.eq(q.field("inbox_adopted_at"), undefined),
            q.eq(q.field("owner_user_id"), undefined),
            q.eq(q.field("org_role_id"), undefined),
            q.neq(q.field("role_started"), true),
            q.or(q.eq(q.field("author_user_id"), undefined), q.eq(q.field("author_user_id"), userId)),
            // Not finished (shared finishedChild, whose facts these are):
            // finished reviewers in the take would fill the cap and crowd out
            // a child still at work. An absent field sorts below every value.
            q.or(
              q.neq(q.field("thread_state_status"), "done"),
              q.eq(q.field("thread_state_at"), undefined),
              q.neq(q.field("pin_reopened_at"), undefined),
              q.eq(q.field("has_pending_messages"), true),
              q.eq(q.field("last_turn_origin"), "person"),
              q.gte(q.field("owners_changed_at"), q.field("parent_released_at")),
              q.and(q.neq(q.field("wait_up_count"), undefined), q.lte(q.field("message_count"), q.field("wait_up_count"))),
            ),
          ))
          .take(INBOX_WINDOW_CAPS.nested + 1),
        ctx.db
          .query("conversations")
          .withIndex("by_wait_up_person", (q: any) => q.eq("wait_up_person", userId).gte("wait_up_at", dismissedCutoff))
          .order("desc")
          // A killed or closed session waits on nobody, so it never takes a seat.
          .filter((q: any) => q.and(
            q.eq(q.field("inbox_killed_at"), undefined),
            q.or(q.eq(q.field("inbox_closed_at"), undefined), q.neq(q.field("inbox_closed_at"), q.field("inbox_dismissed_at"))),
          ))
          .take(INBOX_WINDOW_CAPS.escalated + 1),
      ]);
      if (nested.length > INBOX_WINDOW_CAPS.nested) truncated.add("nested");
      if (escalated.length > INBOX_WINDOW_CAPS.escalated) truncated.add("escalated");
      return { nested: nested.slice(0, INBOX_WINDOW_CAPS.nested), escalated: noted(escalated).slice(0, INBOX_WINDOW_CAPS.escalated) };
    });
  const [recentConversations, ownConversations, pinnedConversations, dismissedConversations, stashedConversations, snoozedConversations, ownerRows, recentSubagents, adoptedConversations, modelWindows, userMaps] =
    await Promise.all([recentConversationsQ, ownConversationsQ, pinnedConversationsQ, dismissedConversationsQ, stashedConversationsQ, snoozedConversationsQ, ownerRowsQ, recentSubagentsQ, adoptedConversationsQ, modelWindowsQ,
      // Needs nothing the windows find, and is the longest read here: 2.7 s for an account with 4,800 parked sessions.
      opts.includeLiveness && !opts.namedOnly ? buildUserSessionMaps(ctx, userId, now) : EMPTY_INBOX_MAPS]);
  const ownedByMeIds = new Set<string>(
    ownerRows.map((r: any) => r.conversation_id.toString())
  );
  const myOwnerRowById = new Map<string, any>(
    ownerRows.map((r: any) => [r.conversation_id.toString(), r])
  );
  // The owner window holds my newest INBOX_WINDOW_CAP owner rows. While it is
  // complete, absence from it is the answer; once it overflowed, a row it
  // missed is read by id, so one row reads one owner row whichever feeder
  // served it. A full account can hold more owned rows than one execution may
  // read one by one (ct-73243): past INBOX_OWNER_ROW_READS the older owner rows
  // are read as one range instead, once. That range is up to 2,000 documents
  // read in order, so an account that needs few of them never pays for it.
  let ownerRowReads = 0;
  let olderOwnerRows: Promise<{ byId: Map<string, any>; complete: boolean }> | null = null;
  const readOlderOwnerRows = () => (olderOwnerRows ??= ctx.db
    .query("session_owners")
    .withIndex("by_user", (q: any) => q.eq("user_id", userId))
    .order("desc")
    .take(INBOX_OWNER_LOOKUP_CAP + 1)
    .then((rows: any[]) => ({
      byId: new Map<string, any>(rows.map((r: any) => [r.conversation_id.toString(), r])),
      complete: rows.length <= INBOX_OWNER_LOOKUP_CAP,
    })));
  const readOwnerRow = async (conv: any, pastTeamWindow: boolean): Promise<any | null> => {
    if (!opts.namedOnly && !pastTeamWindow && ++ownerRowReads > INBOX_OWNER_ROW_READS) {
      const older = await readOlderOwnerRows();
      const row = older.byId.get(conv._id.toString());
      if (row || older.complete) return row ?? null;
    }
    return sessionOwnerRow(ctx, conv._id, userId, conv);
  };
  const ownerLookups = new Map<string, Promise<any | null>>();
  const ownerRowFor = (conv: any): Promise<any | null> => {
    const idStr = conv._id.toString();
    const held = myOwnerRowById.get(idStr);
    if (held) return Promise.resolve(held);
    // A team session of a team whose live window overflowed: recover it by id
    // (it has no owner_user_id, so the rule below would skip it).
    // A named lookup reads no team window, so every team session it meets pays the read.
    const pastTeamWindow = !conv.owner_user_id && !!conv.team_owner_team_id && (!!opts.namedOnly || overflowedTeams.has(String(conv.team_owner_team_id)));
    // An empty owner range proves nothing when it was never read.
    if (ownerWindowComplete && !opts.namedOnly && !pastTeamWindow) return Promise.resolve(null);
    // A conversation with no owner_user_id has no owner rows at all: the
    // cache names the primary owner whenever one exists (every owner-row
    // writer resyncs it through syncPrimaryOwnerCache). Only a row with an
    // owner can have me among its owners, so only that row pays the read; on
    // a full account the per-row read for every candidate and child put
    // listInboxSessions past Convex's limits (ct-73243).
    if (!conv.owner_user_id && !pastTeamWindow) return Promise.resolve(null);
    let hit = ownerLookups.get(idStr);
    if (!hit) {
      hit = readOwnerRow(conv, pastTeamWindow).then((row: any) => {
        if (row) { ownedByMeIds.add(idStr); myOwnerRowById.set(idStr, row); }
        return row ?? null;
      });
      ownerLookups.set(idStr, hit);
    }
    return hit;
  };

  const byId = new Map<string, any>();
  for (const c of recentConversations) byId.set(c._id.toString(), c);
  for (const c of ownConversations) byId.set(c._id.toString(), c);
  for (const c of pinnedConversations) byId.set(c._id.toString(), c);
  const pinnedOverflowIds = new Set<string>(
    pinnedConversations.slice(INBOX_PINNED_CHILDREN_SCAN).map((c: any) => c._id.toString()),
  );
  for (const c of dismissedConversations) byId.set(c._id.toString(), c);
  for (const c of stashedConversations) byId.set(c._id.toString(), c);
  for (const c of snoozedConversations) byId.set(c._id.toString(), c);
  for (const c of adoptedConversations) byId.set(c._id.toString(), c);
  // The model windows' rows count only under the model (dropped below when
  // the model does not apply to them, so a flag-off row's scan is unchanged).
  const modelWindowIds = new Set<string>();
  for (const c of modelWindows.nested) {
    const idStr = c._id.toString();
    if (byId.has(idStr)) continue;
    byId.set(idStr, c);
    modelWindowIds.add(idStr);
  }
  // A wait that escalated to the caller lists only while they can open the
  // session (checkConversationAccess, the conversation page's own rule): the
  // audience never names anyone else (waitAudienceOf), and a visibility
  // change or a leave hands the wait on (lib/inboxOwners rerouteEscalatedWait).
  const teamLevel = teamReadLevelMemo(ctx, userId);
  const canOpen = conversationAccessMemo(ctx, userId, teamLevel);
  const listed = listingRule(ctx, userId, { ownerRowFor, teamLevel });
  const escalatedReadable = await Promise.all(modelWindows.escalated.map(async (c: any) =>
    byId.has(c._id.toString()) || canOpen(c)));
  // A row only its escalation seats skips the per-row children scan
  // (escalatedOnlyIds) and its liveness read: it costs the scan no reads.
  const escalatedOnlyIds = new Set<string>();
  modelWindows.escalated.forEach((c: any, i: number) => {
    const idStr = c._id.toString();
    if (byId.has(idStr) || !escalatedReadable[i]) return;
    byId.set(idStr, c);
    modelWindowIds.add(idStr);
    escalatedOnlyIds.add(idStr);
  });

  // Hydrate only the owned conversations the window scans above didn't already
  // fetch (an owned session of my OWN is usually in the recent window — the get
  // would be a wasted read on a query that re-runs every heartbeat).
  const ownerRowsToHydrate = ownerRows.filter((r: any) => !byId.has(r.conversation_id.toString()));
  const ownerHydrated = await Promise.all(
    // A team session's row carries its conversation, read by the team window.
    ownerRowsToHydrate.map((r: any) => r.doc ? Promise.resolve(r.doc) : Promise.resolve(ctx.db.get(r.conversation_id)).catch(() => null))
  );
  // An owned row is admitted on the owner seat ALONE — no recency window, no
  // status gate. Assignment means the session sits in that person's inbox
  // until they act on it, whatever state it is in: a handoff they have not
  // opened for six weeks is exactly the one that must not quietly age out.
  // The cost is bounded by the owner cap the query above already applies.
  for (const conv of ownerHydrated) {
    if (!conv) continue;
    noted([conv]);
    byId.set(conv._id.toString(), conv);
  }

  // TEAM SCOPE (inbox "team mode"): fold every teammate's team-visible session
  // into the candidate set, on top of the caller's own sessions above — so the
  // team board is a SUPERSET of the personal inbox. Visibility uses the exact
  // same rule as the team feed and search (createTeamFeedFilter), so the two can
  // never disagree about what's shared. Only the recent window is scanned per
  // member (active/completed, not their personally dismissed/stashed rows — that
  // is the teammate's own triage, not this board's). The caller's own rows are
  // skipped here; they were already gathered by the by_user scans above (which
  // also cover the caller's PRIVATE sessions, correctly visible to themselves).
  if (opts.teamScope) {
    const teamFilter = await createTeamFeedFilter(ctx, opts.teamScope);
    // The caller's own triage of teammates' rows (inbox_hides): a stash or
    // dismiss on a row they neither run nor own cannot live on the row, so it
    // lives here, and the board skips it the same way it skips the owner's.
    const viewerHidden = await viewerHiddenConversationIds(ctx, userId);
    const otherMemberIds = teamFilter.memberships
      .map((m) => m.user_id)
      .filter((id) => id.toString() !== userId.toString());
    if (otherMemberIds.length > TEAM_INBOX_MEMBER_CAP) truncated.add("members");
    const memberIds = otherMemberIds.slice(0, TEAM_INBOX_MEMBER_CAP);
    // A teammate's rows come through the same plain index as the caller's
    // recent window, keyed by the runner and filtered to this team: the
    // team index ranks by activity alone, and a teammate's stashed agents
    // keep heartbeating, so on a busy member those fresh stamps took every
    // per-member seat and the board dropped their settled sessions. The
    // filed windows a teammate's triage decides (dismissed, stashed,
    // snoozed) stay off the board; a teammate's pin is a session like any
    // other, so the pinned rows in this team are read on their own.
    const inTeamAndLive = (q: any) => q.and(
      q.eq(q.field("team_id"), opts.teamScope),
      q.or(q.eq(q.field("status"), "active"), q.eq(q.field("status"), "completed")),
    );
    const memberScans = await Promise.all(memberIds.map((memberId) => Promise.all([
      ...([undefined, false] as const).map((isSubagent) => ctx.db
        .query("conversations")
        .withIndex("by_user_plain_updated", (q: any) => q
          .eq("user_id", memberId)
          .eq("is_subagent", isSubagent)
          .eq("inbox_pinned_at", undefined)
          .eq("inbox_dismissed_at", undefined)
          .eq("inbox_stashed_at", undefined)
          .eq("inbox_snoozed_until", undefined)
          .gte("updated_at", sessionWindowCutoff))
        .order("desc")
        .filter(inTeamAndLive)
        .take(TEAM_INBOX_PER_MEMBER_CAP + 1)),
      ctx.db
        .query("conversations")
        .withIndex("by_user_pinned", (q: any) => q.eq("user_id", memberId).gt("inbox_pinned_at", 0))
        .order("desc")
        .filter((q: any) => q.and(inTeamAndLive(q), q.gte(q.field("updated_at"), sessionWindowCutoff)))
        .take(TEAM_INBOX_PER_MEMBER_CAP + 1),
    ]).then((ranges: any[][]) => {
      const merged = noted(ranges.flat()).sort((x, y) => y.updated_at - x.updated_at);
      if (merged.length > TEAM_INBOX_PER_MEMBER_CAP) truncated.add("member_rows");
      return merged.slice(0, TEAM_INBOX_PER_MEMBER_CAP);
    })));
    for (const memberRecent of memberScans) {
      for (const c of memberRecent) {
        if (byId.has(c._id.toString())) continue;
        if (c.is_subagent || !shouldShowInInbox(c)) continue; // a pinned killed row, a child
        if (viewerHidden.has(c._id.toString())) continue; // the caller's triage of it
        if (!teamFilter.isVisible(c)) continue;
        // Shared as a summary: the row lists, its prompt text and images do not.
        byId.set(c._id.toString(), teamFilter.contentVisible(c) ? c : { ...c, team_summary_only: true });
      }
    }
  }

  // Hydrate explicitly-requested conversations the windows above missed: own
  // or owned-by-me sessions (the inbox is "mine"), and under namedOnly any the
  // caller may open; cap mirrors the window size.
  const extraIds = new Set(opts.extraConvIds ?? []);
  let extraBudget = 200;
  for (const idStr of extraIds) {
    if (byId.has(idStr) || extraBudget <= 0) continue;
    let conv: any = null;
    try { conv = await ctx.db.get(idStr as Id<"conversations">); } catch { conv = null; }
    if (!conv) continue;
    noted([conv]);
    // Not the runner: admit an owner (ownerRowFor records it), or, named alone (cast sessions <id>), one the caller may open.
    if (conv.user_id.toString() !== userId.toString() && !(await ownerRowFor(conv)) && !(opts.namedOnly && await canAccessConversation(ctx, userId, conv))) continue;
    if (conv.status !== "active" && conv.status !== "completed") continue;
    byId.set(idStr, conv);
    extraBudget--;
  }
  // Every candidate's owner row before anything reads ownedByMeIds (the
  // assignment drop, the fold, the working set): a no-op while the owner
  // window is complete.
  if (truncated.has("owned")) await Promise.all([...byId.values(), ...recentSubagents].map(ownerRowFor));

  // Assignment moves the session into the owners' inboxes. The recent / pin /
  // stash windows are keyed on the runner (`user_id`), so without this drop a
  // session handed to a teammate stays in the host's QUESTIONS and Needs You
  // while also sitting in the assignee's owned window.
  //
  // Only rows the caller RUNS are dropped, and only when the caller did not ask
  // for them by id. A teammate's row is here because the team board shows the
  // team (its owner says nothing about my inbox), and an explicitly requested
  // id was named by the caller — neither is mine to hide.
  //
  // Under the owners model (team feature session_owners, read off each
  // session's team) the inbox is exactly the sessions the caller owns: every
  // candidate wears its owner fields (lib/inboxOwners), so the shared
  // membership and placement read them, and a row the caller reached through
  // their own windows but does not own leaves, run on their account or not.
  // Assignment is then the owners rule itself, not a drop.
  const uidForAssign = userId.toString();
  const escalatedIds = new Set<string>();
  const owned = await Promise.all([...byId.values()].map((conv) => withInboxOwners(ctx, conv)));
  for (const conv of owned) byId.set(conv._id.toString(), conv);
  for (const [idStr, conv] of [...byId.entries()]) {
    if (modelWindowIds.has(idStr) && !underOwnersModel(conv)) {
      byId.delete(idStr);
      continue;
    }
    if (underOwnersModel(conv)) {
      // A wait that escalated to the caller holds its seat in the escalated
      // window (the shared escalatedSeat reads the same wait off the row).
      if (escalatedToViewer(conv, uidForAssign)) escalatedIds.add(idStr);
      const mine = conv.user_id?.toString() === uidForAssign || ownedByMeIds.has(idStr) || escalatedIds.has(idStr) || modelWindowIds.has(idStr);
      if (mine && !extraIds.has(idStr) && !isInboxMember({ ...conv, owned_by_me: ownedByMeIds.has(idStr) }, uidForAssign)) byId.delete(idStr);
      continue;
    }
    if (conv.user_id?.toString() !== uidForAssign) continue;
    if (extraIds.has(idStr)) continue;
    if (
      isAssignedAwayFromViewer(
        { owner_user_id: conv.owner_user_id, owned_by_me: ownedByMeIds.has(idStr) },
        uidForAssign,
      )
    ) {
      byId.delete(idStr);
    }
  }

  const pastCap = recentPastCap([...recentConversations, ...ownConversations], byId, INBOX_WINDOW_CAP, (id) => extraIds.has(id) || ownedByMeIds.has(id) || escalatedIds.has(id));
  if (pastCap.length > 0) truncated.add("recent");
  for (const id of pastCap) byId.delete(id);

  const conversations = Array.from(byId.values());

  const deliberateIds = new Set<string>(extraIds);
  for (const c of conversations) {
    const idStr = c._id.toString();
    if (ownedByMeIds.has(idStr) && c.user_id.toString() !== userId.toString()) {
      deliberateIds.add(idStr);
    }
  }

  // The named path's children: liveness for them, and the teammates the full
  // scan's windows would have pooled, so a teammate's ask still surfaces on
  // its lead (groupPoolChildren) without the teammate becoming a row here.
  let poolChildren: any[] = [];
  let maps: InboxSessionMaps = userMaps;
  if (opts.includeLiveness && opts.namedOnly) {
    const named = await buildNamedSessionMaps(ctx, userId, conversations, now);
    maps = named.maps;
    poolChildren = noted(named.children).filter((c: any) => !byId.has(c._id.toString()) && pooledByWindows(c, userId, now));
  }

  // buildUserSessionMaps only covers managed_sessions belonging to THIS user;
  // an owned foreign-run session's daemon rows belong to the running account,
  // so merge its liveness per-conversation or the row would always classify as
  // dead/idle even while the runner's agent is actively working.
  // A row only its escalation seats is a current wait (membership reads the
  // wait off the row, so an ended one already left): a blocking ask with no
  // message since, waiting on a person whatever its daemon says. Its
  // placement needs no liveness, so the escalated window costs no reads.
  const foreignConvs = conversations.filter((c) => c.user_id.toString() !== userId.toString() && !escalatedOnlyIds.has(c._id.toString()));
  if (opts.includeLiveness && foreignConvs.length > 0) {
    await mergeForeignConversationLiveness(ctx, maps, foreignConvs, now);
  }

  // The fold cutoff comes from the SHARED selection + fold (sync-convergence
  // C4): selectWorkingSet over the caller's own and owned rows (teammate rows
  // are outside the personal selection — team scope is outside the compare),
  // then computeFold's 12h gap cut over the recent-only members. Pinned,
  // dismissed, stashed and owned rows are deliberate and neither fold nor
  // bridge a gap; deliberately-filed rows (label extras, sessions assigned to
  // me) are outside the selection and fold-exempt on every channel — which is
  // what makes inboxForCLI's cutoff identical to the overlay's even when the
  // CLI hydrates extras the overlay never sees. A window the selection
  // overflows names itself in `truncated` like the scan's own caps.
  const uidStr = userId.toString();
  const selectionInput: any[] = [];
  // Named rows are deliberate: outside the selection, so they never fold.
  for (const c of opts.namedOnly ? [] : conversations) {
    const idStr = c._id.toString();
    if (c.user_id.toString() !== uidStr && !ownedByMeIds.has(idStr) && !escalatedIds.has(idStr)) continue;
    selectionInput.push(ownedByMeIds.has(idStr) ? { ...c, owned_by_me: true } : c);
  }
  const selection = selectWorkingSet(selectionInput, now, uidStr);
  for (const kind of selection.truncated) truncated.add(kind);
  const { cutoff: clusterCutoff, belowFold } = computeFold(selection.members, uidStr);

  return {
    conversations, maps, deliberateIds, clusterCutoff, selectionIds: new Set(selection.members.keys()), belowFold, viewer: uidStr,
    ownedByMeIds, myOwnerRowById, ownerRowFor, listed, truncated, pinnedOverflowIds, escalatedOnlyIds, recentSubagents, poolChildren,
    handoffs: handoffsByParent(sessionsRead),
  };
}

// Would one of the windows above have read this row? The named path asks it
// of a named row's teammates, which the full scan pools only when a window
// holds them: the runner's own top level rows, live or completed, updated
// inside the session window or filed inside the dismissed window, never a
// killed row unless pinned.
function pooledByWindows(c: any, userId: Id<"users">, now: number): boolean {
  if (c.user_id?.toString() !== userId.toString()) return false;
  if (isAdoptedChild(c)) return c.inbox_adopted_at >= now - INBOX_DISMISSED_WINDOW_MS;
  if (c.is_subagent) return false;
  if (c.status !== "active" && c.status !== "completed") return false;
  if (c.inbox_pinned_at) return true;
  if (c.inbox_killed_at) return false;
  const filedAt = c.inbox_dismissed_at ?? c.inbox_stashed_at;
  if (filedAt !== undefined) return filedAt >= now - INBOX_DISMISSED_WINDOW_MS;
  if (c.inbox_snoozed_until) return true;
  return c.updated_at >= now - INBOX_SESSION_WINDOW_MS;
}

// The per-row fold flag over a scan: a selection member reads the shared fold
// set (so a teammate folds with its lead — computeFold's ride), and a row
// outside the selection (a team row, a filed extra, an assigned session) reads
// the per-row cut, 0 for the deliberate ones. Pure over the doc and the scan
// so the base list, the liveness overlay and the CLI agree byte for byte.
export function belowFoldFor(
  scan: { selectionIds: ReadonlySet<string>; belowFold: ReadonlySet<string>; deliberateIds: ReadonlySet<string>; ownedByMeIds: ReadonlySet<string>; clusterCutoff: number; viewer: string },
  conv: { _id: { toString(): string } | string; updated_at: number; has_pending_messages?: boolean | null; inbox_pinned_at?: number | null; inbox_dismissed_at?: number | null; inbox_stashed_at?: number | null },
): boolean {
  const cid = conv._id.toString();
  if (scan.selectionIds.has(cid)) return scan.belowFold.has(cid);
  return isBelowFoldAt(conv as any, scan.deliberateIds.has(cid) || scan.ownedByMeIds.has(cid) ? 0 : scan.clusterCutoff, scan.viewer);
}

// `truncated` as the payload carries it: the fixed alphabet's order, so two
// executions that hit the same caps serialize identically.
function truncatedList(truncated: Set<InboxTruncation>): InboxTruncation[] {
  return INBOX_TRUNCATION_KINDS.filter((k) => truncated.has(k));
}

export async function computeInboxSessions(
  ctx: any,
  userId: Id<"users">,
  opts: {
    show_all?: boolean;
    includeLiveness?: boolean;
    fastFieldsInOverlay?: boolean;
    // Explicitly-requested conversations (a label's filed set) hydrated into the
    // candidate pool regardless of the recency window — labels exist to park old
    // sessions. Deliberately filed, so also exempt from cluster-hiding.
    extraConvIds?: string[];
    // Inbox "team mode": also fold in every teammate's team-visible session from
    // this team (superset of the personal inbox). See scanInboxConversations.
    teamScope?: Id<"teams">;
    // Stamp every top-level row with the inbox projection (bucket, work_state,
    // asking, below_fold) through the shared placement function. Only the CLI
    // inbox opts in: the web base list must never carry a bucket (the overlay
    // owns it — sync-convergence C1). Requires includeLiveness.
    projection?: boolean;
    // Only the named extraConvIds, read per conversation (scan's namedOnly).
    namedOnly?: boolean;
    // With namedOnly: list a named row even when it is killed. A flow run reads the session its change came from
    // this way (flows.md FL4): a killed subject still owns the change, and the run needs its row to revive it.
    includeKilled?: boolean;
    // An agent reads: a session started without memory is not listed.
    leaveOutNoMemory?: boolean;
    // Debug-only (timing harness) — see InboxEnrichSkip.
    _skip?: InboxEnrichSkip;
    // The split wire form's hot set (shared/contracts/inboxSplit), read off
    // each row before its stamps are stripped. Only splitInboxList asks.
    splitHot?: boolean;
  },
): Promise<{ sessions: any[]; hidden_count: number; truncated: InboxTruncation[]; hot_ids?: Set<string> }> {
  // Liveness (agent_status/is_idle/...) is heartbeat-derived and is the reason this
  // query re-runs ~every second. The live web subscription opts OUT (includeLiveness:
  // false) and gets those fields from the lightweight `sessionsLiveness` overlay; all
  // other callers (inboxForCLI, listInboxSessionsPaginated) default to true and are
  // unchanged. Default MUST stay true — inboxForCLI classifies work-state from it.
  const includeLiveness = opts.includeLiveness !== false;
  // The AUQ probe (one last-message read per non-idle row) exists to compute
  // awaiting_input / is_idle — fields stripInboxLiveness nulls when liveness is
  // excluded, so on that path the read is pure waste. The web's live
  // subscription gets those fields from the sessionsLiveness overlay instead.
  const enrichSkip0: InboxEnrichSkip | undefined = includeLiveness
    ? opts._skip
    : { ...(opts._skip ?? {}), auq: true };
  // The CLI's list and the team board never draw a child on its parent's
  // card (below), so they never read the adopted ones past the page.
  const enrichSkip: InboxEnrichSkip | undefined = opts.projection || opts.teamScope ? { ...(enrichSkip0 ?? {}), adopted: true } : enrichSkip0;
  // The projection clock: every window bound, the cluster cut and every
  // liveness threshold compare against the minute, so two executions inside
  // one minute over the same data are byte identical (sync-convergence C2).
  const now = inboxEpoch(Date.now());
  const fastFieldsInOverlay = !includeLiveness && opts.fastFieldsInOverlay === true;
  const scan = await scanInboxConversations(ctx, userId, now, {
    includeLiveness,
    extraConvIds: opts.extraConvIds,
    teamScope: opts.teamScope,
    subagentWindow: fastFieldsInOverlay,
    namedOnly: opts.namedOnly,
  });
  const { conversations, maps, truncated, pinnedOverflowIds, escalatedOnlyIds } = scan;
  // The child rows whose fast fields the overlay owns (see the scan's
  // subagentWindow). A child outside the window keeps message_count and
  // updated_at on its list row: the overlay never sees it, so a stripped row
  // would stay null on the client forever (an idle Agent-tool subagent showed
  // an idle age of 20705 days — Date.now() minus nothing).
  const overlayOwnedChildIds = new Set<string>(scan.recentSubagents.map((c: any) => c._id.toString()));

  let hiddenCount = 0;
  const results: any[] = [];
  const childRowIds = new Set<string>();
  // Parked rows skip the per-row children scan (see enrichInboxSessionRow), so
  // their implementation-session pointer resolves from the candidate pool
  // instead — a recently active plan-handoff child is already in the recent
  // window, zero extra reads (scan.handoffs).
  // One memoized get for every per-row reference (plan/task/workflow run, the
  // acting bot, run-by / owner users): rows share these ids heavily, and each
  // duplicate read counts against the same system-operation budget. It is the
  // owners read's own memo, so a parent or starter the scan already read for
  // a row's owners is not read again.
  const getDoc = inboxMemoGet(ctx);
  const mayOpen = conversationAccessMemo(ctx, userId);
  // Rows are independent — enrich them concurrently (sequential per-row awaits
  // made this heartbeat-hot path slow enough to time out under load; see
  // computeSessionsLiveness). Assembly below stays in candidate order.
  const includeKilled = !!opts.includeKilled && !!opts.namedOnly;
  const shownConvs = conversations.filter((conv) => !(opts.leaveOutNoMemory && leavesNoMemory(conv)) && (shouldShowInInbox(conv) || (includeKilled && shouldShowInInbox({ ...conv, inbox_killed_at: undefined }))));
  const enrichedRows = await Promise.all(shownConvs.map(async (conv) => {
    // Deliberately-filed rows (label extras, sessions assigned to me by another
    // account) never cluster-hide: an assignment routes a session into my inbox
    // on purpose, and it stays there until I dismiss it — otherwise a decision
    // handed over on Friday is silently gone by Monday while `cast sessions`
    // with explicit ids still lists it as needs input. Owned rows are a
    // deliberate window in the shared selection (C4), so they are fold-exempt
    // for the same reason.
    // Pinned rows past the newest INBOX_PINNED_CHILDREN_SCAN skip the children
    // scan unless the caller asked for everything: children are never counted,
    // and the scan was the read that hit the system-operation limit.
    // A row only its escalation seats skips it always: a wait put to the
    // viewer files by its own liveness, never a child's.
    const rowSkip = (!opts.show_all && pinnedOverflowIds.has(conv._id.toString())) || escalatedOnlyIds.has(conv._id.toString())
      ? { ...(enrichSkip ?? {}), children: true }
      : enrichSkip;
    const { row, subagentChildren, dismissed, stashed, hidden } = await enrichInboxSessionRow(ctx, conv, maps, now, belowFoldFor(scan, conv), rowSkip, getDoc, scan.listed);
    if ((dismissed || stashed) && !row.implementation_session) {
      const impl = await listedHandoff(scan.handoffs.get(conv._id.toString()) ?? [], scan.listed);
      if (impl) row.implementation_session = impl;
    }
    // The scan holds my owner rows (the owner window plus any extra id it
    // admitted past that window's cap), so no per-row lookup here.
    await stampInboxViewerFields(row, conv, userId, await scan.ownerRowFor(conv), getDoc);
    return { conv, row, subagentChildren, dismissed, stashed, hidden };
  }));
  // The stamp for a subagent child row, assembled below and applied where the
  // children are emitted. A child never reaches the enriched top-level rows —
  // shouldShowInInbox drops subagents from the candidate set — so the emission
  // under its parent is the ONLY one it gets, and leaving it stampless made
  // every `cast sessions <subagent-id>` throw in tallyInboxRows and lose the
  // whole inbox with it (ct-49761). Null when the caller didn't ask for a
  // projection: the web base list must never carry a bucket (C1).
  let stampChildRow: ((child: any, row: any) => void) | null = null;
  if (opts.projection && includeLiveness) {
    // The same placement the liveness overlay stamps (computeSessionsLiveness):
    // one classifier, one alphabet. The asking inputs come from the candidate
    // pool plus the children the per-row scans already read.
    const childrenByParent = groupPoolChildren([...conversations, ...scan.poolChildren]);
    for (const r of enrichedRows) {
      if (r.subagentChildren.length === 0) continue;
      const pid = r.conv._id.toString();
      const seen = new Set((childrenByParent.get(pid) ?? []).map((c: any) => c._id.toString()));
      const merged = [...(childrenByParent.get(pid) ?? [])];
      for (const c of r.subagentChildren) if (!seen.has(c._id.toString())) merged.push(c);
      childrenByParent.set(pid, merged);
    }
    // Decisions FIRST: a parent already asking through a pending `cast decide`
    // never spends child message probes (see buildAskingParents).
    const pendingDecisionIds = await loadPendingDecisionConvIds(ctx, userId);
    const { asking: askingParents } = await buildAskingParents(ctx, childrenByParent, maps, now, pendingDecisionIds, undefined, truncated);
    for (const r of enrichedRows) {
      const cid = r.conv._id.toString();
      const asking = rowAsks(r.conv, ownAsk(r.row, r.conv), pendingDecisionIds.has(cid), askingParents.has(cid));
      const placement = placeConversationRow(r.conv, r.row, asking, r.row.last_user_message, now);
      r.row.bucket = placement.bucket;
      r.row.work_state = placement.work_state;
      r.row.asking = asking;
      r.row.below_fold = r.hidden;
    }
    // A teammate rides its lead's bucket here too (the shared
    // rideLeadPlacements), so `cast sessions` files the team where the
    // overlay and the web do.
    const byId = new Map(enrichedRows.map((r) => [r.conv._id.toString(), r]));
    const childLive = new Set([...childrenByParent].filter(([, children]) => hasLiveNestedChild(children, maps, now)).map(([pid]) => pid));
    const rideRowOf = (id: string) => (childLive.has(id) ? { ...byId.get(id)?.conv, child_live: true } : byId.get(id)?.conv);
    rideLeadPlacements(new Map(enrichedRows.map((r) => [r.conv._id.toString(), r.row as { bucket: InboxBucket }])), rideRowOf);
    // Children go through the SAME placement call as their parents, off the
    // same clock and the same asking inputs. A child has no probed last user
    // message (buildSubagentChildRow leaves it null), which is the honest
    // input: null means "not probed", exactly what the top-level path passes
    // for a row whose probe was skipped.
    stampChildRow = (child, row) => {
      const cid = child._id.toString();
      const asking = rowAsks(child, ownAsk(row, child), pendingDecisionIds.has(cid), askingParents.has(cid));
      const placement = placeConversationRow(child, row, asking, row.last_user_message, now);
      row.bucket = placement.bucket;
      row.work_state = placement.work_state;
      row.asking = asking;
      // A child is emitted only under a shown parent, so it is never below the
      // fold on its own account.
      row.below_fold = false;
    };
  }
  // An adopted child is a top-level row of its own (shared isAdoptedChild),
  // never emitted a second time as a child row.
  const topLevelIds = new Set(enrichedRows.map((r) => r.conv._id.toString()));
  for (const r of enrichedRows) {
    if (r.hidden) {
      hiddenCount++;
      if (!opts.show_all) continue;
    }
    results.push(r.row);
    // Don't surface subagents under a dismissed/stashed parent — they used to be
    // invisible (parent was excluded from the idle query entirely) and
    // exposing them now would make active buckets pick them up as orphans.
    if (r.dismissed || r.stashed) continue;
    // Under the owners model a child belongs to the session it works for,
    // not to the viewer: it still rides that session's card, carrying its
    // owner stamps so the client nests it there and files it nowhere else.
    // Only the web's own inbox draws them on a card: the CLI's list and the
    // team board would count each one as a session of its own.
    const parentOwns = underOwnersModel(r.conv);
    if (parentOwns && (opts.projection || opts.teamScope)) continue;
    for (const child of r.subagentChildren) {
      if (topLevelIds.has(child._id.toString())) continue;
      const childOwnerRow = await scan.ownerRowFor(child);
      if (parentOwns && !nestedOnParentCard(child, userId, childOwnerRow)) continue;
      const childRow = await buildSubagentChildRow(child, maps, now, r.conv._id, (id) => ctx.db.get(id), mayOpen);
      if (parentOwns) Object.assign(childRow, parentOwnedChildFields(child, r.conv._id));
      await stampInboxViewerFields(childRow, child, userId, childOwnerRow, getDoc);
      stampChildRow?.(child, childRow);
      childRowIds.add(childRow._id.toString());
      results.push(childRow);
    }
  }
  // A worker the caller named whose parent is not a row here (the line's
  // runner names each station's hand alone) has no parent to be listed under,
  // so it is emitted on its own, through the same child row and stamp.
  const namedIds = new Set(opts.extraConvIds ?? []);
  for (const child of conversations) {
    const id = child._id.toString();
    if (!namedIds.has(id) || childRowIds.has(id) || topLevelIds.has(id) || !child.parent_conversation_id) continue;
    if (!(child.is_subagent || !child.parent_message_uuid)) continue;
    const childRow = await buildSubagentChildRow(child, maps, now, child.parent_conversation_id, (docId) => ctx.db.get(docId), mayOpen);
    await stampInboxViewerFields(childRow, child, userId, await scan.ownerRowFor(child), getDoc);
    stampChildRow?.(child, childRow);
    childRowIds.add(id);
    results.push(childRow);
  }

  sortInboxRows(results);
  // A live row's stamps (updated_at, last_heartbeat) ride the overlay, so the
  // stripped row looks cold to the split however busy the session is, and every
  // change to it (status, pending, a summary) forced every client to refetch the
  // whole list. Hotness is judged here, on the row as it was.
  const hotIds = opts.splitHot ? new Set<string>() : undefined;
  if (!includeLiveness) {
    for (const row of results) {
      const id = row._id.toString();
      if (hotIds && isHotRow(row, now)) hotIds.add(id);
      stripInboxLiveness(row, fastFieldsInOverlay && (!childRowIds.has(id) || overlayOwnedChildIds.has(id)));
    }
  }
  return { sessions: results, hidden_count: hiddenCount, truncated: truncatedList(truncated), ...(hotIds ? { hot_ids: hotIds } : {}) };
}

export const listInboxSessions = query({
  args: {
    show_all: v.optional(v.boolean()),
    // Live subscription opts out of heartbeat-derived liveness (it rides the
    // separate `sessionsLiveness` overlay) so heartbeats stop re-pushing the whole
    // inbox. Defaults to true so older / un-redeployed clients that read liveness
    // straight off this query keep working unchanged.
    include_liveness: v.optional(v.boolean()),
    // Opt-in: omit message_count/updated_at from rows (they ride sessionsLiveness).
    fast_fields_in_overlay: v.optional(v.boolean()),
    // Ignored cache-buster: lets the recovery poll force a real round-trip
    // instead of being served the live subscription's stalled cache. See the
    // matching `_probe` arg on users.getCurrentUser.
    _probe: v.optional(v.number()),
    // The split wire form (shared/contracts/inboxSplit): the live subscription
    // asks for it, so a change re-sends the recent rows and a hash, not the
    // whole working set. One-shot fetches leave it off and get every row.
    split: v.optional(v.boolean()),
    // With split: the cold rows the caller holds (heldHashes). Those that differ ship too.
    have: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return args.split ? splitInboxList({ sessions: [], hidden_count: 0, truncated: [] }) : { sessions: [], hidden_count: 0, truncated: [] };
    const sizes = sampledReadSizes(ctx, "listInboxSessions");
    const result = await computeInboxSessions(sizes.ctx, userId, {
      show_all: args.show_all,
      includeLiveness: args.include_liveness,
      fastFieldsInOverlay: args.fast_fields_in_overlay,
      splitHot: args.split,
    });
    sizes.log();
    return args.split ? splitInboxList(result, args.have) : result;
  },
});

// The split forms. `now` is the projection epoch, as every inbox clock is, so
// two executions inside one minute stay byte identical (sync-convergence C2).
export function splitInboxList(result: { sessions: any[]; hidden_count: number; truncated: InboxTruncation[]; hot_ids?: Set<string> }, have?: string[]) {
  const { ids, hot, cold_hash } = splitRows(result.sessions.map((r) => [r._id.toString(), r]), inboxEpoch(Date.now()), undefined, result.hot_ids, have);
  return { split: true as const, ids, hot: hot.map(([, r]) => r), cold_hash, hidden_count: result.hidden_count, truncated: result.truncated };
}

export function splitInboxLiveness(result: { liveness: Record<string, any>; projection?: any }, have?: string[]) {
  const { ids, hot, cold_hash } = splitRows(Object.entries(result.liveness), inboxEpoch(Date.now()), undefined, undefined, have);
  // Hot rows are keyed by id, so they pack under the field limit like the whole map.
  const { head, more } = packWireMap(Object.fromEntries(hot));
  return { split: true as const, ids, hot: head, ...(more ? { hot_more: more } : {}), cold_hash, projection: result.projection };
}

// Resolve which team the inbox "team mode" scopes to, membership-gated. A client
// may pass any activeTeamId, so this is a real access check, not a hint: the
// caller must actually belong to the team or nothing is returned. Falls back to
// the user's active/default team when no explicit team is passed.
async function resolveInboxTeamScope(
  ctx: any,
  userId: Id<"users">,
  activeTeamId?: Id<"teams">,
): Promise<Id<"teams"> | null> {
  if (activeTeamId) {
    return (await isTeamMember(ctx, userId, activeTeamId)) ? activeTeamId : null;
  }
  // No team named: the one the user is working in, through the one resolver
  // that reads that pointer and proves the membership behind it.
  return (await activeTeamMembershipFor(ctx, userId))?.teamId ?? null;
}

// Inbox "team mode": the same fully-enriched inbox rows as listInboxSessions, but
// the candidate set is the whole team's team-visible sessions (superset of the
// caller's own). Membership-gated via resolveInboxTeamScope. Mirrors the
// personal query's liveness split — the live subscription passes
// include_liveness:false and rides teamSessionsLiveness — so team mode is as
// heartbeat-cheap as the personal inbox. `fast_fields_in_overlay` is the same
// opt-in as the personal list: the per-message and per-model-call fields ride
// teamSessionsLiveness, so a streaming teammate stops re-pushing the board.
export const listTeamInboxSessions = query({
  args: {
    activeTeamId: v.optional(v.id("teams")),
    show_all: v.optional(v.boolean()),
    include_liveness: v.optional(v.boolean()),
    fast_fields_in_overlay: v.optional(v.boolean()),
    _probe: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { sessions: [], hidden_count: 0, truncated: [], team_id: null };
    const teamScope = await resolveInboxTeamScope(ctx, userId, args.activeTeamId);
    if (!teamScope) return { sessions: [], hidden_count: 0, truncated: [], team_id: null };
    const result = await computeInboxSessions(ctx, userId, {
      show_all: args.show_all,
      includeLiveness: args.include_liveness,
      fastFieldsInOverlay: args.fast_fields_in_overlay,
      teamScope,
    });
    return { ...result, team_id: teamScope.toString() };
  },
});

// The heartbeat-derived fields the sessionsLiveness overlay ships — the exact set the
// full row (enrichInboxSessionRow) exposes and the web client merges via syncOverlay.
export type LivenessFields = {
  // The daemon's own status, before any trust rule: every reader (this file's
  // placement included) derives the verdict at its own clock through
  // trustedStatusAt, since a verdict does not replay at a later instant
  // (ct-56054).
  agent_status: string | null;
  is_idle: boolean;
  is_unresponsive: boolean;
  awaiting_input: boolean;
  is_connected: boolean;
  tmux_session: string | null;
  claude_backend: "sdk" | null; // "sdk" while the session runs in an Agent SDK host
  permission_mode: string | null;
  // Start of the agent process currently behind this conversation. Rides the
  // overlay rather than the base row because it changes on restart, exactly
  // when the rest of the liveness picture does.
  agent_started_at: number | null;
  // The daemon's verified open background work (shared/contracts/openTasks) —
  // overlay-borne for the same reason: it changes when the session parks or
  // wakes, and the inbox draws its "↳ Background …" rows from it.
  open_tasks: any[] | null;
  open_tasks_at: number | null;
  // Fast fields (see INBOX_FAST_FIELDS): exact values for clients whose base
  // list omits them.
  message_count: number;
  updated_at: number;
  // Whether the newest user turn permits a structural park (machine-delivered
  // or absent — dormancy.lastTurnAllowsPark). Overlay-borne so the replica can
  // run the armed-trigger/loop park rule without the message body the server's
  // probe covered (sync-convergence C1).
  last_turn_allows_park: boolean;
  // The is_idle inputs (ct-47609), so a replica re-derives idleness,
  // responsiveness and the status trust at its own clock (shared deriveLiveAt).
  agent_status_updated_at: number | null;
  // The settle's own facts (ct-49533). agent_status_boundary is a placement
  // input (a boundary settle carries no verdict); turn_completed_at is the
  // per-turn identity a completion consumer dedupes on.
  agent_status_boundary: boolean | null;
  turn_completed_at: number | null;
  hibernated_at?: number | null;
  last_heartbeat: number | null;
  last_role_is_user: boolean;
  auq_open: boolean;
  daemon_alive_until: number | null;
  producing_until: number | null;
  // A child (rollupParentIdOf) is asking: the rollup the replica cannot
  // compute when that child lives outside its scan window. Member rows only.
  child_asking?: boolean;
  child_asking_until?: number | null;
  // A nested child is live: lifts a standing session whose only work is a
  // subagent (rideLeadPlacements). Member rows only.
  child_live?: boolean;
  // What the agent is doing now (conversations.activity), overlay borne so a
  // tool call rides the flush push the overlay already makes and never
  // re-pushes the session list. Clients show it only while the row is working
  // and the stamp is fresh (shared isSessionActivityFresh).
  activity: SessionActivity | null;
  // Wake cost (wakeFieldsOf): fast fields, see INBOX_FAST_FIELDS.
  context_tokens: number | null;
  last_model_call_at: number | null;
};

// The projection stamps (sync-convergence C1/C3): the row's placement, its
// classifier verdict, the asking flag behind the questions bucket, the fold
// flag, and the time flip — computed once here, rendered everywhere.
export type InboxProjectionRowFields = {
  bucket: InboxBucket;
  work_state: WorkState;
  asking: boolean;
  below_fold: boolean;
  bucket_stale_at: number | null;
  stale_bucket: InboxBucket | null;
};

export type InboxLivenessRow = LivenessFields & InboxProjectionRowFields;

// A row in the overlay map: a projection MEMBER carries facts + stamps
// (InboxLivenessRow); a live probed CHILD carries facts only — no bucket key —
// so replicas can compute parent rollups from replicated child facts (C1).
export type InboxOverlayRow = LivenessFields & Partial<InboxProjectionRowFields>;

// The projection fields, by name: what the paginated / byIds / base channels
// must never carry (the overlay owns them), and what a client strips from
// every incoming sessions row before its merge. The list itself lives in the
// shared module (sync-convergence C1) so the client's strip list is the same
// constant; re-exported for existing importers.
export { INBOX_PROJECTION_FIELDS } from "@codecast/shared/contracts";

// Convex env kill switch for the digest compare (sync-convergence C8): with
// `npx convex env set INBOX_DIGEST_DISABLED 1` every overlay payload carries
// set_digest null and every deployed client skips compare and heal.
export function inboxDigestDisabled(): boolean {
  try {
    return process.env.INBOX_DIGEST_DISABLED === "1";
  } catch {
    return false;
  }
}

// Foreign-run parents (a session run by another account but in my inbox) are
// the one blind spot of the pool-derived child sets — their children never
// appear in my scans — so the newest N of them keep a per-parent children scan.
const FOREIGN_SCAN_BUDGET = 40;

// The child whose liveness we can answer from the maps. Own children carry a
// heartbeat in lastHeartbeatMap (buildUserSessionMaps); a child the maps never
// saw falls back to the liveConvIds set computed at the epoch, which is what
// hand-built maps in tests supply.
function isLiveAt(maps: Pick<InboxSessionMaps, "liveConvIds"> & Partial<Pick<InboxSessionMaps, "lastHeartbeatMap">>, cid: string, now: number): boolean {
  if (maps.lastHeartbeatMap?.has(cid)) return heartbeatAliveAt(maps as Pick<InboxSessionMaps, "lastHeartbeatMap">, cid, now);
  return maps.liveConvIds.has(cid);
}

// Is this child still producing for its parent at instant `now`? Pure over the
// child doc and the maps; see subagentIsProducing for the two proofs.
function childIsProducing(
  c: any,
  maps: Pick<InboxSessionMaps, "liveConvIds" | "agentStatusMap"> & Partial<Pick<InboxSessionMaps, "lastHeartbeatMap">>,
  now: number,
): boolean {
  const cid = c._id.toString();
  const live = isLiveAt(maps, cid, now);
  return subagentIsProducing({
    isSubagent: !!c.is_subagent,
    convStatus: c.status,
    updatedAt: c.updated_at,
    toolCallOpenAt: openToolCallAt(c),
    isLive: live,
    reportedStatus: maps.agentStatusMap.get(cid),
    agentStatus: trustedAgentStatus(maps.agentStatusMap.get(cid), c.updated_at, now, live),
    now,
  });
}

// Children in the candidate pool, grouped by the parent their state rolls up
// to (the shared rollupParentIdOf rule — the replica's asking derivation
// groups by the same one): subagents and orphans, which are never members
// themselves, and agent-team teammates, whose asks surface on the lead. A plan
// handoff with its own inbox row is its own projection member and speaks for
// itself.
export function groupPoolChildren(pool: any[]): Map<string, any[]> {
  const byParent = new Map<string, any[]>();
  for (const c of pool) {
    const pid = rollupParentIdOf(c);
    if (!pid) continue;
    const list = byParent.get(pid);
    if (list) list.push(c);
    else byParent.set(pid, [c]);
  }
  return byParent;
}

// A parent's child_live fact: some nested child with content holds a trusted
// status that is still in play. A finished child (done, stopped, hibernated)
// no longer puts its parent in front of the person.
const SETTLED_CHILD_STATUSES: ReadonlySet<string> = new Set(["idle", "done", "stopped", "hibernated"]);
export function hasLiveNestedChild(children: any[], maps: InboxSessionMaps, now: number): boolean {
  return children.some((c) => {
    if ((c.message_count ?? 0) === 0) return false;
    const cid = c._id.toString();
    const status = trustedAgentStatus(maps.agentStatusMap.get(cid), c.updated_at, now, isLiveAt(maps, cid, now), verifiedWaitingFor(maps, cid, now));
    return status !== undefined && !SETTLED_CHILD_STATUSES.has(status);
  });
}

// The parents that a producing subagent child in `pool` keeps in "working", at
// instant `now`. It sees only the children the pool holds: the liveness overlay
// reads producingUntilOf over the scan, the live pool and the subagent window
// instead (computeSessionsLiveness), since a session-less Agent-tool child is in
// none but the last. Pure over its inputs so it's unit-testable.
export function deriveProducingParents(
  pool: any[],
  maps: Pick<InboxSessionMaps, "liveConvIds" | "agentStatusMap"> & Partial<Pick<InboxSessionMaps, "lastHeartbeatMap">>,
  now: number,
): Set<string> {
  const parents = new Set<string>();
  for (const c of pool) {
    if (!c.parent_conversation_id) continue;
    if (childIsProducing(c, maps, now)) parents.add(c.parent_conversation_id.toString());
  }
  return parents;
}

// The candidate pool the child rollups read: the scan's rows, the LIVE
// conversations the windows missed (a producing child keeps its settled parent
// working), and every row holding a pending `cast decide` (a spawned worker's
// decision lifts its parent whether or not it is live). Past
// LIVE_POOL_HYDRATE_BUDGET only the top-ranked ones join (lib/livePoolBudget.ts).
async function hydrateLivePool(ctx: any, conversations: any[], maps: InboxSessionMaps, extraIds: Iterable<string> = [], truncated?: Set<InboxTruncation>): Promise<any[]> {
  const seen = new Set<string>(conversations.map((c: any) => c._id.toString()));
  const pool = [...conversations];
  const extra = new Set(extraIds);
  const missingLiveIds = [...new Set([...maps.liveConvIds, ...extra])].filter((cid) => !seen.has(cid));
  if (missingLiveIds.length > LIVE_POOL_HYDRATE_BUDGET) truncated?.add("live_pool");
  const hydrateIds = missingLiveIds.length > LIVE_POOL_HYDRATE_BUDGET
    ? prioritizeLivePoolIds(missingLiveIds, maps, extra).slice(0, LIVE_POOL_HYDRATE_BUDGET)
    : missingLiveIds;
  const getDoc = inboxMemoGet(ctx); // a row the scan read and let go of is not read again
  const hydratedLive = await Promise.all(
    hydrateIds.map((cid) => getDoc(cid))
  );
  for (const c of hydratedLive) if (c) pool.push(c);
  return pool;
}

// Newest message of a conversation — the one authoritative read behind both the
// un-backfilled last-role fallback and the AskUserQuestion probe.
async function newestMessage(ctx: any, convId: Id<"conversations">): Promise<any | null> {
  return ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", convId))
    .order("desc")
    .first();
}

// An open AskUserQuestion poll: the chronologically latest message is the
// assistant's AskUserQuestion tool_use (an answer would be a later-timestamped
// tool_result, so if the poll is still last, it's unanswered).
function isOpenAskUserQuestion(msg: any): boolean {
  return !!msg && msg.role === "assistant" && !!msg.tool_calls?.some((tc: any) => tc.name === "AskUserQuestion");
}

// Pending `cast decide` questions for the user that lift a session into
// QUESTIONS (liftsAskingSession: blocking or stacked, never a priority card). Same people set as
// listForUserCore: decision_inbox (assignment), then the legacy owner index
// for rows minted before asked_user_ids existed. session_decisions.user_id
// is the RUNNER — using it here kept a hosted session's questions on the
// host's stack after the seat was assigned away.
export async function loadPendingDecisionConvIds(ctx: any, userId: Id<"users">): Promise<Set<string>> {
  const ids = new Set<string>();
  const uid = userId.toString();
  const now = Date.now();
  const [asked, legacy] = await Promise.all([
    // A decision the person snoozed lifts nothing until it wakes.
    ctx.db.query("decision_inbox")
      .withIndex("by_user_status", (q: any) => q.eq("user_id", userId).eq("status", "pending"))
      .collect().then((rows: any[]) => Promise.all(rows.filter((r) => !parkedNow(r, now)).map((r) => ctx.db.get(r.decision_id)))),
    ownPendingBeforeAsked(ctx, userId),
  ]);
  for (const d of asked) {
    if (!d || !liftsAskingSession(d)) continue;
    if (d.asked_user_ids !== undefined && !d.asked_user_ids.some((id: any) => String(id) === uid)) continue;
    ids.add(d.conversation_id.toString());
  }
  for (const r of legacy) {
    if (!liftsAskingSession(r)) continue;
    ids.add(r.conversation_id.toString());
  }
  return ids;
}

// The child AUQ probe answers, cached across executions by (child id,
// message_count): a heartbeat re-execution over an unchanged fleet pays zero
// newest-message reads for its children. Sound because message_count moves on
// every message insert (an AUQ answer is a new tool_result message), and the
// child's conversation doc is in the subscription's read set through the pool
// scan — so a change re-executes with a fresh key. Bounded; cleared wholesale
// at the cap rather than tracking recency.
const CHILD_AUQ_PROBE_CACHE_MAX = 4096;
const childAuqProbeCache = new Map<string, boolean>();
export function _resetChildAuqProbeCacheForTests(): void {
  childAuqProbeCache.clear();
  newestMessageCache.clear();
}

// Parents with a child that is asking: a child whose trusted status is
// permission_blocked (from the maps), or a child with an open AskUserQuestion —
// the same probe as the parent's own, run only for children with a non-idle
// trusted status and content, so it is bounded by live children.
//
// Read discipline (pinned by the overlay read-budget test): set membership is
// checked BEFORE a probe is enqueued — a parent already asking through a
// pending `cast decide` (alreadyAsking) or a sibling's permission block never
// spends a message read — and cache hits answer without one.
//
// A child's ask rests on its trusted status, which decays with time alone (a
// heartbeat ages out, a status outlives its trust), so the lift does too.
// `liftUntil` is the instant a lifted parent's last asking child stops
// asking, over what this execution read (null: no time bound). The overlay
// ships it as child_asking_until, so the replica, which never holds the
// child, drops the lift at the instant the server would (childAskingAt).
export async function buildAskingParents(
  ctx: any,
  childrenByParent: Map<string, any[]>,
  maps: InboxSessionMaps,
  now: number,
  alreadyAsking?: Pick<ReadonlySet<string>, "has">,
  // Whether a child is still in the pool at instant t (default: always). A
  // child the scan did not return joins the pool only while it is live
  // (hydrateLivePool), so its ask leaves with its heartbeat.
  pooledAt: (cid: string, t: number) => boolean = () => true,
  truncated?: Set<InboxTruncation>,
): Promise<{
  asking: Set<string>;
  probedAuqOpen: Map<string, boolean>;
  liftUntil: (pid: string) => number | null;
}> {
  const asking = new Set<string>();
  const probedAuqOpen = new Map<string, boolean>();
  const probes: Array<{ pid: string; cid: string; convId: Id<"conversations">; key: string; at: number }> = [];
  const probeKey = (c: any) => `${c._id.toString()}:${c.message_count ?? 0}`;
  // A child's own row facts at t, read as if its newest message were an open poll (the probe gate, liftUntil's deadlines).
  const pollFactsAt = (c: any, t: number) => deriveLivenessAt(c, maps, { lastMsgRole: c.last_message_role, lastUserMessage: c.last_message_preview || null, auqOpen: true }, null, t);
  // What a child's status says about its ask at instant t: a permission
  // prompt, a status under which an AskUserQuestion poll may be open, or none.
  const childAskAt = (c: any, t: number): "permission" | "poll" | null => {
    const cid = c._id.toString();
    const status = trustedAgentStatus(
      maps.agentStatusMap.get(cid), c.updated_at, t, isLiveAt(maps, cid, t), verifiedWaitingFor(maps, cid, t),
    );
    // A permission prompt is the child's own ask (ownAsk) whatever its
    // message count, so it lifts the parent the same way on every side.
    if (status === "permission_blocked") return "permission";
    // A poll asks only on a child with content whose own row reads it as awaiting input (deriveLiveAt: not idle, or
    // hibernated). Idle is monotone in time, so a settled child (done, dormant, stopped past its grace) never spends a probe.
    if ((c.message_count ?? 0) === 0 || status === undefined || status === "idle") return null;
    return pollFactsAt(c, t).awaiting_input ? "poll" : null;
  };
  for (const [pid, children] of childrenByParent) {
    if (alreadyAsking?.has(pid)) { asking.add(pid); continue; }
    for (const c of children) {
      const cid = c._id.toString();
      if (c.inbox_killed_at || isClosedSession(c)) continue;
      // A child's own pending `cast decide` (a spawned subagent worker posts
      // on ITS session) lifts the parent exactly as its open prompt does.
      if (alreadyAsking?.has(cid)) { asking.add(pid); break; }
      const ask = childAskAt(c, now);
      if (ask === "permission") { asking.add(pid); break; }
      if (ask === "poll") {
        const key = probeKey(c);
        const hit = childAuqProbeCache.get(key);
        if (hit !== undefined) {
          probedAuqOpen.set(cid, hit);
          if (hit) { asking.add(pid); break; }
        } else {
          probes.push({ pid, cid, convId: c._id, key, at: c.updated_at ?? 0 });
        }
      }
    }
  }
  // Probes of parents not yet asking compete for the budget, most recently
  // updated child first. `undefined` marks a probe skipped because its parent
  // resolved first or the budget ran out: it is never cached (never read).
  const unanswered = probes.map((_, i) => i).filter((i) => !asking.has(probes[i].pid));
  if (unanswered.length > CHILD_AUQ_PROBE_BUDGET) truncated?.add("child_probe");
  const probed = new Set(unanswered.sort((a, b) => probes[b].at - probes[a].at).slice(0, CHILD_AUQ_PROBE_BUDGET));
  const results = await Promise.all(probes.map((p, i) => probed.has(i) ? newestMessage(ctx, p.convId) : undefined));
  probes.forEach((p, i) => {
    const msg = results[i];
    if (msg === undefined) return;
    const open = isOpenAskUserQuestion(msg);
    if (childAuqProbeCache.size >= CHILD_AUQ_PROBE_CACHE_MAX) childAuqProbeCache.clear();
    childAuqProbeCache.set(p.key, open);
    probedAuqOpen.set(p.cid, open);
    if (open) asking.add(p.pid);
  });
  const askingAt = (pid: string, t: number): boolean => {
    if (alreadyAsking?.has(pid)) return true;
    return (childrenByParent.get(pid) ?? []).some((c) => {
      if (c.inbox_killed_at || isClosedSession(c) || !pooledAt(c._id.toString(), t)) return false;
      if (alreadyAsking?.has(c._id.toString())) return true;
      const ask = childAskAt(c, t);
      // A poll this execution never read (its parent resolved first) is not
      // known closed, so it keeps the lift.
      return ask === "permission" || (ask === "poll" && (probedAuqOpen.get(c._id.toString()) ?? childAuqProbeCache.get(probeKey(c))) !== false);
    });
  };
  // A lift only decays (a trusted status never turns into an ask with time), so it ends at the
  // first deadline of its children's own facts (status grace, daemon, heartbeat) past which no child asks.
  const liftUntil = (pid: string): number | null => {
    if (!asking.has(pid)) return null;
    const deadlines = (childrenByParent.get(pid) ?? []).flatMap((c) => rowLiveDeadlines(pollFactsAt(c, now)));
    const ahead = [...new Set(deadlines.filter((d): d is number => d != null && d > now))].sort((a, b) => a - b);
    return ahead.find((d) => !askingAt(pid, d)) ?? null;
  };
  return { asking, probedAuqOpen, liftUntil };
}

// A row's own ask: an open AskUserQuestion poll or a permission prompt. An
// infrastructure park is not a decision: a row whose newest turn is an
// unresolved login / limit / dropped-connection banner (BLOCKED_BANNER_KINDS)
// is blocked on plumbing, and files needs_input through the pendingApiError
// arm — the same exception the web decision queue applies
// (lib/decisionQueue sessionHasOpenQuestion), so both sides share one rule.
export function ownAsk(
  lv: { awaiting_input?: boolean | null; agent_status?: string | null },
  conv?: { pending_api_error_kind?: string | null; agent_type?: string | null } & OwnersModelRow,
): boolean {
  if (conv?.pending_api_error_kind && BLOCKED_BANNER_KINDS.has(conv.pending_api_error_kind)) return false;
  // A hosted conversation asks only through its decision row (the pending
  // decision ids every caller ORs in); its permission_blocked status lags an
  // answer. The web queue applies the same rule.
  if (isHostedAgentType(conv?.agent_type)) return false;
  // A current escalation of a prompt or a question, whose liveness the scan
  // does not read (escalatedOnlyIds).
  return !!lv.awaiting_input || lv.agent_status === "permission_blocked" || (!!conv && escalatedAsks(conv));
}

// The one placement call for a conversation, from the doc plus its
// liveness-shaped fields (the overlay's derived values or the enriched row's —
// same names, same meaning). Both the overlay and inboxForCLI go through here.
// The liveness facts placeConversationRow reads off a row. Every row projection
// it places carries each of them (conversationFields.guard.test.ts): a fact a
// projection omits reads as absent, and an absent heartbeat reads as a dead one.
export const PLACEMENT_LIVENESS_FIELDS = [
  "agent_status", "updated_at", "is_idle", "awaiting_input", "is_unresponsive", "agent_status_boundary",
  "open_tasks", "open_tasks_at", "producing_until", "last_heartbeat", "turn_completed_at",
] as const satisfies ReadonlyArray<keyof LivenessFields>;

// The conversation fields placement reads off a row (placeProjectableRow: the
// pin and wake rules, the rest verdicts, the triage stamps). Every row
// projection carries each one (conversationFields.guard.test.ts): the server
// places from the doc and the web from the row, so a field one projection
// leaves out files the same session two ways.
export const PLACEMENT_ROW_FIELDS = [
  "thread_state_status", "thread_state_at", "last_turn_at", "pin_predates_user_message", "parked_wake_kind", "armed_trigger_kind", "pending_since", "person_waiting_since", "send_held", "pending_hold_reason",
  "loop_state", "settle_verdict", "owner_told", "last_turn_origin", "pending_api_error", "recovery_until", "session_error", "agent_type",
  "inbox_killed_at", "inbox_snoozed_until", "inbox_dismissed_at", "inbox_stashed_at", "inbox_pinned_at", "inbox_rest", "inbox_rest_at", "inbox_closed_at", "inbox_stash_hidden",
] as const;

// The daemon's status as placement trusts it at `now` (trustedStatusAt over
// the row's liveness facts): the one status the verdict reads.
function placementStatusOf(conv: any, lv: Partial<Pick<LivenessFields, (typeof PLACEMENT_LIVENESS_FIELDS)[number]>>, now: number): string | null {
  return trustedStatusAt({
    agent_status: lv.agent_status ?? null,
    updated_at: lv.updated_at ?? conv.updated_at,
    last_heartbeat: lv.last_heartbeat ?? null,
    open_tasks: lv.open_tasks ?? null,
    open_tasks_at: lv.open_tasks_at ?? null,
  }, now) ?? null;
}

export function placeConversationRow(
  conv: any,
  lv: Partial<Pick<LivenessFields, (typeof PLACEMENT_LIVENESS_FIELDS)[number]>>,
  asking: boolean,
  lastUserMessage: string | null | undefined,
  now: number,
): InboxPlacement {
  // Delegates to the SHARED row adapter (placeProjectableRow) so the server and
  // every replica build the identical InboxPlacementInput from the identical
  // fields — a placement rule cannot exist on one side only (C3). The probed
  // lastUserMessage overrides the row's own preview (it covers the
  // un-backfilled fallback), and the loop park is time-dependent, so the
  // caller's clock rides through: the time-flip machinery re-runs this at
  // future instants and rowTimeDeadlines carries the loop's expiry boundary.
  return placeProjectableRow(
    {
      ...conv,
      // The row ships the daemon's raw status; placement reads the verdict.
      agent_status: placementStatusOf(conv, lv, now),
      // The raw status beside it, for the pin backstop (pinSpeaks).
      raw_agent_status: lv.agent_status ?? null,
      agent_status_boundary: lv.agent_status_boundary ?? null,
      is_idle: lv.is_idle ?? null,
      awaiting_input: lv.awaiting_input ?? null,
      is_unresponsive: lv.is_unresponsive ?? null,
      open_tasks: lv.open_tasks ?? null,
      open_tasks_at: lv.open_tasks_at ?? null,
      // The open-task vouch holds only while the row's own heartbeat lives.
      last_heartbeat: lv.last_heartbeat ?? null,
      turn_completed_at: lv.turn_completed_at ?? null,
      producing_until: lv.producing_until ?? null,
      last_message_preview: lastUserMessage ?? null,
      last_user_message: null,
      last_turn_allows_park: undefined,
      owner_told: ownerToldThisEpisode(conv),
    },
    asking,
    now,
  );
}

// Everything one liveness row needs that costs a read, gathered once per row at
// the epoch. The derivation over it (deriveLivenessAt) is pure in `now`, which
// is what lets the time flip re-run it at a later instant with zero reads.
type LivenessRowReads = {
  lastMsgRole: string | undefined;
  lastUserMessage: string | null;
  // The AskUserQuestion probe's answer. Gated on the working bucket (!isIdle at
  // the epoch) exactly as enrichInboxSessionRow gates it; a row idle at the
  // epoch is idle at every later instant (isIdle is monotone in time), so the
  // gate never re-opens and the answer stays valid for the flip.
  auqOpen: boolean;
};

// The instant after which the daemon behind this row no longer counts as
// alive, before the stopped override (deriveLiveAt applies that from the
// status): the row's own heartbeat window, or the user's most recent daemon
// vouching for a recently active conversation. Pure in the maps, so the same
// value ships at every execution over the same data.
function daemonAliveUntil(maps: Pick<InboxSessionMaps, "lastHeartbeatMap" | "latestHeartbeat">, cid: string, updatedAt: number): number | null {
  const hb = maps.lastHeartbeatMap.get(cid);
  const own = hb !== undefined ? hb + HEARTBEAT_ALIVE_MS : null;
  const user = maps.latestHeartbeat !== undefined
    ? Math.min(maps.latestHeartbeat + USER_DAEMON_ALIVE_MS, updatedAt + CONV_DAEMON_ALIVE_MS)
    : null;
  if (own == null) return user;
  if (user == null) return own;
  return Math.max(own, user);
}

// The instant after which no child keeps this parent producing. "A child is
// producing" (childIsProducing) only ever turns false as time passes
// (a grace lapses, a heartbeat dies, a status decays), so its flip is the
// largest child deadline at which the predicate still held one instant
// before. Evaluated through the predicate itself — never a re-derived
// formula — so the fact cannot disagree with the rule.
function producingUntilOf(children: any[], maps: InboxSessionMaps): number | null {
  if (children.length === 0) return null;
  const producing = (t: number) => children.some((c: any) => childIsProducing(c, maps, t));
  let until: number | null = null;
  for (const c of children) {
    const chb = maps.lastHeartbeatMap.get(c._id.toString());
    const toolAt = openToolCallAt(c);
    const candidates = [
      c.updated_at + SUBAGENT_PRODUCING_GRACE_MS,
      toolAt != null ? toolAt + SUBAGENT_TOOL_CALL_CAP_MS : null,
      c.updated_at + STATUS_TRUST_TTL_MS,
      c.updated_at + HEARTBEAT_ALIVE_MS,
      chb !== undefined ? chb + HEARTBEAT_ALIVE_MS : null,
    ];
    for (const d of candidates) {
      if (d == null || (until != null && d <= until)) continue;
      if (producing(d - 1)) until = d;
    }
  }
  return until;
}

// The overlay row's live fields at instant `now`: the row's FACTS (pure in the
// doc, the maps and the probe reads — no clock) fed through the SHARED
// deriveLiveAt. The same call a replica makes over the shipped facts, so the
// stamp, the time flip (placeAt at each deadline) and the replica's render
// are one function of (facts, t) — sync-convergence C1/C2, ct-47609.
export function deriveLivenessAt(
  conv: any,
  maps: InboxSessionMaps,
  reads: LivenessRowReads,
  producingUntil: number | null,
  now: number,
): LivenessFields {
  const cid = conv._id.toString();
  const openTasks = maps.openTasksMap.get(cid);
  const settle = maps.settleFactsMap.get(cid);
  const facts = {
    status: conv.status,
    agent_type: conv.agent_type,
    runs_in_parent: runsInParentProcess(conv),
    updated_at: conv.updated_at,
    message_count: conv.message_count ?? 0,
    has_pending_messages: !!conv.has_pending_messages,
    inbox_dismissed_at: conv.inbox_dismissed_at ?? null,
    inbox_stashed_at: conv.inbox_stashed_at ?? null,
    inbox_snoozed_until: conv.inbox_snoozed_until ?? null,
    agent_status: maps.agentStatusMap.get(cid) ?? null,
    agent_status_updated_at: maps.agentStatusUpdatedAtMap.get(cid) ?? null,
    last_heartbeat: maps.lastHeartbeatMap.get(cid) ?? null,
    daemon_alive_until: daemonAliveUntil(maps, cid, conv.updated_at),
    producing_until: producingUntil,
    last_role_is_user: lastRoleIsUserOf(reads.lastMsgRole, reads.lastUserMessage),
    auq_open: reads.auqOpen,
    ...dialogRowFields(conv),
    open_tasks: openTasks?.tasks ?? null,
    open_tasks_at: openTasks?.at ?? null,
    activity: conv.activity ?? null,
  };
  const live = deriveLiveAt(facts, now);
  return {
    // Every fact is EXPLICIT, null when there is none (C1: facts have one
    // writer). Convex drops an undefined key from the payload, and a replica
    // that merges only the keys it receives then keeps the previous
    // execution's value forever — a "stopped" from the day the daemon died
    // outlived the managed row and filed a declared-done session under Needs
    // Input on every replica while this stamp said done (prod, 2026-09-01).
    agent_status: facts.agent_status,
    is_idle: live.is_idle,
    is_unresponsive: live.is_unresponsive,
    awaiting_input: live.awaiting_input,
    is_connected: live.daemon_alive,
    tmux_session: maps.tmuxSessionMap.get(cid) ?? null,
    claude_backend: maps.sdkBackendConvIds.has(cid) ? "sdk" as const : null,
    permission_mode: maps.permissionModeMap.get(cid) ?? null,
    agent_started_at: maps.agentStartedAtMap.get(cid) ?? null,
    open_tasks: facts.open_tasks,
    open_tasks_at: facts.open_tasks_at,
    message_count: facts.message_count,
    updated_at: conv.updated_at,
    // reads.lastUserMessage is the row's preview with the probed fallback for
    // un-backfilled rows — exactly the input the park rule needs (C1).
    last_turn_allows_park: rowLastTurnAllowsPark({ last_message_preview: reads.lastUserMessage }),
    agent_status_updated_at: facts.agent_status_updated_at,
    agent_status_boundary: settle?.boundary === true,
    turn_completed_at: settle?.turnCompletedAt ?? null,
    hibernated_at: maps.hibernatedAtMap.get(cid) ?? null,
    last_heartbeat: facts.last_heartbeat,
    last_role_is_user: facts.last_role_is_user,
    auq_open: facts.auq_open,
    daemon_alive_until: facts.daemon_alive_until,
    producing_until: facts.producing_until,
    activity: conv.activity ?? null,
    ...wakeFieldsOf(conv),
  };
}

// One row's liveness facts and placement at instant `t`: the per-row input
// builder every classifier consumer goes through — the overlay's stamp and
// its time flip (computeSessionsLiveness) and the org tree (classifyWorkStates)
// — so a placement can never be derived from a different set of inputs on
// one path only.
function placeLivenessRowAt(
  conv: any,
  maps: InboxSessionMaps,
  reads: LivenessRowReads,
  producingUntil: number | null,
  askingFor: (lv: LivenessFields, t: number) => boolean,
  t: number,
): { lv: LivenessFields; asking: boolean; placement: InboxPlacement } {
  const lv = deriveLivenessAt(conv, maps, reads, producingUntil, t);
  const asking = askingFor(lv, t);
  return { lv, asking, placement: placeConversationRow(conv, lv, asking, reads.lastUserMessage, t) };
}

// The classifier verdict for rows OUTSIDE the inbox scan (the org tree,
// org.ts): the caller's managed-session maps with the foreign rows' liveness
// merged, the same per-row reads, and placeLivenessRowAt — one classifier,
// one alphabet. `childrenByParent` (keyed by nestParentIdOf) supplies the
// producing rollup that keeps a settled parent working while a child streams. The
// asking input only moves the bucket, never work_state, so the row's own ask
// is all it needs.
export async function classifyWorkStates(
  ctx: any,
  userId: Id<"users">,
  conversations: any[],
  childrenByParent: Map<string, any[]>,
  now: number,
): Promise<Map<string, WorkState>> {
  const maps = await buildUserSessionMaps(ctx, userId, now);
  const uid = userId.toString();
  const foreign = conversations.filter((c) => c.user_id.toString() !== uid);
  if (foreign.length > 0) await mergeForeignConversationLiveness(ctx, maps, foreign, now);
  const reads = await Promise.all(conversations.map((conv) => readLivenessRowInputs(ctx, conv, maps, now)));
  const out = new Map<string, WorkState>();
  conversations.forEach((conv, i) => {
    const cid = conv._id.toString();
    const producingUntil = producingUntilOf(childrenByParent.get(cid) ?? [], maps);
    const { placement } = placeLivenessRowAt(conv, maps, reads[i], producingUntil, (lv) => ownAsk(lv, conv), now);
    out.set(cid, placement.work_state);
  });
  return out;
}

/** The work states a priority session may not stash or kill a session in: working, parked on a wake, or waiting on the person. */
const PRIORITY_SESSION_KEEPS: ReadonlySet<string> = new Set(["working", "dormant", "needs_input"]);

/**
 * Why the caller, when it is a priority's own session or a worker nested
 * under one, may not stash or kill `target`; null when it may. Prompt wording
 * did not hold (the migration tried it in 2 of 4 runs), so the server refuses
 * a session that is working, dormant or waiting on the person. Its own
 * subagent workers, and a session that is done or idle, it may. The person's
 * own ask lifts it: cliSetSessionVisibility skips this on `asked`.
 */
export async function prioritySessionHideRefusal(ctx: any, userId: Id<"users">, fromRef: string, target: Doc<"conversations"> | null, action: "dismiss" | "kill"): Promise<string | null> {
  if (!target) return null;
  const caller = await findConversationByAnyRefWhere(ctx, fromRef, (c) => String(c.user_id) === String(userId));
  const p = await priorityOfNest(ctx, caller);
  if (!caller || !p || String(target._id) === String(caller._id) || nestParentIdOf(target) === String(caller._id)) return null;
  const { state } = await classifyNamedWorkState(ctx, target, Date.now());
  if (!PRIORITY_SESSION_KEEPS.has(state)) return null;
  const name = target.short_id ?? String(target._id).slice(0, 7);
  const why = state === "working" ? "working" : state === "dormant" ? "dormant, waiting on a wake" : "waiting on its person";
  return `${p.short_id}'s session${String(p.session_id) === String(caller._id) ? "" : "'s worker"} cannot ${action === "kill" ? "kill" : "stash"} ${name}: it is ${why}. If your person asked for this session to be closed or hidden, run it again with --asked. Otherwise leave it, and send it what it needs (cast send).`;
}


// One session's work state and when its status last moved, for a surface
// that names it (a published page's agent chip, close advice). Reads the
// named liveness (buildNamedSessionMaps), not the runner's whole
// managed_sessions set, so a page polled by many viewers costs a handful of
// documents a poll. `agentStatus`: the trusted status the verdict read.
export async function classifyNamedWorkState(
  ctx: any,
  conv: any,
  now: number,
  decisionIds?: ReadonlyArray<Pick<ReadonlySet<string>, "has">>, // one set of pending decisions per person whose queue counts: `asks` answers per person
): Promise<{ state: WorkState; since: number; agentStatus: string | null; asks: boolean[] }> {
  const { maps, children } = await buildNamedSessionMaps(ctx, conv.user_id, [conv], now);
  const reads = await readLivenessRowInputs(ctx, conv, maps, now);
  const cid = conv._id.toString();
  const kids = groupPoolChildren(children), producingUntil = producingUntilOf(kids.get(cid) ?? [], maps);
  const { lv, asking, placement } = placeLivenessRowAt(conv, maps, reads, producingUntil, (lv) => ownAsk(lv, conv), now);
  return { state: placement.work_state, since: maps.agentStatusUpdatedAtMap.get(cid) ?? conv.updated_at, agentStatus: placementStatusOf(conv, lv, now), asks: await Promise.all((decisionIds ?? []).map(async (ids) => rowAsks(conv, asking, ids.has(cid), (await buildAskingParents(ctx, kids, maps, now, ids)).asking.has(cid)))) };
}

// The reads for one row: the un-backfilled last-role fallback and the AUQ
// probe are the same newest-message read, so a row pays it at most once.
export async function readLivenessRowInputs(ctx: any, conv: any, maps: InboxSessionMaps, now: number): Promise<LivenessRowReads> {
  let lastMsgRole: string | undefined = conv.last_message_role;
  let lastUserMessage: string | null = conv.last_message_preview || null;
  let facts: NewestMessageFacts | null | undefined = undefined; // undefined = not read yet
  if (!lastMsgRole && conv.message_count > 0) {
    facts = await newestMessageFacts(ctx, conv);
    if (facts) {
      lastMsgRole = facts.role;
      if (facts.userText !== null) lastUserMessage = facts.userText;
    }
  }
  const reads: LivenessRowReads = { lastMsgRole, lastUserMessage, auqOpen: false };
  const base = deriveLivenessAt(conv, maps, reads, null, now);
  if ((!base.is_idle || base.agent_status === "hibernated") && conv.message_count > 0) {
    if (facts === undefined) facts = await newestMessageFacts(ctx, conv);
    reads.auqOpen = !!facts?.auqOpen;
  }
  return reads;
}

// The newest message as the liveness readers use it, cached across executions
// by (conversation id, message_count) like the child probe cache above. The
// probe reads a whole message document (tool results, inline images, the
// embedding), tens of KB for a working session, and the overlay and the org
// tree re-ran it for every non-idle row on every heartbeat: about 2 MB a
// sessionsLiveness run on 2026-11-12 (ct-92571). A message is cached only when
// no in-place edit can turn it into an open AskUserQuestion: a streamed row
// is patched without touching the conversation (so message_count holds), and
// only an assistant row without its final usage is still streaming. Anything
// else that moves the answer is a new message, which moves message_count.
type NewestMessageFacts = { role: string; userText: string | null; auqOpen: boolean };
const NEWEST_MESSAGE_CACHE_MAX = 4096;
const newestMessageCache = new Map<string, NewestMessageFacts>();

async function newestMessageFacts(ctx: any, conv: any): Promise<NewestMessageFacts | null> {
  const key = `${conv._id.toString()}:${conv.message_count ?? 0}`;
  const hit = newestMessageCache.get(key);
  if (hit) return hit;
  const msg = await newestMessage(ctx, conv._id);
  if (!msg) return null;
  const facts: NewestMessageFacts = {
    role: msg.role,
    userText: msg.role === "user" && msg.content?.trim()
      ? msg.content
        .replace(/\[Image[:\s][^\]]*\]/gi, "")
        .replace(/<image\b[^>]*\/?>\s*(?:<\/image>)?/gi, "")
        .trim()
        .slice(0, 200)
      : null,
    auqOpen: isOpenAskUserQuestion(msg),
  };
  if (msg.role !== "assistant" || msg.usage || facts.auqOpen) {
    if (newestMessageCache.size >= NEWEST_MESSAGE_CACHE_MAX) newestMessageCache.clear();
    newestMessageCache.set(key, facts);
  }
  return facts;
}


// Build the {convId: liveness + projection stamps} overlay for the user's inbox
// window, plus the projection envelope (sync-convergence C1). Reuses the shared
// scan (so the candidate set matches computeInboxSessions exactly) but enriches
// each row through the lightweight deriveLivenessAt — NOT the full
// enrichInboxSessionRow — so a heartbeat recompute never runs the
// plan/task/workflow gets, the acting-author resolution, or a children scan for
// every row. Covers dismissed/stashed rows, but NOT every row a client might
// hold: shouldShowInInbox drops killed rows and subagent rows, and the scan
// window drops rows older than the recency cap — a client-held copy of any of
// those keeps its last-synced liveness forever (the client store never prunes
// and persists to IndexedDB). The client compensates with isLivenessStale
// (@codecast/shared/contracts). syncOverlay ignores ids it doesn't have.
//
// Reads per execution: the scan, the live-pool hydration, the viewer's
// pending-decide set (decision_inbox + the legacy owner index), at most one newest-message read per row (fallback + AUQ probe share
// it), the child AUQ probes (bounded by live children), and the priority-ordered
// foreign children scans (bounded by FOREIGN_SCAN_BUDGET). Stamping the
// projection adds none.
export async function computeSessionsLiveness(
  ctx: any,
  userId: Id<"users">,
  teamScope?: Id<"teams">,
): Promise<{ liveness: Record<string, InboxOverlayRow>; projection: InboxProjection }> {
  // The epoch is the payload's ONLY clock: no raw Date.now() may reach the
  // result, so two executions inside one minute are byte identical (C2).
  const now = inboxEpoch(Date.now());
  // Decisions before the pool: a parent already asking through a pending `cast decide`
  // never spends child message probes (see buildAskingParents), and a child
  // holding one joins the pool so its parent is lifted.
  const [scan, pendingDecisionIds] = await Promise.all([
    scanInboxConversations(ctx, userId, now, { includeLiveness: true, teamScope, subagentWindow: true }),
    loadPendingDecisionConvIds(ctx, userId),
  ]);
  const { conversations, maps, truncated } = scan;
  const pool = await hydrateLivePool(ctx, conversations, maps, pendingDecisionIds, truncated);
  const childrenByParent = groupPoolChildren(pool);
  const scannedIds = new Set(conversations.map((c: any) => c._id.toString()));
  const pooledAt = (cid: string, t: number) => scannedIds.has(cid) || pendingDecisionIds.has(cid) || isLiveAt(maps, cid, t);
  const { asking: askingParents, probedAuqOpen, liftUntil } = await buildAskingParents(ctx, childrenByParent, maps, now, pendingDecisionIds, pooledAt, truncated);
  const uid = userId.toString();
  const shownConvs = conversations.filter((conv) => shouldShowInInbox(conv));

  // Phase 1 — the per-row reads, concurrently (one await depth, not one per row).
  const reads = await Promise.all(shownConvs.map((conv) => readLivenessRowInputs(ctx, conv, maps, now)));

  // An Agent-tool subagent has no managed session, so the live pool never
  // holds it: the subagent window does. Its producing term needs no session
  // (recent output, an open tool call), so it counts for its parent from
  // there, the way the list's children scan and `cast sessions` count it.
  const poolIds = new Set(pool.map((c: any) => c._id.toString()));
  const windowChildrenByParent = groupPoolChildren(scan.recentSubagents.filter((c: any) => !poolIds.has(c._id.toString())));
  const producingUntilFor = (cid: string): number | null =>
    producingUntilOf([...(childrenByParent.get(cid) ?? []), ...(windowChildrenByParent.get(cid) ?? [])], maps);

  // Phase 2 — foreign-run parents whose children are invisible to the pool:
  // the budget goes to the most recently updated idle ones, and overflow is
  // flagged rather than dropped by iteration order.
  const foreignCandidates: Array<{ conv: any; i: number }> = [];
  shownConvs.forEach((conv, i) => {
    if (conv.user_id.toString() === uid) return;
    if (conv.inbox_dismissed_at || conv.inbox_stashed_at || !(conv.message_count > 0)) return;
    const cid = conv._id.toString();
    const base = deriveLivenessAt(conv, maps, reads[i], null, now);
    const pu = producingUntilFor(cid);
    if (base.is_idle && !(pu != null && now < pu)) foreignCandidates.push({ conv, i });
  });
  foreignCandidates.sort((a, b) => b.conv.updated_at - a.conv.updated_at);
  if (foreignCandidates.length > FOREIGN_SCAN_BUDGET) truncated.add("foreign_scan");
  const scanTargets = foreignCandidates.slice(0, FOREIGN_SCAN_BUDGET);
  const scannedChildren = await Promise.all(scanTargets.map(({ conv }) => ctx.db
    .query("conversations")
    .withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", conv._id))
    .order("desc")
    .take(20)));
  scanTargets.forEach(({ conv }, k) => {
    const cid = conv._id.toString();
    const known = new Set((childrenByParent.get(cid) ?? []).map((c: any) => c._id.toString()));
    const merged = [...(childrenByParent.get(cid) ?? [])];
    for (const c of scannedChildren[k]) if (!known.has(c._id.toString())) merged.push(c);
    childrenByParent.set(cid, merged);
  });

  // Phase 3 — derive, place, stamp. Pure from here on.
  const liveness: Record<string, InboxOverlayRow> = {};
  const tally = { shown: emptyInboxTally(), folded: emptyInboxTally() };
  const entries: Array<[string, InboxBucket, boolean]> = [];
  shownConvs.forEach((conv, i) => {
    const cid = conv._id.toString();
    const producingUntil = producingUntilFor(cid);
    // The child half of the asking rollup, as a fact (the producing_until
    // precedent): the asking child may be a live pool row the replica never
    // holds, and its fact-only overlay row cannot create one. A parent with
    // its own pending decide is lifted by that, and its children are not
    // probed in this execution (buildAskingParents), so it reads false.
    // Under the owners model a child is its owner's to answer: nothing of a
    // child's lifts or surfaces its parent (rowAsks).
    const model = underOwnersModel(conv);
    const childAsking = !model && askingParents.has(cid) && !pendingDecisionIds.has(cid);
    const childFacts = {
      child_asking: childAsking,
      child_asking_until: childAsking ? liftUntil(cid) : null,
      child_live: !model && hasLiveNestedChild(childrenByParent.get(cid) ?? [], maps, now),
    };
    const askingFor = (lv: LivenessFields, t: number) => rowAsks(conv, ownAsk(lv, conv), pendingDecisionIds.has(cid), childAskingAt(childFacts, t));
    const placeAt = (t: number): InboxPlacement => placeLivenessRowAt(conv, maps, reads[i], producingUntil, askingFor, t).placement;
    const { lv, asking, placement } = placeLivenessRowAt(conv, maps, reads[i], producingUntil, askingFor, now);
    const stale = computeBucketStale(
      // The shared deadline list over the SHIPPED facts: the replica's
      // recompute scheduler reads the same list, so no time term exists on
      // one side only (C2).
      { deadlines: rowLiveDeadlines({ ...conv, ...lv, ...childFacts }), placeAt, current: placement.bucket },
      now,
    );
    liveness[cid] = {
      ...lv,
      ...childFacts,
      bucket: placement.bucket,
      work_state: placement.work_state,
      asking,
      below_fold: belowFoldFor(scan, conv),
      bucket_stale_at: stale.bucket_stale_at,
      stale_bucket: stale.stale_bucket,
    };
  });
  // Every shown row stamped on its own facts; then a teammate rides its
  // lead's bucket and time flip (the shared rideLeadPlacements — the fold rode
  // inside computeFold). The tally and the digest read the FINAL stamps.
  const convById = new Map(shownConvs.map((conv) => [conv._id.toString(), conv]));
  const stamped = new Map(shownConvs.map((conv) => [conv._id.toString(), liveness[conv._id.toString()] as InboxOverlayRow & { bucket: InboxBucket; below_fold: boolean }]));
  const rideRowOf = (id: string) => (liveness[id]?.child_live ? { ...convById.get(id), child_live: true } : convById.get(id));
  rideLeadPlacements(stamped, rideRowOf, (rider, lead) => {
    rider.bucket_stale_at = lead.bucket_stale_at;
    rider.stale_bucket = lead.stale_bucket;
  });
  for (const [cid, row] of stamped) {
    if (row.bucket !== "hidden") (row.below_fold ? tally.folded : tally.shown)[row.bucket]++;
    entries.push([cid, row.bucket, row.below_fold]);
  }

  // FACT-ONLY child rows (no bucket key): the live children the pool probes —
  // a non-idle trusted status with content — of shown parents, so a replica
  // can compute parent rollups (producing grace, asking) from replicated child
  // facts instead of message bodies (C1). Never members: no stamps, no tally,
  // no digest entry. The AUQ answer comes from this execution's probes or the
  // (child id, message_count) cache, so a warm and a cold execution over the
  // same data emit the same row.
  const shownIds = new Set(shownConvs.map((c) => c._id.toString()));
  for (const [pid, children] of childrenByParent) {
    if (!shownIds.has(pid)) continue;
    for (const c of children) {
      const cid = c._id.toString();
      if (liveness[cid] || (c.message_count ?? 0) === 0) continue;
      const status = trustedAgentStatus(
        maps.agentStatusMap.get(cid), c.updated_at, now, isLiveAt(maps, cid, now), verifiedWaitingFor(maps, cid, now),
      );
      if (status === undefined || status === "idle") continue;
      const auqOpen = probedAuqOpen.get(cid)
        ?? childAuqProbeCache.get(`${cid}:${c.message_count ?? 0}`)
        ?? false;
      const childReads: LivenessRowReads = {
        lastMsgRole: c.last_message_role,
        lastUserMessage: c.last_message_preview || null,
        auqOpen,
      };
      liveness[cid] = deriveLivenessAt(c, maps, childReads, null, now);
    }
  }
  // The subagent window's children of shown parents, idle ones included: the
  // list strips message_count/updated_at from exactly these rows (they change
  // on every streamed message of an Agent-tool subagent, which has no managed
  // session and so never enters the live pool), so this overlay is their only
  // writer. Grouped by parent_conversation_id, the same link the list's
  // children scan reads, so the two sets agree child for child. No probe: an
  // AUQ answer comes from this execution's pool probes or the cache, as for
  // the pool children above.
  for (const c of scan.recentSubagents) {
    const cid = c._id.toString();
    if (liveness[cid] || (c.message_count ?? 0) === 0) continue;
    const pid = c.parent_conversation_id?.toString();
    if (!pid || !shownIds.has(pid)) continue;
    const childReads: LivenessRowReads = {
      lastMsgRole: c.last_message_role,
      lastUserMessage: c.last_message_preview || null,
      auqOpen: probedAuqOpen.get(cid) ?? childAuqProbeCache.get(`${cid}:${c.message_count ?? 0}`) ?? false,
    };
    liveness[cid] = deriveLivenessAt(c, maps, childReads, null, now);
  }

  const projection: InboxProjection = {
    v: INBOX_PROJECTION_VERSION,
    epoch: now,
    user_id: uid,
    scope: teamScope ? "team" : "mine",
    team_id: teamScope ? teamScope.toString() : null,
    tally,
    set_digest: inboxDigestDisabled() ? null : digestProjection(entries),
    truncated: truncatedList(truncated),
  };
  return { liveness, projection };
}

// Heartbeat-derived liveness for the user's inbox sessions, keyed by conversation id —
// the small, high-churn overlay that pairs with listInboxSessions({include_liveness:
// false}). This is the only inbox query that re-runs on every heartbeat, so it computes
// ONLY the liveness fields plus the projection stamps (computeSessionsLiveness) instead
// of the full inbox enrichment — the values are still identical to the bundled path
// because both derive them the same way. Ships a tiny map the client merges via
// syncOverlay, plus the projection envelope (sync-convergence C1).
export const sessionsLiveness = query({
  args: {
    show_all: v.optional(v.boolean()),
    _probe: v.optional(v.number()),
    // The split wire form, as on listInboxSessions.
    split: v.optional(v.boolean()),
    have: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return args.split ? splitInboxLiveness({ liveness: {} }) : { liveness: {} };
    const sizes = sampledReadSizes(ctx, "sessionsLiveness");
    const result = await computeSessionsLiveness(sizes.ctx, userId);
    sizes.log();
    return args.split ? splitInboxLiveness(result, args.have) : packLivenessResult(result);
  },
});

// Team-mode twin of sessionsLiveness: the same tiny heartbeat overlay, but over
// the team-scoped candidate set (so teammate rows on the board refresh their
// live status without the full team list re-pushing every heartbeat). Membership
// gated. Mounted by the client only while team mode is active.
export const teamSessionsLiveness = query({
  args: {
    activeTeamId: v.optional(v.id("teams")),
    _probe: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { liveness: {} };
    const teamScope = await resolveInboxTeamScope(ctx, userId, args.activeTeamId);
    if (!teamScope) return { liveness: {} };
    // Packed: a team board's map passes Convex's 1024-field object limit.
    return packLivenessResult(await computeSessionsLiveness(ctx, userId, teamScope));
  },
});

// CLI-facing inbox: the same fully-enriched, per-user session set the web inbox
// renders (computeInboxSessions), collapsed to a single `work_state` per row via
// the shared classifier and sorted most-actionable-first. Powers `cast monitor`
// and `cast feed`'s precise `--state` view. api_token authed (CLI has no cookie).
export const inboxForCLI = query({
  args: {
    api_token: v.string(),
    show_all: v.optional(v.boolean()),
    state: v.optional(v.string()),
    limit: v.optional(v.number()),
    label: v.optional(v.string()),
    project_path: v.optional(v.string()),
    // Explicit session refs from `cast sessions <id> …` (short id, session UUID,
    // or conversation id). Own first, else one the caller may open (cast read's rule); hydrated
    // past the recency window, and a subagent row among them is listed instead of hidden.
    session_ids: v.optional(v.array(v.string())),
    // With session_ids alone: list those rows even when killed (computeInboxSessions includeKilled).
    include_killed: v.optional(v.boolean()),
    // An agent is asking (the request names its session): a session started without memory is left out (lib/noMemory.ts).
    agent_read: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };

    const requestedIds = new Set<string>();
    for (const ref of args.session_ids ?? []) {
      const conv = (await findConversationByAnyRef(ctx, ref, userId)) ?? await resolveConversationRefRanked(ctx, ref, userId, (c) => canAccessConversation(ctx, userId, c as any));
      if (conv) requestedIds.add(conv._id.toString());
    }
    const namedByAgent = args.agent_read === true && !!args.session_ids?.length; // the gate judged the names alone: those rows, no label, no fallback to the whole inbox

    // Labels (buckets) are the user's personal filing, fetched BEFORE the inbox
    // so a --label query can hydrate its full filed set below. One fetch serves
    // the --label filter, the per-row label stamp, and the labels summary the
    // CLI renders for --labels / --by-label.
    //
    // A named watch (`cast sessions <id> -w`, no label view) shows only its own
    // rows' labels and no summary, so it reads the filing of those
    // conversations alone. The user-wide reads were most of its ~1,080 docs a
    // run and re-ran every watch on any filing change (ct-56547).
    const namedWatch = requestedIds.size > 0 && (!args.label || namedByAgent) && !args.project_path;
    const assignments = namedWatch
      ? (await Promise.all([...requestedIds].map((id) => ctx.db
        .query("bucket_assignments")
        .withIndex("by_user_conversation", (q) => q.eq("user_id", userId).eq("conversation_id", id as Id<"conversations">))
        .collect()))).flat()
      : await ctx.db
        .query("bucket_assignments")
        .withIndex("by_user_id", (q) => q.eq("user_id", userId))
        .collect();
    const allBuckets = namedWatch
      ? (await Promise.all([...new Set(assignments.flatMap((a) => a.bucket_id ? [a.bucket_id] : []))].map((id) => ctx.db.get(id))))
        .filter((b): b is NonNullable<typeof b> => !!b && b.user_id.toString() === userId.toString())
      : await ctx.db
        .query("inbox_buckets")
        .withIndex("by_user_id", (q) => q.eq("user_id", userId))
        .collect();
    const activeBuckets = allBuckets
      .filter((b) => !b.archived_at)
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name));
    const bucketNameById = new Map(activeBuckets.map((b) => [b._id.toString(), b.name]));
    const labelByConv = new Map<string, string>();
    for (const a of assignments) {
      const name = a.bucket_id ? bucketNameById.get(a.bucket_id.toString()) : undefined;
      if (name) labelByConv.set(a.conversation_id.toString(), name);
    }

    // --label: resolve the filed conversation ids up front. Labels exist to park
    // old sessions, which the inbox's recency window misses — so the filed set is
    // hydrated INTO the inbox (extraConvIds) instead of merely filtering it, the
    // same policy as feedForCLI's resolveLabelConvIds path. Same-named buckets
    // merge into one label, so collect every matching bucket id.
    let labelConvIds: Set<string> | null = null;
    if (args.label && !namedByAgent) {
      const matched = matchBucketByName(activeBuckets, args.label);
      if ("error" in matched) return { error: matched.error };
      const matchedBucketIds = new Set(
        activeBuckets.filter((b) => b.name === matched.name).map((b) => b._id.toString())
      );
      labelConvIds = new Set(
        assignments
          .filter((a) => a.bucket_id && matchedBucketIds.has(a.bucket_id.toString()))
          .map((a) => a.conversation_id.toString())
      );
    }

    const extraConvIds = [...(labelConvIds ?? []), ...requestedIds];
    // Named sessions only (`cast sessions <id> …`, above all its -w watches,
    // which agents keep open on their workers): read just those rows instead of
    // building the whole inbox and filtering it, so a watch re-runs when its
    // own sessions change rather than on every write to any of ~2,000 rows.
    const namedOnly = requestedIds.size > 0 && !labelConvIds;
    let { sessions, hidden_count } = await computeInboxSessions(ctx, userId, {
      show_all: !!args.show_all,
      extraConvIds: extraConvIds.length ? extraConvIds : undefined,
      projection: true,
      namedOnly,
      includeKilled: !!args.include_killed,
      leaveOutNoMemory: args.agent_read,
    });
    if (namedByAgent) sessions = sessions.filter((c) => requestedIds.has(c._id.toString()));

    // Project bounding (label views): scope the inbox to one project so labels
    // and their counts reflect the caller's cwd, not their whole filing cabinet.
    // Overlap in either direction — a cwd deeper inside the repo still claims
    // the repo's sessions, and a session created in a subdir still counts.
    if (args.project_path) {
      const bound = args.project_path;
      sessions = sessions.filter((s) => projectOverlaps(bound, s.project_path) || projectOverlaps(bound, s.git_root));
    }

    if (labelConvIds) {
      // Counts below reflect the label scope, like show_all narrows the whole view.
      const lci = labelConvIds;
      sessions = sessions.filter((s) => lci.has(s._id.toString()));
    }
    const stateFilter = normalizeWorkStateFilter(args.state);
    const ORDER: Record<WorkState, number> = { needs_input: 0, done: 1, working: 2, dormant: 3, idle: 4 };

    const now = Date.now();
    const { counts, rows } = tallyInboxRows(sessions, {
      showAll: args.show_all,
      stateFilter,
      labelByConv,
      requestedIds,
      now,
      // Only a view that lists dormant rows reads their wakes.
      railActivity: !stateFilter || stateFilter === "dormant" ? await dormantRailActivities(ctx, sessions, now, String(userId)) : undefined,
    });
    // On rows named by id only, kept off the inbox row every window syncs (INBOX_ROW_FIELDS): a person's newest turn (a Ship
    // run sees a person take its subject over, cli workflow/subjectPark.ts) and a move its machine has not run (lib/queuedResume.ts).
    for (const r of rows) {
      if (!requestedIds.has(String(r.id))) continue;
      const conv = await ctx.db.get(r.id as Id<"conversations">);
      r.last_person_turn_at = conv?.last_person_turn_at ?? null;
      if (conv) r.resume_queued = await queuedResumeFor(ctx, conv, now);
      r.stopped = conv ? await stopView(ctx, conv, now) : null;
    }
    // Rows under the cluster cut: listed (and tallied above) under -a, omitted
    // otherwise — either way the figure is the same fold count.
    if (!args.show_all) counts.below_fold = hidden_count;

    // Most-actionable first: pinned, then needs_input → done → working → dormant → idle, recent first.
    rows.sort((a, b) => {
      if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
      if (ORDER[a.work_state] !== ORDER[b.work_state]) return ORDER[a.work_state] - ORDER[b.work_state];
      return b.ts - a.ts;
    });

    const limit = args.limit ?? 200;

    // All active labels with counts from the user's FILING (assignments), not
    // the recency-windowed rows — labels mostly hold parked sessions the window
    // misses. Same-named buckets merge into one entry. In a project-bounded
    // view, count only conversations filed in this project (hydrating the few
    // not already in the inbox window, capped) and drop zero-count labels —
    // they're other projects' filing.
    const nameToConvIds = new Map<string, Set<string>>();
    for (const a of assignments) {
      const name = a.bucket_id ? bucketNameById.get(a.bucket_id.toString()) : undefined;
      if (!name) continue;
      if (!nameToConvIds.has(name)) nameToConvIds.set(name, new Set());
      nameToConvIds.get(name)!.add(a.conversation_id.toString());
    }
    let inBound: ((id: string) => Promise<boolean>) | null = null;
    if (args.project_path) {
      const bound = args.project_path;
      const pathById = new Map<string, { project_path?: string | null; git_root?: string | null } | null>();
      for (const s of sessions) pathById.set(s._id.toString(), { project_path: s.project_path, git_root: s.git_root });
      let hydrationBudget = 500;
      inBound = async (id: string) => {
        if (!pathById.has(id)) {
          if (hydrationBudget-- <= 0) return false;
          let conv: any = null;
          try { conv = await ctx.db.get(id as Id<"conversations">); } catch { conv = null; }
          pathById.set(
            id,
            conv && conv.user_id.toString() === userId.toString()
              ? { project_path: conv.project_path, git_root: conv.git_root }
              : null,
          );
        }
        const p = pathById.get(id);
        return !!p && (projectOverlaps(bound, p.project_path) || projectOverlaps(bound, p.git_root));
      };
    }
    const labels: Array<{ name: string; count: number }> = [];
    const seenLabelNames = new Set<string>();
    for (const b of namedWatch ? [] : activeBuckets) {
      if (seenLabelNames.has(b.name)) continue;
      seenLabelNames.add(b.name);
      const ids = nameToConvIds.get(b.name) ?? new Set<string>();
      let count = 0;
      for (const id of ids) {
        if (!inBound || (await inBound(id))) count++;
      }
      if (args.project_path && count === 0) continue;
      labels.push({ name: b.name, count });
    }

    return { sessions: await withDistinctShortIds(ctx, rows.slice(0, limit)), counts, hidden_count, labels, scope: "mine" };
  },
});

// COMPLETENESS FLOOR: page through EVERY owned, non-dismissed active/completed
// conversation that belongs in the inbox — not just the live channel's 200-row
// recent window. Driven by the client's reconcile crawl (runReconcileCrawl,
// additive/never-prune), this guarantees an idle, owned, non-dismissed session
// is present even when it was never cached on this device AND the live
// subscription was stale (the cross-device + saturation gap). One-shot paginated
// query — bypasses the stalled live subscription. Returns the SAME enriched rows
// as listInboxSessions so the store overlays them without schema drift.
// `since` (optional) restricts to conversations updated at/after a watermark for
// cheap incremental top-ups after the first full backfill.
export const listInboxSessionsPaginated = query({
  args: {
    paginationOpts: paginationOptsValidator,
    since: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { page: [], isDone: true, continueCursor: "" };
    return collectInboxSessionsPaginated(ctx, userId, args);
  },
});

// Auth-free body of listInboxSessionsPaginated, exported for tests.
export async function collectInboxSessionsPaginated(
  ctx: any,
  userId: Id<"users">,
  args: { paginationOpts: any; since?: number },
) {
  // Liveness is the overlay's job (sync-convergence C1): the completeness
  // crawl carries bodies only, so the maps are the empty set and every
  // liveness field is stripped below, exactly as getInboxSessionsByIds does.
  // No managed_sessions read on this path.
  const now = inboxEpoch(Date.now());
  const maps = EMPTY_INBOX_MAPS;

  // Owned conversations, most-recent first. Active OR completed (matches the
  // live recent window's status filter). `since` trims to changed rows for
  // incremental crawls. Dismissed are filtered in the LOOP (not the query) via
  // the canonical `!conv.inbox_dismissed_at` truthiness check — a query-level
  // `eq(field, undefined)` would wrongly drop sessions whose dismissal was
  // cleared to null/0 rather than removed. Dismissed are excluded because they
  // accumulate locally via their own keepWhere path; re-surfacing them here
  // would fight that design. Cluster-cutoff is disabled (clusterCutoff=0):
  // completeness is the whole point of the floor.
  // The lower bound is the caller's watermark ONLY — it must be STABLE across
  // every page of one crawl, or each page's continuation cursor belongs to a
  // different query and Convex throws InvalidCursor. The 30d activity window is
  // therefore applied client-side (the client seeds `since = now - 30d` on the
  // first backfill); never fold a wall-clock value into the index range here.
  const q = ctx.db
    .query("conversations")
    .withIndex("by_user_updated", (qb: any) =>
      args.since !== undefined
        ? qb.eq("user_id", userId).gte("updated_at", args.since)
        : qb.eq("user_id", userId)
    )
    .order("desc")
    .filter((qb: any) =>
      qb.or(qb.eq(qb.field("status"), "active"), qb.eq(qb.field("status"), "completed"))
    );

  const result = await q.paginate(args.paginationOpts);

  const getDoc = makeMemoGet(ctx);
  const mayOpen = conversationAccessMemo(ctx, userId);
  const listed = listingRule(ctx, userId);
  const rows: any[] = [];
  for (const conv of result.page) {
    if (conv.inbox_dismissed_at || conv.inbox_stashed_at) continue; // dismissed/stashed: own accumulation path
    if (!shouldShowInInbox(conv)) continue;
    const { row, subagentChildren } = await enrichInboxSessionRow(ctx, conv, maps, now, false, { auq: true }, getDoc, listed);
    await stampInboxViewerFields(row, conv, userId, await sessionOwnerRow(ctx, conv._id, userId), getDoc);
    stripInboxLiveness(row);
    rows.push(row);
    // Under the owners model a child rides its parent's card with its owner
    // stamps (listInboxSessions).
    const parentOwns = underOwnersModel(row);
    for (const child of subagentChildren) {
      // An adopted child is a top-level row of its own (shared isAdoptedChild),
      // listed by the scan itself, as listInboxSessions does.
      if (isAdoptedChild(child)) continue;
      const childOwnerRow = await sessionOwnerRow(ctx, child._id, userId);
      if (parentOwns && !nestedOnParentCard(child, userId, childOwnerRow)) continue;
      const childRow = await buildSubagentChildRow(child, maps, now, conv._id, (id) => ctx.db.get(id), mayOpen);
      if (parentOwns) Object.assign(childRow, parentOwnedChildFields(child, conv._id));
      await stampInboxViewerFields(childRow, child, userId, childOwnerRow, getDoc);
      stripInboxLiveness(childRow);
      rows.push(childRow);
    }
  }

  return { page: rows, isDone: result.isDone, continueCursor: result.continueCursor };
}

// Durable cross-device dismiss reconcile. Returns ONLY {_id, inbox_dismissed_at}
// for the caller's conversations dismissed within the live window — NO per-session
// enrichment, so it's cheap to page even on a saturation-prone backend. This is the
// backstop the live `listInboxSessions` subscription lacks: that channel only
// reaches a CONNECTED client, and the session crawl (`listInboxSessionsPaginated`)
// can't carry a dismiss at all — it's keyed on `updated_at` (a dismiss never moves
// it) and skips dismissed rows outright. This query is keyed on the
// `by_user_dismissed` index (inbox_dismissed_at — the field a dismiss DOES move),
// so a device that was offline at dismiss time heals on its next reconcile.
// The client overlays the result via applyDismissedReconcile (SET on reported,
// CLEAR on no-longer-reported = un-dismissed elsewhere). Window mirrors the live
// query's INBOX_DISMISSED_WINDOW_MS — keep them in sync.
// Shared handler for the dismissed/stashed lite crawls. The window lower bound
// MUST be a STABLE value supplied by the caller — it becomes the index range
// bound, and a wall-clock value recomputed per page (Date.now() in the handler)
// shifts the range between pages, so each continuation cursor belongs to a
// different query and Convex throws InvalidCursor on page 2. That capped this
// crawl at its FIRST page (~500 rows) — a heavy account's older dismisses then
// never reconciled, so dismissed sessions resurfaced on other tabs/devices. The
// client seeds `since = now - 30d` once per crawl (mirrors
// listInboxSessionsPaginated). Never fold Date.now() into the range here. The
// fallback is only for a single un-paginated probe call.
async function listHiddenSessionsLite(
  ctx: any,
  args: { paginationOpts: any; since?: number },
  index: "by_user_dismissed" | "by_user_stashed",
  field: "inbox_dismissed_at" | "inbox_stashed_at",
) {
  const userId = await getAuthUserId(ctx);
  if (!userId) return { page: [], isDone: true, continueCursor: "" };
  return collectHiddenSessionsLite(ctx, userId, args, index, field);
}

// Auth-free body, exported for tests (perform* convention).
export async function collectHiddenSessionsLite(
  ctx: any,
  userId: any,
  args: { paginationOpts: any; since?: number },
  index: "by_user_dismissed" | "by_user_stashed",
  field: "inbox_dismissed_at" | "inbox_stashed_at",
) {
  const cutoff = args.since ?? Date.now() - INBOX_DISMISSED_WINDOW_MS;
  const result = await ctx.db
    .query("conversations")
    .withIndex(index, (q: any) => q.eq("user_id", userId).gte(field, cutoff))
    .order("desc")
    .paginate(args.paginationOpts);
  const page = result.page.map((c: any) => ({
    _id: c._id,
    [field]: c[field] ?? null,
  }));
  // Sessions ASSIGNED to this user (session_owners) but run by another account
  // live outside the by_user index above, yet the client's reconcile CLEAR pass
  // arbitrates them like any cached row — if their hide is missing from this
  // set, every complete crawl un-hides them ("dismiss doesn't stick"). Append
  // the owner-set's hidden rows on the final page: outside the paginated index
  // scan, so cursors stay untouched, and present in the whole-set the CLEAR
  // gate checks. Bounded by the same 200-owner cap as the inbox scan.
  if (result.isDone) {
    const { rows: ownerRows } = await ownerRowsForUser(ctx, userId, 200);
    const seen = new Set(page.map((r: any) => r._id.toString()));
    for (const r of ownerRows) {
      const idStr = r.conversation_id.toString();
      if (seen.has(idStr)) continue;
      let conv: any = null;
      try { conv = await ctx.db.get(r.conversation_id); } catch { conv = null; }
      if (!conv || conv.user_id.toString() === userId.toString()) continue;
      const at = conv[field];
      if (!at || at < cutoff) continue;
      page.push({ _id: conv._id, [field]: at });
    }
  }
  return { page, isDone: result.isDone, continueCursor: result.continueCursor };
}

export const listDismissedSessionsLite = query({
  args: {
    paginationOpts: paginationOptsValidator,
    since: v.optional(v.number()),
  },
  handler: (ctx, args) =>
    listHiddenSessionsLite(ctx, args, "by_user_dismissed", "inbox_dismissed_at"),
});

// Stashed twin of the dismissed reconcile — same contract, keyed on
// inbox_stashed_at via by_user_stashed.
export const listStashedSessionsLite = query({
  args: {
    paginationOpts: paginationOptsValidator,
    since: v.optional(v.number()),
  },
  handler: (ctx, args) =>
    listHiddenSessionsLite(ctx, args, "by_user_stashed", "inbox_stashed_at"),
});

// Which of these conversation ids still exist as the caller's own? Powers the
// inbox ghost sweep: the client's never-prune sessions cache verifies before
// dropping blank rows the empty-conversation GC (cleanup.gcEmptyConversations)
// may have hard-deleted server-side. Verify-then-prune keeps the sweep safe —
// a blank row the GC skipped (live terminal, parked draft) reports back as
// existing and stays cached.
export const existingConversationIds = query({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const out: string[] = [];
    for (const raw of args.ids.slice(0, 200)) {
      const id = ctx.db.normalizeId("conversations", raw);
      if (!id) continue;
      const conv = await ctx.db.get(id);
      if (!conv) continue;
      // Vouch for rows the caller runs OR owns (assigned sessions) — reading a
      // live assigned session as "gone" would ghost-prune it with a sticky
      // exclude, permanently blinding this client to it.
      if (
        conv.user_id.toString() === userId.toString() ||
        (await isSessionOwner(ctx, id, userId))
      ) out.push(raw);
    }
    return out;
  },
});

// Change-feed batch fetch: current inbox-row state for a set of conversation ids
// the user OWNS (the inbox is owner-only). Returns rows in the EXACT shape of the
// listInboxSessions base payload (include_liveness:false — liveness stripped so
// the sessionsLiveness overlay keeps owning it), so the client merges them through
// the same syncTable("sessions") path. Reuses enrichInboxSessionRow — no
// presentation filter, so a dismissed/stashed session comes back WITH its flag
// (the client re-buckets it). Ids that are gone or foreign are simply omitted;
// callers prune ids the response omits (authorized absence). Consumers: the
// sync-log applier (syncLog.ts / web useSyncChangeFeed.ts) and, for deployed
// old bundles, changeFeed.ts.
export const getInboxSessionsByIds = query({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { sessions: [] };
    return collectInboxSessionsByIds(ctx, userId, args.ids);
  },
});

// The escalated window's admission for one row (scanInboxConversations).
export async function escalatedToCaller(ctx: any, conv: any, userId: Id<"users">): Promise<boolean> {
  if (!escalatedToViewer({ ...conv, owners_model: true }, userId.toString())) return false;
  return (await ownersModelOnMemo(ctx, conv)) && (await checkConversationAccess(ctx, userId, conv)) !== "denied";
}

// Auth-free body of getInboxSessionsByIds, exported for tests.
export async function collectInboxSessionsByIds(ctx: any, userId: Id<"users">, ids: string[]) {
  const now = inboxEpoch(Date.now());
  const getDoc = makeMemoGet(ctx);
  const listed = listingRule(ctx, userId);
  const sessions: any[] = [];
  for (const raw of ids.slice(0, 300)) {
    const id = ctx.db.normalizeId("conversations", raw);
    if (!id) continue;
    const conv = await ctx.db.get(id);
    if (!conv) continue;
    // The runner, or an owner (session_owners) — the same admission the scan's
    // owned window applies, so a replica can heal an assigned row it missed.
    // The owner seat is stamped so the client's foreign-row rule keeps it.
    // One owner-row read gives admission, owned_by_me and assigned_ping.
    // Under the owners model, also the person its standing wait reached, on
    // the escalated window's terms (a member of its team): a row that only
    // left the window's cap is still theirs, and the client keeps its claim.
    const myOwnerRow = await sessionOwnerRow(ctx, conv._id, userId);
    if (conv.user_id.toString() !== userId.toString() && !myOwnerRow && !(await escalatedToCaller(ctx, conv, userId))) continue;
    if (conv.status !== "active" && conv.status !== "completed") continue;
    sessions.push(await viewerInboxRow(ctx, conv, userId, myOwnerRow, now, getDoc, listed));
  }
  return { sessions };
}

export async function viewerInboxRow(ctx: any, conv: any, viewerId: Id<"users">, myOwnerRow: any | null, now: number, getDoc: (id: any) => Promise<any>, listed: (child: any) => Promise<boolean>, skip: InboxEnrichSkip = { auq: true, adopted: true }): Promise<any> {
  // A child its parent owns comes back as the inbox read sends it, on its
  // parent's card (nestedOnParentCard): the slim child row, not the full one,
  // or the two feeders rewrite the row on every catch-up.
  if (await sentOnParentCard(ctx, conv, viewerId, myOwnerRow)) {
    const childRow = await buildSubagentChildRow(conv, EMPTY_INBOX_MAPS, now, conv.parent_conversation_id, getDoc, conversationAccessMemo(ctx, viewerId));
    Object.assign(childRow, parentOwnedChildFields(conv, conv.parent_conversation_id));
    await stampInboxViewerFields(childRow, conv, viewerId, myOwnerRow, getDoc);
    stripInboxLiveness(childRow);
    return childRow;
  }
  const { row } = await enrichInboxSessionRow(ctx, conv, EMPTY_INBOX_MAPS, now, false, skip, getDoc, listed);
  await stampInboxViewerFields(row, conv, viewerId, myOwnerRow, getDoc);
  stripInboxLiveness(row);
  return row;
}

/**
 * The daemon reporting a session checkout's live git state: HEAD, branch,
 * distance from upstream, dirtiness. Written only when something moved, so an
 * idle session never touches its hot row; the header renders it as a prompt
 * line (branch, sha, ahead/behind, dirty marker), each part linking into the
 * repository pages.
 */
export const updateGitState = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.string(),
    git_commit_hash: v.optional(v.string()),
    git_branch: v.optional(v.string()),
    // The origin URL: a session that started before the daemon recorded one
    // (or whose checkout gained a remote later) learns its repository here.
    git_remote_url: v.optional(v.string()),
    git_ahead: v.optional(v.number()),
    git_behind: v.optional(v.number()),
    git_dirty: v.optional(v.boolean()),
    // Fields to unset: a cloud agent's session drops the branch its provider
    // no longer names and anything a local checkout stamped on it.
    clear: v.optional(v.array(v.union(
      v.literal("git_commit_hash"),
      v.literal("git_branch"),
      v.literal("git_ahead"),
      v.literal("git_behind"),
      v.literal("git_dirty"),
    ))),
  },
  handler: async (ctx, args): Promise<{ updated: boolean }> => {
    args = withNormalizedRemotes(args);
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const convId = ctx.db.normalizeId("conversations", args.conversation_id);
    if (!convId) return { updated: false };
    const conv = await ctx.db.get(convId);
    if (!conv || conv.user_id !== userId) return { updated: false };
    const next: Record<string, unknown> = {};
    for (const key of ["git_commit_hash", "git_branch", "git_remote_url", "git_ahead", "git_behind", "git_dirty"] as const) {
      const value = args[key];
      if (value !== undefined && (conv as any)[key] !== value) next[key] = value;
    }
    for (const key of args.clear ?? []) {
      if (args[key] === undefined && (conv as any)[key] !== undefined) next[key] = undefined;
    }
    if (Object.keys(next).length === 0) return { updated: false };
    if (next.git_remote_url && !conv.git_remote_url) Object.assign(next, await linkPlacement(ctx, userId, conv, { git_remote_url: next.git_remote_url as string, git_root: conv.git_root, project_path: conv.project_path, owner_device_id: conv.owner_device_id }));
    await ctx.db.patch(convId, { ...next, git_state_at: Date.now() });
    return { updated: true };
  },
});

export const setSessionError = mutation({
  args: {
    conversation_id: v.string(),
    error: v.optional(v.string()),
    force: v.optional(v.boolean()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "daemon:setSessionError");
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const convId = ctx.db.normalizeId("conversations", args.conversation_id);
    if (!convId) return;
    const conv = await ctx.db.get(convId);
    if (!conv || conv.user_id !== userId) return;
    if (isConversationSafetyBlocked(conv)) return;
    const safetyPatch = safetyBlockPatch(conv, [{ role: "assistant", content: args.error }], Date.now());
    if (conv.session_error === args.error && !safetyPatch) return;
    // A "couldn't start / no local checkout" error is impossible if the session
    // is actually running. Reject stale error writes (device-agnostic, so it holds
    // even for un-upgraded daemons) when a live managed session exists — that's a
    // second machine lacking the checkout racing the one that already started it.
    // Clearing the error (error=undefined) always passes through.
    if (args.error && !args.force && !safetyPatch) {
      if (await sessionRunning(ctx, convId, Date.now())) return;
    }
    await ctx.db.patch(convId, {
      session_error: args.error,
      ...safetyPatch,
    });
    if (safetyPatch) await onFreshApiErrorPark(ctx, conv.user_id, "safety");
  },
});

export const markSessionCompleted = mutation({
  args: {
    conversation_id: v.string(),
    session_id: v.optional(v.string()), // the copy that ended; absent when the conversation itself is ended
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "daemon:markSessionCompleted");
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const convId = ctx.db.normalizeId("conversations", args.conversation_id);
    if (!convId) return;
    const conv = await ctx.db.get(convId);
    if (!conv || conv.user_id !== userId) return;
    // Anchors never auto-complete. This guard covers every reaping path that
    // routes through markSessionCompleted (the daemon watchdog, the SessionEnd
    // hook, daemon kill teardown). The direct-patch kill paths carry their own
    // matching `persistent` guard (killSession + dispatch dismiss→kill). So a
    // standing member that goes dormant is never flipped to "completed"; it is
    // retired only by decommissionAnchor, which clears `persistent` first.
    if (conv.persistent) return;
    // A closed session stopped because the person closed it, not because it
    // ended: completing it would retire it (cast send refuses a completed
    // session, a role drops it, a worker's report to it is dropped).
    if (isClosedSession(conv)) return;
    // A move in flight stopped this agent itself (the runner's quiesce): the
    // session is moving, not ending. Completing it here left every session
    // whose move then failed marked ended on its own machine.
    if (conv.migration) return;
    if (await isOlderCopy(ctx, conv, args.session_id)) return;
    if (conv.status === "active") {
      if (conv.has_pending_messages) {
        return;
      }
      const pendingMsg = await ctx.db
        .query("pending_messages")
        .withIndex("by_conversation_status", (q: any) =>
          q.eq("conversation_id", convId).eq("status", "pending")
        )
        .first();
      if (pendingMsg) {
        return;
      }
      await ctx.db.patch(convId, { status: "completed" });
    }
  },
});

export const markSessionActive = mutation({
  args: {
    conversation_id: v.string(),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "daemon:markSessionActive");
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const convId = ctx.db.normalizeId("conversations", args.conversation_id);
    if (!convId) return;
    const conv = await ctx.db.get(convId);
    if (!conv || conv.user_id !== userId) return;
    if (conv.status === "completed") {
      await ctx.db.patch(convId, { status: "active" });
    }
  },
});

// The daemon's read of a conversation's LIFECYCLE state (api_token auth, so it
// works from the CLI/daemon where there's no session cookie). It gates its reap
// on this: a session the user killed or stashed must not be brought back by the
// daemon's own recovery paths, and no existing daemon-facing query exposes the
// hide stamps (devices.resolveConversationBySession returns status only).
// Returns null for a missing conversation or one the caller doesn't run —
// same silent-null convention as its siblings, and the daemon treats null (or
// an undeployed query) as "no lifecycle opinion" and falls back.
//
// Addressable by conversation_id OR session_id (exactly one), because the daemon
// often knows only the session it is about to reap or resurrect — and the
// session route MUST resolve the newest twin, not the oldest (see below).
export const getConversationLifecycle = query({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.optional(v.id("conversations")),
    session_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    // Exactly one selector: neither is nothing to look up, and both could
    // disagree — refusing to guess is the same discipline
    // deleteConversationBySessionId applies to twins. Null, not a throw, so a
    // malformed call reads as "no opinion" like every other miss here.
    if (!!args.conversation_id === !!args.session_id) return null;

    let conv = args.conversation_id ? await ctx.db.get(args.conversation_id) : null;
    if (!conv && args.session_id) {
      // NEWEST twin, never .first(): .first() is creation order, so it returns
      // the OLDEST row bound to a session_id — the ct-36973 foot-gun that once
      // made cleanup delete a live original instead of its doppelgänger. Here it
      // would hand the daemon a dead twin's killed/stashed stamps for a session
      // that is very much alive, and the reap gate would refuse to bring the
      // live one back. Same newest-by-updated_at reduction resolveRestartTarget
      // uses, and foreign twins are filtered out before the pick, so another
      // user's row can neither be selected nor leak.
      const twins = await ctx.db
        .query("conversations")
        .withIndex("by_session_id", (q) => q.eq("session_id", args.session_id!))
        .collect();
      const owned = twins.filter((t) => t.user_id === userId);
      conv = owned.length > 0
        ? owned.reduce((a, b) => ((b.updated_at ?? 0) > (a.updated_at ?? 0) ? b : a))
        : null;
    }
    if (!conv || conv.user_id !== userId) return null;
    return {
      status: conv.status,
      inbox_killed_at: conv.inbox_killed_at ?? null,
      // Its lead's stash it rides counts (stashedAtWithRide): the reaper files it with the lead.
      inbox_stashed_at: await stashedAtWithRide(ctx, conv),
      inbox_dismissed_at: conv.inbox_dismissed_at ?? null,
      inbox_closed_at: conv.inbox_closed_at ?? null,
      inbox_pinned_at: conv.inbox_pinned_at ?? null,
      // Undelivered work is waiting for this session. The hibernation pass
      // refuses to park such a session, because parking it would trade a live
      // pane for a resume the very next tick.
      has_pending_messages: conv.has_pending_messages ?? false,
      // An armed /loop wakeup lives in the agent process: the hibernation pass
      // refuses to park such a session, because nothing resumes a parked pane
      // when the wakeup comes due. Null when it never armed one.
      loop_state: conv.loop_state ?? null,
      limited_session: conv.pending_api_error && conv.pending_api_error_kind === "limit"
        ? { session: conv.session_id, device: conv.owner_device_id } : null,
      // The daemon's Codex app-server recovery must not revive a thread after
      // an in-place switch away from Codex (jx7dj4aq: divider landed, Codex
      // still answered). Null when the row has no stamp.
      agent_type: conv.agent_type ?? null,
      // The person closed it (shared isClosedSession): the daemon does not
      // bring it back on its own. A message still waiting for it is a wake, so
      // a close never holds back its delivery, whatever has_pending_messages says.
      closed: isClosedSession(conv) && !(await hasDeliverableMessage(ctx, conv._id)),
    };
  },
});

export const dismissFromInbox = mutation({
  args: {
    conversation_id: v.id("conversations"),
  },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "web:dismissFromInbox");
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || conv.user_id !== userId) throw new Error("Not found");
    // A team session's dismiss is this person's own (lib/viewerTriage).
    if (await isTeamOwnedConversation(ctx, conv._id, conv)) {
      await recordViewerTriage(ctx, userId, conv._id, { inbox_dismissed_at: Date.now() });
      return;
    }
    await ctx.db.patch(args.conversation_id, {
      inbox_dismissed_at: Date.now(),
    });
  },
});

/**
 * Bring a hidden card back to the inbox and rearm what its kill canceled.
 * Shared by `cast undismiss` (whose whole job this is) and `cast restart`
 * (which would otherwise revive an agent nobody can see).
 *
 * inbox_killed_at clears too, or the restore can't do what it advertises: a
 * killed row is hidden by shouldShowInInbox on that flag alone, so clearing
 * only the hide stamps left it invisible and `cast kill`'s own "cast undismiss
 * <id> to resurface" hint was a false promise. (It used to work by accident —
 * the web's pin gesture wiped the flag through the patch rail, which is exactly
 * the hole the dispatch guard sealed.)
 *
 * `status` deliberately stays: this resurfaces the CARD, it does not restart
 * the agent — that's what enqueueKillAndResume is for.
 */
async function resurfaceHiddenSession(
  ctx: MutationCtx,
  conv: Doc<"conversations">,
  userId: Id<"users">,
): Promise<{ wasHidden: boolean; rearmed: number }> {
  const wasHidden = !!(conv.inbox_dismissed_at || (await stashedAtWithRide(ctx, conv)) || conv.inbox_killed_at);
  // Shown again by a machine's message, with triggers a person stopped still down.
  if (!wasHidden) return { wasHidden: false, rearmed: conv.stop_record ? await rearmStoppedTriggers(ctx, conv, { by: userId }) : 0 };

  await ctx.db.patch(conv._id, {
    inbox_dismissed_at: undefined,
    inbox_stashed_at: undefined,
    inbox_stash_ride: undefined,
    inbox_killed_at: undefined,
  });
  // The un-kill mirror (same as the web restore path in dispatch). A plain
  // stash took nothing.
  const rearmed = conv.inbox_dismissed_at || conv.inbox_killed_at || conv.stop_record
    ? await rearmStoppedTriggers(ctx, conv, { by: userId })
    : 0;
  return { wasHidden, rearmed };
}

// Agent-facing inbox visibility (cast dismiss / undismiss / kill via
// /cli/sessions/*). Field semantics are IDENTICAL to the web inbox gestures and
// run the same hide-transition side effects (applyHideTransition):
//   dismiss   — stash: hide from the active inbox, agent keeps running
//               (Stashed bucket). An EMPTY pre-warm gets reaped instead.
//               Every stash survives trigger wakes (isStashHidden); only an
//               ask or a person's send brings it back. `hidden` is accepted
//               from older CLIs and changes nothing.
//   dim       — quiet the row where it sits until its next turn or pin
//               (shared isDimmed). Not a hide: placement never moves on it.
//   kill      — retire: sets inbox_dismissed_at, which tears the agent down,
//               marks the session completed (unless persistent), and cancels
//               schedules bound to it (Killed bucket).
//   undismiss — restore: clears both hide flags; a killed session comes back
//               as a restartable card (mirrors the web restoreSession).
// Access: the runner or the second-party owner — the same rule as killSession
// and the dispatch triage path.
export const cliSetSessionVisibility = mutation({
  args: {
    session: v.string(),
    action: v.union(v.literal("dismiss"), v.literal("kill"), v.literal("undismiss"), v.literal("dim")),
    hidden: v.optional(v.boolean()),
    api_token: v.optional(v.string()),
    // The calling session (`cast stash` / `cast kill` from a session): a priority session's is guarded, unless its person `asked` for it.
    from_session: v.optional(v.string()), asked: v.optional(v.boolean()),
    // A workflow run ending its own station's session: the stop is the run's, not the person's it runs as.
    run_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, `cli:${args.action}`);
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const conv = await findConversationByAnyRefWhere(ctx, args.session, async (c) =>
      c.user_id?.toString() === userId.toString() ||
      c.owner_user_id?.toString() === userId.toString() ||
      (await isTeamOwnedConversation(ctx, c._id, c) && await isSessionOwner(ctx, c._id, userId))
    );
    const seen = conv ? null : await findConversationByAnyRefWhere(ctx, args.session, () => true);
    if (args.from_session && !args.asked && (args.action === "dismiss" || args.action === "kill")) {
      // Judged only on a session the caller may hide: any other gets the not-found below, its state unsaid.
      const refusal = await prioritySessionHideRefusal(ctx, userId, args.from_session, conv ?? ((await mayHideForViewer(ctx, userId, seen)) ? seen : null), args.action);
      if (refusal) throw new Error(refusal);
    }
    if (!conv) {
      // Not the runner or an owner: a teammate's session on the team board.
      // The row's own stamps are the owner's, so the caller's gesture is a
      // viewer hide (inbox_hides) — out of THEIR board only, the agent untouched.
      if (!seen) {
        throw new Error(
          `No session found for "${args.session}" (you can only manage sessions you run or own)`
        );
      }
      // The reply names the session the way the caller can come back to it:
      // a bare short id shared with another session would send the printed
      // `cast restore <id>` (or the reader) to that other one.
      const seenShortId = await distinctShortRef(ctx, seen);
      if (args.action === "undismiss") {
        const wasHidden = await unhideConversationForViewer(ctx, userId, seen._id);
        return { ok: true as const, short_id: seenShortId, action: args.action, was_hidden: wasHidden, rearmed_schedules: 0, outcome: "viewer_hide" as const };
      }
      if (args.action === "dim") throw new Error(`Session ${seenShortId} is a teammate's: dim the sessions you run or own, or stash it to take it off your board`);
      const hid = await hideConversationForViewer(ctx, userId, seen, args.action === "kill" ? "dismiss" : "stash");
      if (!hid) {
        throw new Error(
          `No session found for "${args.session}" (you can only manage sessions you run or own, or hide a teammate's you can see)`
        );
      }
      return { ok: true as const, short_id: seenShortId, action: args.action, outcome: "viewer_hide" as const, was_hidden: false };
    }
    const shortId = await distinctShortRef(ctx, conv);

    if (args.action === "dim") {
      // A team session's dim is this person's own, like its stash.
      if (await isTeamOwnedConversation(ctx, conv._id, conv)) await recordViewerTriage(ctx, userId, conv._id, { inbox_dimmed_at: Date.now() });
      else await ctx.db.patch(conv._id, { inbox_dimmed_at: Date.now() });
      return { ok: true as const, short_id: shortId, action: args.action, outcome: "none" as const, was_hidden: false };
    }

    if (args.action === "undismiss") {
      // A restore clears the caller's viewer hide too, in case the row was hidden
      // before they became an owner of it.
      await unhideConversationForViewer(ctx, userId, conv._id);
      // And their own triage of a team session.
      if (await isTeamOwnedConversation(ctx, conv._id, conv)) await recordViewerTriage(ctx, userId, conv._id, { inbox_dismissed_at: null, inbox_stashed_at: null, inbox_stash_hidden: null, inbox_dimmed_at: null, inbox_snoozed_until: null });
      if (conv.inbox_dimmed_at) await ctx.db.patch(conv._id, { inbox_dimmed_at: undefined });
      const { wasHidden, rearmed } = await resurfaceHiddenSession(ctx, conv, userId);
      return { ok: true as const, short_id: shortId, action: args.action, was_hidden: wasHidden, rearmed_schedules: rearmed };
    }

    const wasHidden = !!conv.inbox_dismissed_at;
    // A team session's stash is this person's own; a kill ends it for everyone.
    if (args.action !== "kill" && await isTeamOwnedConversation(ctx, conv._id, conv)) {
      await recordViewerTriage(ctx, userId, conv._id, { inbox_stashed_at: Date.now(), inbox_stash_hidden: true });
      return { ok: true as const, short_id: shortId, action: args.action, outcome: "none" as const, was_hidden: wasHidden, teardown_enqueued: false, canceled_schedules: 0, canceled_messages: 0, cascaded_children: 0 };
    }
    // Every stash writes inbox_stash_hidden: the stash survives machine wakes.
    // A kill of a team session is killed for everyone (inbox_killed_at).
    const teamKill = args.action === "kill" && await isTeamOwnedConversation(ctx, conv._id, conv);
    const patch =
      args.action === "kill"
        ? { inbox_dismissed_at: Date.now(), ...(teamKill && !conv.inbox_killed_at ? { inbox_killed_at: Date.now() } : {}) }
        : { inbox_stashed_at: Date.now(), inbox_stash_hidden: true as const };
    await ctx.db.patch(conv._id, patch);
    // `conv` is the pre-patch row — applyHideTransition gates on the transition.
    // The nested group (Task subagents + agent-team teammates) comes down with
    // the card via its built-in cascade — see cascadeHideToNestedChildren.
    // `cast kill` is an EXPLICIT kill gesture, so it forces teardown even on an
    // already-dismissed session (whose worker a daemon bug may have revived) —
    // a re-asserted quiet dismiss still doesn't.
    const caller = args.from_session ? await findConversationByAnyRefWhere(ctx, args.from_session, (c) => c.user_id?.toString() === userId.toString()) : null;
    const by = args.run_id ? { run_id: args.run_id } : { user_id: userId, ...(caller ? { session: caller.short_id ?? String(caller._id).slice(0, 7) } : {}) };
    const { action: outcome, canceledSchedules, canceledMessages, cascaded, teardownEnqueued } =
      await applyHideTransition(ctx, conv, patch, { forceKill: args.action === "kill", cause: `cli:${args.action}`, by, spare: args.run_id ? await outlivesStation(ctx, conv) : undefined });
    return {
      ok: true as const,
      short_id: shortId,
      action: args.action,
      outcome,
      was_hidden: wasHidden,
      teardown_enqueued: teardownEnqueued,
      canceled_schedules: canceledSchedules,
      canceled_messages: canceledMessages,
      cascaded_children: cascaded,
    };
  },
});

// Statuses of a live agent that is doing something or asking: retiring it would cut that off.
const RETIRE_BUSY_STATUSES = new Set(["working", "thinking", "compacting", "starting", "waiting", "permission_blocked"]);

/**
 * Why a session must not be retired now, or null when nothing would be lost. The run read the session settled and
 * found no other work of its own, but that read is old by the time it asks, and it only sees the inbox row. A kill
 * also cancels every trigger bound to the session, drops its queued messages and tears down its nested children.
 * `askingRun` is the run retiring it at its own end, still running as it asks: any other live run keeps the session.
 */
export async function retireRefusal(ctx: { db: any }, conv: any, expectedMessageCount: number, now: number, askingRun?: Id<"workflow_runs">): Promise<string | null> {
  if (conv.inbox_killed_at) return "it is already stopped";
  // A pin is a person keeping it in their inbox: theirs to end, not the run's.
  if (conv.inbox_pinned_at) return "a person pinned it";
  if ((conv.message_count ?? 0) !== expectedMessageCount) return `it has moved since the run read it (${expectedMessageCount} messages then, ${conv.message_count ?? 0} now)`;
  const liveAgent = async (id: Id<"conversations">) => (await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", id)).collect())
    .filter((m: any) => now - (m.last_heartbeat ?? 0) < HEARTBEAT_ALIVE_MS);
  const held = await queuedOrArmed(ctx, conv._id);
  if (held) return `${held} for it`;
  if (await usedByAnotherRun(ctx, conv._id, askingRun)) return "another run still uses it";
  if ((await liveAgent(conv._id)).some((m: any) => RETIRE_BUSY_STATUSES.has(m.agent_status ?? ""))) return "it is working";
  // The kill cascades to its nested sessions, live or not, and takes their queued messages and triggers with them.
  const [subs, spawned] = await Promise.all([
    ctx.db.query("conversations").withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", conv._id)).take(200),
    ctx.db.query("conversations").withIndex("by_spawned_by", (q: any) => q.eq("spawned_by_conversation_id", conv._id)).take(200),
  ]);
  for (const child of [...subs, ...spawned]) {
    if (child.inbox_killed_at || nestParentIdOf(child) !== conv._id.toString()) continue;
    const name = child.short_id ?? String(child._id).slice(0, 7);
    if ((await liveAgent(child._id)).length) return `its nested session ${name} is live`;
    const childHeld = await queuedOrArmed(ctx, child._id);
    if (childHeld) return `${childHeld} for its nested session ${name}`;
  }
  return null;
}

/** Whether a live run beside `askingRun` was started by this session or carries its change: it sends its findings, gates and end here. */
async function usedByAnotherRun(ctx: { db: any }, id: Id<"conversations">, askingRun?: Id<"workflow_runs">): Promise<boolean> {
  for (const [index, field] of [["by_spawner_status", "spawner_conversation_id"], ["by_subject_status", "subject_conversation_id"]]) {
    for (const status of LIVE_RUN_STATUSES) {
      // Two at most: one of them may be the run that asks.
      const runs = await ctx.db.query("workflow_runs").withIndex(index, (q: any) => q.eq(field, id).eq("status", status)).take(2);
      if (runs.some((r: any) => r._id !== askingRun)) return true;
    }
  }
  return false;
}

/** What a kill of this conversation would drop: a message not delivered yet, or an armed trigger. */
async function queuedOrArmed(ctx: { db: any }, id: Id<"conversations">): Promise<string | null> {
  for (const status of ["pending", "injected", "held"]) {
    const queued = await ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", id).eq("status", status)).first();
    if (queued) return "a message delivery is outstanding";
  }
  return (await liveTasksOf(ctx, id)).length ? "a trigger is armed" : null;
}

// A flow run retires the session its change came from once that change is live (flows.md FL4): the same kill as
// `cast kill`, but only when retireRefusal finds nothing it would cut off. A refusal kills nothing and says why; the
// run then tells the session it is over instead.
export const cliRetireSession = mutation({
  args: {
    session: v.string(),
    // The transcript length the run read the session settled at: any later message means it moved since.
    expected_message_count: v.number(),
    // The run that asks, at its end. A CLI from before this names none, so its own run reads as another and the session stays.
    run_id: v.optional(v.id("workflow_runs")),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "cli:retire");
    const userId = args.api_token ? await getAuthenticatedUserId(ctx, args.api_token) : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const conv = await findConversationByAnyRefWhere(ctx, args.session, (c) =>
      c.user_id?.toString() === userId.toString() || c.owner_user_id?.toString() === userId.toString()
    );
    if (!conv) throw new Error(`No session found for "${args.session}" (you can only retire sessions you run or own)`);
    const shortId = conv.short_id ?? conv._id.toString().slice(0, 7);
    const reason = await retireRefusal(ctx, conv, args.expected_message_count, Date.now(), args.run_id);
    if (reason) return { retired: false as const, short_id: shortId, reason };
    const patch = { inbox_dismissed_at: Date.now() };
    await ctx.db.patch(conv._id, patch);
    await applyHideTransition(ctx, conv, patch, { forceKill: true, cause: "cli:retire", by: { user_id: userId } });
    return { retired: true as const, short_id: shortId };
  },
});

/**
 * Resolve a session the caller may command, for the CLI's session-scoped verbs
 * (`cast resume`, `cast restart`). Accepts any ref the user can type — short
 * id, conversation id, agent session id. Access is the runner or the
 * second-party owner, the same rule as cliSetSessionVisibility and killSession.
 * `verb` only shapes the error, which quotes back what the user actually typed.
 */
async function resolveCommandableSession(
  ctx: MutationCtx,
  userId: Id<"users">,
  session: string,
  verb: string,
): Promise<Doc<"conversations">> {
  // The runner or the primary owner; on a team session, any member of it.
  const conv = await findConversationByAnyRefWhere(ctx, session, async (c) =>
    c.user_id?.toString() === userId.toString() ||
    c.owner_user_id?.toString() === userId.toString() ||
    (await isTeamOwnedConversation(ctx, c._id, c) && await isSessionOwner(ctx, c._id, userId))
  );
  if (!conv) {
    throw new Error(
      `No session found for "${session}" (you can only ${verb} sessions you run or own)`
    );
  }
  if (!conv.session_id) {
    const shortId = conv.short_id ?? conv._id.toString().slice(0, 7);
    throw new Error(`Session ${shortId} has no agent transcript yet — nothing to ${verb}`);
  }
  return conv;
}

/**
 * What the CLI needs to follow a resume/restart to its pane: the agent's
 * session_id (which the daemon stamps on the pane as @codecast_session_id) and
 * the device that will host it, so `--tmux` can tell "coming up here" apart
 * from "coming up on another machine, don't wait for it".
 */
function sessionCommandResult(conv: Doc<"conversations">) {
  return {
    ok: true as const,
    short_id: conv.short_id ?? conv._id.toString().slice(0, 7),
    title: conv.title ?? null,
    session_id: conv.session_id!,
    conversation_id: conv._id,
    agent_type: fromConvexAgentType(conv.agent_type),
    project_path: conv.project_path ?? conv.git_root ?? null,
    device_id: (conv as any).owner_device_id ?? null,
  };
}

// Agent-facing resume (cast resume <session> --tmux via /cli/sessions/resume) —
// the same backend as the web's Resume button. Asks the session's daemon to
// bring the agent up in a managed pane, WITHOUT killing anything: a session
// already alive keeps its pane and its running turn (the daemon reuses a
// healthy pane, see enqueueResumeSession), so this is safe to call on a live
// session just to find out where it lives.
//
// That is the whole difference from cliRestartSession below, and it is why
// `--tmux` belongs here: attaching to a session should never cost you the turn
// it was in the middle of.
export const cliResumeSession = mutation({
  args: {
    session: v.string(),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const conv = await resolveCommandableSession(ctx, userId, args.session, "resume");
    // A pane nobody can see is the same problem here as on restart: the card
    // comes back to the inbox before its agent does.
    const { wasHidden, rearmed } = await resurfaceHiddenSession(ctx, conv, userId);
    const { deduplicated, command_id } = await enqueueResumeSession(ctx, conv);
    // Re-queue stranded messages so the resume actually delivers them — the
    // same reason users.resumeSession does it.
    await resetConversationPendingMessages(ctx, conv._id);

    return {
      ...sessionCommandResult(conv),
      deduplicated,
      command_id,
      was_hidden: wasHidden,
      rearmed_schedules: rearmed,
    };
  },
});

// Agent-facing hibernate (cast hibernate <session> via /cli/sessions/hibernate).
// Asks the session's daemon to park the pane now, without waiting for the fleet
// cap to pick it: same teardown, same wake. The card is left exactly where it
// is — parking a session is not a reason to pull a hidden one back into the
// inbox, which is the one thing this does that cliResumeSession does not.
export const cliHibernateSession = mutation({
  args: {
    session: v.string(),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const conv = await resolveCommandableSession(ctx, userId, args.session, "hibernate");
    const { deduplicated, command_id } = await enqueueHibernateSession(ctx, conv);

    return {
      ...sessionCommandResult(conv),
      deduplicated,
      command_id,
    };
  },
});

// Agent-facing restart (cast restart <session> via /cli/sessions/restart) — the
// pair to `cast kill <session>`, and the same backend as the web header's
// "Restart session": kill the agent, then resume it through the daemon's resume
// ladder (resume the local transcript → repair from the server copy →
// reconstitute → start fresh). `repair: true` is the web's escalation rung, which
// forces the rebuild from the server copy even when a plain resume would appear
// to succeed — for a stale or corrupt local transcript.
//
// Unlike cliResumeSession this DISCARDS the running agent, so it is the wrong
// verb for merely attaching to a session.
export const cliRestartSession = mutation({
  args: {
    session: v.string(),
    repair: v.optional(v.boolean()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "cli:restart");
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const conv = await resolveCommandableSession(ctx, userId, args.session, "restart");
    const { wasHidden, rearmed } = await resurfaceHiddenSession(ctx, conv, userId);
    const { deduplicated } = await enqueueKillAndResume(ctx, conv.user_id, conv, {
      explicitRestart: true, forceReconstitute: !!args.repair,
    });

    return {
      ...sessionCommandResult(conv),
      repaired: !!args.repair,
      deduplicated: !!deduplicated,
      was_hidden: wasHidden,
      rearmed_schedules: rearmed,
    };
  },
});

// Agent-facing rename (cast rename via /cli/sessions/rename). Stamps the same
// title_is_custom flag as the web Rename control, so the auto-titlers
// (titleGeneration, idleSummary, cleanup) never overwrite it. Access: anyone
// with owner-or-team visibility (checkConversationAccess) — a title is shared
// metadata like a message, so the bar matches `cast send`, not run-or-own.
// Share-link viewers ("shared") stay read-only.
export const cliRenameSession = mutation({
  args: {
    session: v.string(),
    title: v.string(),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const title = args.title.trim();
    if (!title) throw new Error("Title cannot be empty");

    const conv = await findConversationByAnyRefWhere(ctx, args.session, async (c) => {
      const access = await checkConversationAccess(ctx, userId, c);
      return access === "owner" || access === "team";
    }, callerFirst(userId));
    if (!conv) {
      throw new Error(
        `No session found for "${args.session}" (you can rename your own sessions and sessions shared with your team)`
      );
    }
    // The name the session reads back for itself, so it never hands a twin's short id on (ct-86756).
    const shortId = await distinctShortRef(ctx, conv);
    const previous = conv.title ?? null;
    await ctx.db.patch(conv._id, { title, title_is_custom: true });
    return { ok: true as const, short_id: shortId, title, previous_title: previous };
  },
});

// The pinned thread state (cast state via /cli/sessions/state). The agent writes
// its own standing "where does this stand?" line here and rewrites it as the
// work moves; the human reads it pinned above the composer and truncated on the
// inbox card, instead of reading back through the thread.
//
// Empty text is a CLEAR, so `cast state ""` and `cast state clear` land on the
// same path. We stamp message_count alongside the text because that gap — not
// the clock — is what tells the reader how far the thread has moved since the
// agent last vouched for this (see shared/contracts/threadState).
// The CLI writes it over /cli/sessions/state/set; the web's clear control goes
// through the store's generic patchConversation rail instead, so the panel
// disappears on click without waiting for a round-trip.
// Access: the runner or the second-party owner — same rule as cliRenameSession.
/** A station's json result as sent: kept only when it parses and fits. */
function threadStateResultOf(result: string | undefined): string | null {
  const text = result?.trim();
  if (!text || text.length > THREAD_STATE_RESULT_MAX_CHARS) return null;
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  return text;
}

export const setThreadState = mutation({
  args: {
    session: v.string(),
    text: v.optional(v.string()),
    // "working" | "blocked" | "done" (loose spellings accepted). Absent on
    // writes from older CLIs — those default to "working", the overwhelmingly
    // common truth for a state written mid-session.
    status: v.optional(v.string()),
    result: v.optional(v.string()),
    // `cast state --serves pri-N`: a hint the priorities pass reads, never a link. An older CLI's "pri-N/sK" is taken as pri-N.
    serves: v.optional(v.string()),
    // `cast state --status dormant --on <ref>`: what the session waits on
    // (lib/waitingOn.ts). A pin without it clears the wait.
    on: v.optional(v.string()),
    // With `--on @person`: the question to ask them (`--ask`) and its choices
    // (`-o`, none for a free answer). It goes to them as a decide card, whose
    // answer wakes the session (lib/personWait.ts).
    ask: v.optional(v.string()),
    options: v.optional(v.array(v.object({ label: v.string(), description: v.optional(v.string()) }))),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const serves = args.serves === undefined ? undefined : parseServesHint(args.serves);
    if (serves === null) throw new Error(`"${args.serves}" is not a priority (pri-N, like pri-3)`);

    const conv = await findConversationByAnyRefWhere(ctx, args.session, (c) =>
      c.user_id?.toString() === userId.toString() ||
      c.owner_user_id?.toString() === userId.toString()
    );
    if (!conv) {
      throw new Error(
        `No session found for "${args.session}" (you can only set state on sessions you run or own)`
      );
    }

    // The name the session reads back for itself, so it never hands a twin's short id on (ct-86756).
    const shortId = await distinctShortRef(ctx, conv);
    const previous = conv.thread_state ?? null;
    const text = normalizeThreadState(args.text ?? "");

    if (!text) {
      if (args.on !== undefined) throw new Error("--on goes with a dormant pin: cast state --status dormant --on <ref> \"<text>\"");
      await ctx.db.patch(conv._id, clearedThreadStateFields());
      await writeWaitingOn(ctx, conv, null);
      await scheduleLiveActivityRefresh(ctx, conv.user_id, {});
      return { ok: true as const, short_id: shortId, cleared: true as const, state: null, previous_state: previous };
    }

    const status = parseThreadStateStatus(args.status) ?? "working";
    if (args.on !== undefined && status !== "dormant") throw new Error(`--on names what a dormant session waits on: use --status dormant, not ${status}`);
    // Resolved before anything is written, so a refused ref leaves the pin as it was.
    if (args.ask !== undefined && args.on === undefined) throw new Error("--ask goes with a wait on a person: --on @handle --ask \"<question>\"");
    const ask = args.ask !== undefined ? { question: args.ask, options: args.options ?? [] } : undefined;
    const waitingOn = args.on !== undefined ? await resolveWaitingOn(ctx, userId, conv, args.on, ask) : null;
    // Only the session's runner speaks for what it serves: a co-owner's pin names nothing.
    const runner = String(conv.user_id) === String(userId);
    const { at, resurfaced } = await performSetThreadState(ctx, conv, text, status, threadStateResultOf(args.result), runner ? serves : undefined, waitingOn);
    return {
      ok: true as const, short_id: shortId, cleared: false as const, state: text, status, previous_state: previous, at, resurfaced,
      // Still stashed after this pin: the agent is told it runs out of sight (cast state).
      ...((await stashedAtWithRide(ctx, conv)) && !resurfaced && !conv.inbox_killed_at ? { stashed: true } : {}),
      ...(waitingOn ? { waiting_on: waitingOn } : {}),
      // A person's wait: the card that went to them (`cast decide` short id).
      ...(waitingOn?.decision_id ? { asked: { short_id: ((await ctx.db.get(waitingOn.decision_id)) as Doc<"session_decisions"> | null)?.short_id ?? null, person: waitingOn.ref } } : {}),
    };
  },
});

// Read side of the same field (cast state / cast state show <session>). Same
// access rule as the write: a session you run or own.
export const getThreadState = query({
  args: {
    session: v.string(),
    // Background probes (the stale-state reminder, the scheduler's filing
    // read) ask about a session that may not have synced yet: answer null
    // instead of throwing, so an expected miss is not logged as an error.
    if_exists: v.optional(v.boolean()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    // Read access is the conversation's own (canAccessConversation): a
    // session you run or own, or a teammate's team-visible one. A Head of
    // People reads the standing session of a lead that reports to someone
    // else this way (org-staffing.md S29); the write above stays run-or-own.
    const conv = await resolveConversationRefRanked(ctx, args.session, userId, (c) => canAccessConversation(ctx, userId, c as any));
    if (!conv || !(await canAccessConversation(ctx, userId, conv as any))) {
      if (args.if_exists) return null;
      throw new Error(
        `No session found for "${args.session}" (you can only read state on sessions you run, own or can see in your team)`
      );
    }
    return {
      ok: true as const,
      short_id: conv.short_id ?? conv._id.toString().slice(0, 7),
      title: conv.title ?? null,
      state: conv.thread_state ?? null,
      status: conv.thread_state_status ?? null,
      result: conv.thread_state_result ?? null,
      // When the pin was written, or, once a person's message took it down,
      // when the report still standing was: a run reads a report as its hand's
      // answer only when it is newer than the one it sent the hand back with.
      at: conv.thread_state_at ?? (conv.thread_state_result ? conv.thread_state_result_at : undefined) ?? null,
      msg_count_at_write: conv.thread_state_msg_count ?? null,
      message_count: conv.message_count ?? 0,
      // The session's filing, for the daemon's trigger scheduler: a machine
      // wake into a stashed session tells the agent nobody is watching (see
      // taskScheduler's inject preamble). "stashed" | "killed" | null.
      visibility: conv.inbox_killed_at ? ("killed" as const)
        : (await stashedAtWithRide(ctx, conv)) ? ("stashed" as const)
        : null,
    };
  },
});

// ── the browser pane an agent offers ────────────────────────────────────────
//
// `cast browser pane <url>` stamps ONE offer on the session; the viewer grows a
// chip beside the title and the reader opens it beside the conversation. The
// agent never opens anything: the web app refuses machine-initiated moves of
// what a reader is looking at (web store/viewNav.ts), and a pane that opened
// itself would be that same intrusion wearing another hat.
//
// The URL is normalized again here rather than trusted from the CLI, because
// what this field holds ends up in an iframe src: an old or hand-rolled client
// must not be able to store `javascript:` for the browser to load.
export const offerBrowserPane = mutation({
  args: {
    session: v.string(),
    url: v.string(),
    title: v.optional(v.string()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const url = normalizePaneUrl(args.url);
    if (!url) throw new Error(`"${args.url}" is not a web address a pane can load`);

    const conv = await findConversationByAnyRefWhere(ctx, args.session, (c) =>
      c.user_id?.toString() === userId.toString() ||
      c.owner_user_id?.toString() === userId.toString()
    );
    if (!conv) {
      throw new Error(
        `No session found for "${args.session}" (you can only offer a pane in sessions you run or own)`
      );
    }

    const title = args.title?.trim().slice(0, 120) || undefined;
    await ctx.db.patch(conv._id, {
      browser_pane_offer: { url, offered_at: Date.now(), ...(title ? { title } : {}) },
    });
    return {
      ok: true as const,
      short_id: conv.short_id ?? conv._id.toString().slice(0, 7),
      url,
      ...(title ? { title } : {}),
    };
  },
});

// The reader acted on the chip. Opening and dismissing write the same stamp on
// purpose: from the offer's point of view both mean "handled", and the only
// thing the field has to do is keep the chip from coming back here and on every
// other device.
//
// `at` is the client's clock rather than the server's, and that is deliberate:
// the web writes the same value optimistically, and the local-first field lock
// retires only when the server's echo matches what the client wrote (see the
// engine's fieldEchoesPending). A server-chosen timestamp would differ by
// milliseconds and hold the lock open.
export async function stampBrowserPaneOfferHandled(
  ctx: { db: any },
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  at: number,
): Promise<{ changed: boolean }> {
  const conv = await ctx.db.get(conversationId);
  if (!conv) throw new Error("Conversation not found");
  if (!(await canOwnerOrTeamAccess(ctx as any, userId, conv))) {
    throw new Error("Unauthorized: can only act on conversations you can see");
  }
  const offer = conv.browser_pane_offer;
  // Nothing to do twice: a second click (two windows, a re-render) must not
  // move the stamp and make a handled offer look freshly handled.
  if (!offer || offer.opened_at) return { changed: false };
  await ctx.db.patch(conv._id, { browser_pane_offer: { ...offer, opened_at: at } });
  return { changed: true };
}

// Bulk-dismiss the caller's sessions whose last activity (updated_at) is older
// than `older_than_days` (default 30). Clears the accumulated working set without
// deleting anything — dismissed rows stay searchable and accessible. FIRE-ONCE:
// the heavy work is handed to a self-draining background job, NOT looped from the
// client. A client-side loop of dozens of write-mutations is fragile on a
// saturation-prone deployment (one flaky call surfaced a scary error toast); a
// single scheduled drainer can't fail the user's click and drains durably on the
// server's own clock. The client has already dismissed locally (optimistic), so
// this only needs to make it stick server-side / cross-device.
export const dismissStaleInboxSessions = mutation({
  args: {
    older_than_days: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const cutoff = Date.now() - (args.older_than_days ?? 30) * 24 * 60 * 60 * 1000;
    await ctx.scheduler.runAfter(0, internal.conversations.drainStaleDismiss, {
      userId,
      cutoff,
      cursor: null,
      attempt: 0,
    });
    return { scheduled: true };
  },
});

// Self-draining background dismiss. Dismisses one bounded page of the caller's
// >cutoff-old sessions (skipping pinned + already-dismissed) and reschedules
// itself with the next cursor until the whole backlog is cleared. Range-scans
// only the OLD region (by_user_updated, lt cutoff). EVERYTHING stale but pinned
// is dismissed — including subagents/orphans, because a dismissed parent promotes
// its old subagent children to the top level and they'd refill the inbox. A
// thrown page (transient backend hiccup) rolls back untouched and retries the
// SAME cursor with backoff up to a cap; work is idempotent (dismissed rows are
// skipped), so retries never double-count and a give-up only loses cross-device
// completeness, never the local clear the user already saw.
export const drainStaleDismiss = internalMutation({
  args: {
    userId: v.id("users"),
    cutoff: v.number(),
    cursor: v.union(v.string(), v.null()),
    attempt: v.number(),
  },
  handler: async (ctx, args) => {
    noteWriteCause(ctx, "cron:drainStaleDismiss");
    const now = Date.now();
    try {
      const result = await ctx.db
        .query("conversations")
        .withIndex("by_user_updated", (q) =>
          q.eq("user_id", args.userId).lt("updated_at", args.cutoff)
        )
        .paginate({ cursor: args.cursor, numItems: 100 });

      for (const conv of result.page) {
        if (conv.inbox_dismissed_at) continue;
        if (conv.inbox_pinned_at || conv.inbox_snoozed_until) continue;
        // A team session is cleared for this person only (lib/viewerTriage).
        if (await isTeamOwnedConversation(ctx, conv._id, conv)) { await recordViewerTriage(ctx, args.userId, conv._id, { inbox_dismissed_at: now }); continue; }
        await ctx.db.patch(conv._id, { inbox_dismissed_at: now });
      }

      if (!result.isDone) {
        await ctx.scheduler.runAfter(150, internal.conversations.drainStaleDismiss, {
          userId: args.userId,
          cutoff: args.cutoff,
          cursor: result.continueCursor,
          attempt: 0,
        });
      }
    } catch {
      const attempt = args.attempt + 1;
      if (attempt <= 6) {
        await ctx.scheduler.runAfter(2000 * attempt, internal.conversations.drainStaleDismiss, {
          userId: args.userId,
          cutoff: args.cutoff,
          cursor: args.cursor,
          attempt,
        });
      }
    }
  },
});

const PATCHABLE_FIELDS = new Set<string>(PATCHABLE_CONVERSATION_FIELDS);

export const patchConversation = mutation({
  args: {
    id: v.id("conversations"),
    fields: v.any(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const conv = await ctx.db.get(args.id);
    if (!conv || conv.user_id !== userId) throw new Error("Not found");

    const patch: Record<string, any> = {};
    for (const [key, value] of Object.entries(args.fields as Record<string, any>)) {
      if (!PATCHABLE_FIELDS.has(key)) continue;
      patch[key] = value === null ? undefined : value;
    }
    Object.assign(patch, normalizeCharacterFields(patch));
    if (await pinCapExceeded(ctx, userId, conv, patch)) throw new Error(PIN_CAP_ERROR);
    if (Object.keys(patch).length > 0) {
      await ctx.db.patch(args.id, patch);
    }
  },
});

// Repairs conversations whose updated_at was wrongly bumped to Date.now() by
// addMessages during a sync_mode=all historical backfill (months-old JSONLs
// re-uploaded with current timestamps, polluting the inbox active panel).
//
// For each conversation owned by the caller, looks up the actual latest
// message timestamp. If updated_at is more than 1 hour ahead of that real
// timestamp, rewinds it to the real timestamp. Additionally, if the real
// last message is older than 7 days and the session isn't already dismissed,
// sets inbox_dismissed_at=now so historical sessions stop appearing in the
// active panel.
//
// Paginated by user — caller passes cursor until isDone=true.
export const healHistoricalUpdatedAt = mutation({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
    dismiss_older_than_days: v.optional(v.number()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!authUserId) throw new Error("Authentication required");

    const batchSize = args.limit ?? 100;
    const dismissCutoffMs = (args.dismiss_older_than_days ?? 7) * 24 * 60 * 60 * 1000;
    const now = Date.now();

    const result = await ctx.db
      .query("conversations")
      .withIndex("by_user_id", (q) => q.eq("user_id", authUserId))
      .paginate({ cursor: args.cursor ?? null, numItems: batchSize });

    let rewound = 0;
    let dismissed = 0;
    for (const conv of result.page) {
      const lastMsg = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q) =>
          q.eq("conversation_id", conv._id)
        )
        .order("desc")
        .first();

      const realLastTs = lastMsg?.timestamp ?? conv.started_at;
      const patch: Record<string, unknown> = {};

      if (conv.updated_at > realLastTs + 60 * 60 * 1000) {
        patch.updated_at = realLastTs;
        rewound++;
      }

      if (
        !conv.inbox_dismissed_at &&
        now - realLastTs > dismissCutoffMs
      ) {
        patch.inbox_dismissed_at = now;
        dismissed++;
      }

      if (Object.keys(patch).length > 0) {
        await ctx.db.patch(conv._id, patch);
      }
    }

    return {
      rewound,
      dismissed,
      scanned: result.page.length,
      cursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

export const reconfigureSession = mutation({
  args: {
    conversation_id: v.id("conversations"),
    agent_type: v.optional(v.union(
      v.literal("claude_code"),
      v.literal("codex"),
      v.literal("cursor"),
      v.literal("gemini"),
      v.literal("opencode"),
      v.literal("pi"),
      v.literal("grok"),
      v.literal("muse"),
      v.literal("antigravity"),
    )),
    project_path: v.optional(v.string()),
    git_root: v.optional(v.string()),
    isolated: v.optional(v.boolean()),
    // The machine picked on the new-session page. Routing honours it while it's
    // online and otherwise falls back, so ownership follows the resolved route
    // (stamped by enqueueStartSession) rather than the request. Naming a
    // NON-cloud device for a row parked on the cloud host UN-PARKS it; naming
    // the host itself re-decides the placement for the (new) folder: a folder
    // the host already holds starts there plainly, anything else re-parks.
    target_device_id: v.optional(v.string()),
    // "Run in the cloud" for a (blank) existing row: park it on this host
    // (cloudPlacement.parkOnCloudHost). Runner-only — co-owners are refused.
    cloud_device_id: v.optional(v.string()),
    // With cloud_device_id: the workspace the park should prepare (absent =
    // the row's own stamp, else isolated).
    cloud_workspace: v.optional(cloudWorkspaceValidator),
    // With cloud_device_id: what the worktree starts from (absent = the row's
    // own stamp, else checkout). A change re-parks like a folder change.
    cloud_start_from: v.optional(cloudStartFromArg),
    // Launch model/effort for the (blank) session — option keys from the
    // shared contract. "default" clears the stamp and omits the flag. Launch
    // flags leave no transcript echo, so the stamp here is the only record
    // until the first assistant turn confirms.
    model: v.optional(v.string()),
    effort: v.optional(v.string()),
    // A parked create can land with an earlier stable-context selection than
    // the still-local stub. Rekey reconciliation relaunches the blank session
    // through this mutation with the latest values before its first message.
    stable_mode: v.optional(v.string()),
    stable_exclude: v.optional(v.array(v.string())),
    // The new-session picker's Claude provider profile (null = the default
    // account). With one, `model` is the profile's own model id.
    claude_profile: v.optional(v.union(v.string(), v.null())),
    // The same for a Codex session's profile (null = the machine's own login).
    codex_profile: v.optional(v.union(v.string(), v.null())),
    // And an OpenCode session's (null = the machine's own setup).
    opencode_profile: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || (conv.user_id !== userId && !(await isSessionOwner(ctx, conv._id, userId)))) throw new Error("Not found");
    // A hosted conversation has no machine, folder or local agent to pick.
    const hostedRefusal = agentTypeChangeRefusal(conv.agent_type, "claude_code");
    if (hostedRefusal) throw new Error(hostedRefusal);
    if ((conv.message_count ?? 0) > 0) throw new Error("Cannot reconfigure session with messages");
    const pinRefusal = args.agent_type ? fixedPinRefusal(conv, fromConvexAgentType(args.agent_type)) : null;
    if (pinRefusal) throw new Error(pinRefusal);
    // What the row said BEFORE this call's patch — the placed-row rule below
    // compares the requested folder against it.
    const priorProjectPath = conv.project_path;
    // The provider profile is the runner's credential choice, like the cloud move below.
    const pickedProfileAgents = [["Claude", args.claude_profile], ["Codex", args.codex_profile], ["OpenCode", args.opencode_profile]].filter(([, p]) => p !== undefined).map(([name]) => name as string);
    if (pickedProfileAgents.length > 0 && userId !== conv.user_id) {
      throw new Error(`Only the session's runner can pick its ${orList(pickedProfileAgents)} profile`);
    }
    if (args.cloud_device_id) {
      if (userId !== conv.user_id) throw new Error("Only the session's runner can move it to the cloud");
      await resolveCloudDevice(ctx, conv.user_id, args.cloud_device_id, conv);
    }
    // Re-pointing a parked row is the runner's call, like parking it: a
    // co-owner may pick a model on a preparing row but not cancel or move
    // the runner's placement.
    if (conv.cloud_placement === "pending" && args.target_device_id && userId !== conv.user_id) {
      throw new Error("Only the session's runner can move it off the cloud");
    }
    const namedMachine = args.cloud_device_id ?? args.target_device_id;
    if (namedMachine) await requirePlaceable(ctx, conv, namedMachine);
    // Un-park: a row parked on the cloud host pointed back at a laptop. The
    // placement is cancelled (a late `cast cloud start` is fenced by the
    // token and removes the worktree it acquired), the live cloud_spawn is
    // superseded, and the normal start below sees a non-pending row.
    //
    // The same row pointed at the HOST again (the web sends target_device_id
    // for a folder the shared predicate calls native, cloud_device_id
    // otherwise) is re-decided below once the folder is known: native →
    // un-park to the host (a plain start there), else → re-park.
    let unpark = false;
    let hostTarget: any = null;
    const patch: Record<string, any> = { updated_at: Date.now() };
    if (!args.cloud_device_id && conv.cloud_placement === "pending" && args.target_device_id) {
      const target = await ctx.db
        .query("devices")
        .withIndex("by_user_device", (q: any) => q.eq("user_id", conv.user_id).eq("device_id", args.target_device_id))
        .first();
      const unparkFields = await unparkForMove(ctx, conv, target);
      unpark = Object.keys(unparkFields).length > 0;
      if (unpark) Object.assign(patch, unparkFields, { owner_device_id: undefined, session_error: undefined });
      else if (target && target.device_id === conv.owner_device_id) hostTarget = target;
    }
    if (args.agent_type) patch.agent_type = args.agent_type;
    // An agent flip invalidates the previous agent's model/effort stamps
    // (claude-opus on a codex session is nonsense; effort scales differ too).
    // An explicit model/effort in the same call re-stamps below.
    if (args.agent_type && args.agent_type !== conv.agent_type) {
      patch.model = undefined;
      patch.effort = undefined;
    }
    if (args.model !== undefined) patch.model_from_default = undefined; // a pick by hand
    const reconfAgent = args.agent_type || conv.agent_type || "claude_code";
    const launchCfg = AGENT_MODEL_CONFIG[modelAgentKey(reconfAgent)];
    // A profile pick (or leaving one) carries its own model: the provider's id, checked against the machine below.
    const profilePick = profileReconfigure(reconfAgent, args);
    Object.assign(patch, profilePick?.patch);
    if (profilePick && conv.cc_pin_fixed === true && (args.claude_profile ?? undefined) !== conv.claude_profile) patch.cc_pin_fixed = false; // a person moving a trigger's run to another profile releases it (false, as a switch does)
    const launchModelOpt = args.model && !profilePick?.providerModel ? findModelOption(reconfAgent, args.model) : undefined;
    if (args.model !== undefined && !profilePick?.providerModel) {
      if (!launchModelOpt) throw new Error(`Unknown model: ${args.model}`);
      Object.assign(patch, claudeProfileModelPatch(profilePick ? {} : conv, reconfAgent, args.model));
      patch.model = launchModelOpt.cliAlias
        ? (modelAgentKey(reconfAgent) === "claude" ? `claude-${launchModelOpt.key}` : launchModelOpt.key)
        : undefined;
    }
    if (args.effort !== undefined) {
      // "default" clears the pin: no stamp, no --effort flag — the agent's own
      // saved default wins (mirrors model "default").
      if (args.effort === "default") {
        patch.effort = undefined;
      } else {
        if (!launchCfg?.efforts.includes(args.effort)) throw new Error(`Unknown effort: ${args.effort}`);
        patch.effort = args.effort;
      }
    }
    if (args.project_path !== undefined) {
      patch.project_path = args.project_path;
      patch.git_root = args.git_root ?? args.project_path;
      const { teamId, isPrivate, autoShared } = resolveTeamForPath(await sharingRulesFor(ctx, conv), args.project_path, undefined);
      if (teamId) patch.team_id = teamId;
      patch.is_private = isPrivate;
      patch.auto_shared = autoShared || undefined;
    }

    // A pending row re-pointed at its host: with the folder it will have
    // AFTER this patch, does the host already hold it? Then the placement is
    // done with (no laptop needs to prepare anything) and the row starts on
    // the host like any native launch. Otherwise it stays parked — re-parked
    // when the folder moved, a no-op while a live cloud_spawn is preparing.
    let unparkToHost = false;
    if (hostTarget) {
      const devices = await ctx.db
        .query("devices")
        .withIndex("by_user_id", (q: any) => q.eq("user_id", conv.user_id))
        .collect();
      const locals = devices.filter((d: any) => !d.is_remote);
      const paths = [patch.git_root ?? conv.git_root, patch.project_path ?? conv.project_path];
      unparkToHost = cloudPlacementFor({ target: hostTarget, locals, paths }) === "native";
      if (unparkToHost) Object.assign(patch, CLOUD_UNPARK_PATCH, { session_error: undefined });
    }

    // A machine that can't start the session's provider profile refuses before the row changes.
    // changesProfile looks only at claude_profile: enough for Codex and OpenCode today, since every daemon reporting either can_launch also reports live_profile. Look at their profile too if that stops holding.
    // A row no machine owns yet (its create still waits in the work queue) is checked on the machine its create named, the one the
    // picker showed (start.targetDeviceId, left unpinned when target_picked was false). Picking a profile pins the queued start to the machine the check ran on,
    // as a create with a profile does, so the queue cannot place it on a machine without the profile. Leaving a profile routes nothing.
    const queuedMachine = conv.start_queue?.start?.targetDeviceId;
    const checkedMachine = args.cloud_device_id ?? args.target_device_id ?? conv.owner_device_id ?? queuedMachine;
    await requireClaudeProfileRestart(ctx, { ...conv, ...patch, owner_device_id: conv.owner_device_id }, checkedMachine, !!profilePick && (args.claude_profile ?? undefined) !== conv.claude_profile);
    await ctx.db.patch(args.conversation_id, patch);
    // A project-path change re-resolves team/privacy; if the access inputs
    // actually moved, advance the comment view head (matrix SRV-02). Guarded
    // because reconfigure runs on every relaunch with unchanged access.
    if (args.project_path !== undefined &&
      (patch.is_private !== conv.is_private ||
        (patch.team_id !== undefined && patch.team_id !== conv.team_id))) {
      await advanceCommentsAccessRevision(ctx, conv);
    }

    if (unparkToHost) await supersedeCloudSpawns(ctx, conv.user_id, args.conversation_id);
    // The folder moved under a park: the cloud_spawn a laptop may already be
    // running was chosen for (and would place) the OLD repo — supersede it and
    // ask again with a fresh token.
    const pathChanged = args.project_path !== undefined && args.project_path !== priorProjectPath;

    // start_session is now idempotent on the daemon: it kills any tmux with the
    // deterministic name `cc-<agent>-<convId-suffix>` and respawns it. One
    // command, last-write-wins, no two-step kill+start race.
    const updated = { ...conv, ...patch };
    const daemonAgentType = fromConvexAgentType(updated.agent_type);
    // Re-derive the launch payload from the (possibly just-patched) stamps so
    // an agent flip alone re-launches with the conversation's chosen model.
    const stampedModelKey = args.model !== undefined
      ? (launchModelOpt?.cliAlias ? launchModelOpt.key : undefined)
      : launchModelKeyOf(reconfAgent, updated.model);
    const launch = {
      conversationId: args.conversation_id,
      agentType: daemonAgentType,
      projectPath: updated.project_path || updated.git_root,
      gitRoot: updated.git_root,
      sessionId: updated.session_id,
      ...(stampedModelKey ? { model: stampedModelKey } : {}),
      ...(updated.effort && launchCfg?.efforts.includes(updated.effort) ? { effort: updated.effort } : {}),
      ...(args.stable_mode ? { stableMode: args.stable_mode } : {}),
      ...(args.stable_exclude?.length ? { stableExclude: args.stable_exclude } : {}),
      callerUserId: userId,
    };
    if (args.cloud_device_id) {
      // A row the host already PLACED (it holds a worktree there): the same
      // folder re-launches as a plain start on the host; another folder would
      // orphan a running worktree, so it is refused rather than re-parked.
      // A shared row holds the main checkout the same way (cloud_checkout_path).
      const holdsCheckout = !!conv.worktree_path || (conv.cloud_workspace === "shared" && !!conv.cloud_checkout_path);
      const placed = holdsCheckout && conv.owner_device_id === args.cloud_device_id && !conv.cloud_placement;
      if (placed) {
        if (args.project_path !== undefined && args.project_path !== priorProjectPath) {
          throw new Error("This session is already placed on the host — start a new session for another folder");
        }
        await enqueueStartSession(ctx, conv.user_id, { ...launch, targetDeviceId: args.cloud_device_id });
        return;
      }
      await parkOnCloudHost(ctx, conv.user_id, updated, args.cloud_device_id, {
        projectPath: updated.project_path,
        gitRoot: updated.git_root,
        force: pathChanged,
        workspace: args.cloud_workspace,
        startFrom: args.cloud_start_from,
      });
      return;
    }
    if (hostTarget && !unparkToHost) {
      await parkOnCloudHost(ctx, conv.user_id, updated, hostTarget.device_id, {
        projectPath: updated.project_path,
        gitRoot: updated.git_root,
        force: pathChanged,
      });
      return;
    }
    await enqueueStartSession(ctx, conv.user_id, {
      ...launch,
      isolated: args.isolated,
      targetDeviceId: args.target_device_id ?? ([args.claude_profile, args.codex_profile, args.opencode_profile].some((p) => typeof p === "string") && conv.start_queue_key !== undefined ? checkedMachine : null),
    });
  },
});

const switchAgentType = v.union(
  v.literal("claude_code"),
  v.literal("codex"),
  v.literal("cursor"),
  v.literal("gemini"),
  v.literal("opencode"),
  v.literal("pi"),
  v.literal("grok"),
  v.literal("muse"),
  v.literal("antigravity"),
);

// Stay on THIS conversation: patch agent/model, drop a transcript divider, and
// (when the live process has to change) kill+reconstitute as the new agent.
// Forking is a different verb — forkFromMessage with target_agent_type.
export const switchSessionAgent = mutation({
  args: {
    conversation_id: v.optional(v.id("conversations")),
    session: v.optional(v.string()),
    agent_type: v.optional(switchAgentType),
    model: v.optional(v.string()),
    effort: v.optional(v.string()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    let conv: Doc<"conversations"> | null = null;
    if (args.conversation_id) {
      conv = await ctx.db.get(args.conversation_id);
      if (conv && conv.user_id !== userId && conv.owner_user_id !== userId) {
        throw new Error("Not authorized");
      }
    } else if (args.session) {
      conv = await resolveCommandableSession(ctx, userId, args.session, "switch");
    } else {
      throw new Error("conversation_id or session required");
    }
    if (!conv) throw new Error("Not found");
    // A hosted conversation never becomes a local agent session.
    const hostedRefusal = agentTypeChangeRefusal(conv.agent_type, "claude_code");
    if (hostedRefusal) throw new Error(hostedRefusal);

    const prevAgent = conv.agent_type || "claude_code";
    const nextAgent = args.agent_type || prevAgent;
    const agentChanged = !!args.agent_type && args.agent_type !== prevAgent;
    const pinRefusal = agentChanged ? fixedPinRefusal(conv, fromConvexAgentType(nextAgent)) : null;
    if (pinRefusal) throw new Error(pinRefusal);
    const retryCodexSwitch = args.agent_type === "codex" && prevAgent === "codex";
    if (!agentChanged && !retryCodexSwitch && args.model === undefined && args.effort === undefined) {
      throw new Error("Nothing to switch");
    }

    // A switch on a session with history is a rebuild of that history as the
    // new agent (the daemon writes the target client's transcript from the
    // server copy). Refuse BEFORE stamping the row when the target cannot be
    // rebuilt — otherwise agent_type names an agent the daemon then fails to
    // launch, and every capability gate downstream (fork, model rail) reads
    // the lie while the old agent quietly resumes.
    const blank = (conv.message_count ?? 0) === 0 && conv.fork_status !== "copying";
    if (agentChanged && !canSessionBecomeAgent(args.agent_type, blank ? 0 : Math.max(1, conv.message_count ?? 0))) {
      const label = AGENT_CLIENTS[fromConvexAgentType(args.agent_type)].displayName;
      throw new Error(`${label} cannot take over an existing session's history; start a new ${label} session instead`);
    }

    const patch: Record<string, any> = { updated_at: Date.now() };
    if (agentChanged) {
      patch.agent_type = args.agent_type;
      patch.model = undefined;
      patch.effort = undefined;
    }
    const launchCfg = AGENT_MODEL_CONFIG[modelAgentKey(nextAgent)];
    const launchModelOpt = args.model ? findModelOption(nextAgent, args.model) : undefined;
    if (args.model !== undefined) {
      patch.model_from_default = undefined; // a pick by hand
      if (args.model !== "default" && !launchModelOpt) throw new Error(`Unknown model: ${args.model}`);
      patch.model = args.model === "default" || !launchModelOpt?.cliAlias
        ? undefined
        : (modelAgentKey(nextAgent) === "claude" ? `claude-${launchModelOpt.key}` : launchModelOpt.key);
    }
    if (args.effort !== undefined) {
      if (args.effort === "default") {
        patch.effort = undefined;
      } else {
        if (!launchCfg?.efforts.includes(args.effort)) throw new Error(`Unknown effort: ${args.effort}`);
        patch.effort = args.effort;
      }
    }

    await ctx.db.patch(conv._id, patch);
    const updated = { ...conv, ...patch } as Doc<"conversations">;
    const midSession = launchCfg?.midSession === true;
    const reconstitutes = !blank && (agentChanged || !midSession);

    if (blank) {
      const daemonAgentType = fromConvexAgentType(nextAgent);
      const stampedModelKey = args.model !== undefined
        ? (launchModelOpt?.cliAlias ? launchModelOpt.key : undefined)
        : undefined;
      await enqueueStartSession(ctx, conv.user_id, {
        conversationId: conv._id,
        agentType: daemonAgentType,
        projectPath: updated.project_path || updated.git_root,
        gitRoot: updated.git_root,
        sessionId: updated.session_id,
        ...(stampedModelKey ? { model: stampedModelKey } : {}),
        ...(updated.effort && launchCfg?.efforts.includes(updated.effort) ? { effort: updated.effort } : {}),
      });
      return { ...sessionCommandResult(updated), switched: true, blank: true, reconstituted: false };
    }

    if (reconstitutes) {
      if (!retryCodexSwitch) {
        const notice = formatAgentSwitchNotice({
          toAgent: nextAgent,
          fromAgent: prevAgent,
          toModel: args.model ?? (agentChanged ? undefined : conv.model),
          fromModel: agentChanged ? conv.model : (args.model !== undefined ? conv.model : undefined),
        });
        await ctx.db.insert("messages", {
          conversation_id: conv._id,
          role: "user",
          content: notice,
          subtype: "agent_switch",
          message_uuid: crypto.randomUUID(),
          timestamp: Date.now(),
          ...navPromptField({ role: "user", content: notice, subtype: "agent_switch" }),
        });
        await ctx.db.patch(conv._id, {
          message_count: (conv.message_count ?? 0) + 1,
          last_message_role: "user",
          updated_at: Date.now(),
        });
      }
      if (!updated.session_id) throw new Error("No session to switch");
      const joined = splitJoinedModelEffort(nextAgent, updated.model);
      await enqueueKillAndResume(ctx, conv.user_id, updated, {
        forceReconstitute: agentChanged || nextAgent === "codex",
        switchAgent: agentChanged || nextAgent === "codex",
        model: args.model ?? (joined ? joined.model : updated.model),
        effort: args.effort ?? updated.effort ?? joined?.effort,
      });
      return { ...sessionCommandResult(updated), switched: true, reconstituted: true };
    }

    // Same-provider live rail: stamp the row, then inject `/model` / `/effort`
    // so the running agent applies it. The slash echo is the divider.
    const liveCommands: string[] = [];
    if (args.model !== undefined) {
      const alias = args.model === "default" ? "default" : launchModelOpt?.cliAlias;
      if (alias) liveCommands.push(`/model ${alias}`);
    }
    if (args.effort !== undefined && args.effort !== "default") {
      liveCommands.push(`/effort ${args.effort}`);
    }
    for (const content of liveCommands) {
      await enqueuePendingMessage(ctx, updated, userId, {
        content,
        client_id: `switch-${crypto.randomUUID()}`,
      });
    }
    return {
      ...sessionCommandResult(updated),
      switched: true,
      reconstituted: false,
      live_commands: liveCommands,
    };
  },
});

/**
 * The daemon's heal for a session recorded before it marked interactive launches: it read the transcript head as
 * one a person runs at a terminal (cli parser detectCliFlags, codexLaunchFlags), so the session gains
 * `--interactive`, the mark lib/messageProvenance needs to read a terminal line as typed. Only on the caller's own
 * conversation, only that mark, and never on a session already marked either way: no other flag is added or removed.
 */
export const markInteractive = mutation({
  args: { api_token: v.string(), conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<{ marked: boolean }> => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Unauthorized");
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation || String(conversation.user_id) !== String(auth.userId)) throw new Error("Only the session's own account marks it interactive");
    const flags = (conversation.cli_flags ?? "").split(/\s+/).filter(Boolean);
    if (flags.includes("--interactive") || flags.includes("--print")) return { marked: false };
    await ctx.db.patch(conversation._id, { cli_flags: [...flags, "--interactive"].join(" ") });
    return { marked: true };
  },
});

/** The daemon found this session in an OpenCode profile's own store (its machine store does not hold it): record the
 *  profile on the row so every server rule and the web see it. Owner's own token and conversation only; never changes a
 *  profile the row already has (opencodeProfileLaunch.ts). */
export const recordOpencodeStoreProfile = mutation({
  args: { api_token: v.string(), conversation_id: v.id("conversations"), opencode_profile: v.string(), opencode_profile_model: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ recorded: boolean; opencode_profile: string }> => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Unauthorized");
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation || String(conversation.user_id) !== String(auth.userId)) throw new Error("Only the session's own account records its profile");
    return await stampOpencodeStoreProfile(ctx, conversation, args.opencode_profile, args.opencode_profile_model);
  },
});

export const linkSessions = mutation({
  args: {
    parent_conversation_id: v.id("conversations"),
    child_conversation_id: v.id("conversations"),
    subagent_description: v.optional(v.string()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    // A row parented to itself is a subagent of nothing: every list that
    // skips children (inbox, team feed, Now) hides it for good.
    if (args.parent_conversation_id === args.child_conversation_id) return;

    const parent = await ctx.db.get(args.parent_conversation_id);
    if (!parent || parent.user_id !== userId) throw new Error("Parent not found");

    const child = await ctx.db.get(args.child_conversation_id);
    if (!child || child.user_id !== userId) throw new Error("Child not found");

    if (child.parent_conversation_id) return;

    await ctx.db.patch(args.child_conversation_id, {
      parent_conversation_id: args.parent_conversation_id,
      is_subagent: true,
      inbox_dismissed_at: Date.now(),
      ...inheritNoMemory(parent),
      ...(args.subagent_description && !child.subagent_description
        ? { subagent_description: args.subagent_description }
        : {}),
    });
  },
});

// Link a VISIBLE child to the session that spawned it (agent-team teammate →
// its lead). Unlike linkSessions this neither marks the child a subagent nor
// dismisses it — the child stays a first-class inbox card; the pointer only
// powers the "Parent" click-through and teammate-name resolution. Also stamps
// both sides with the agent-team identity: the child's teamName/agentName come
// from its JSONL stamps, and the lead (whose transcript is never stamped) gets
// agent_name "team-lead" so siblings can resolve it by name.
export const linkSpawnedBy = mutation({
  args: {
    parent_conversation_id: v.id("conversations"),
    child_conversation_id: v.id("conversations"),
    agent_team_name: v.optional(v.string()),
    agent_name: v.optional(v.string()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const parent = await ctx.db.get(args.parent_conversation_id);
    if (!parent || parent.user_id !== userId) throw new Error("Parent not found");

    const child = await ctx.db.get(args.child_conversation_id);
    if (!child || child.user_id !== userId) throw new Error("Child not found");

    if (!child.spawned_by_conversation_id) {
      await ctx.db.patch(args.child_conversation_id, {
        spawned_by_conversation_id: args.parent_conversation_id,
        ...inheritNoMemory(parent),
        ...(args.agent_team_name && !child.agent_team_name
          ? { agent_team_name: args.agent_team_name }
          : {}),
        ...(args.agent_name && !child.agent_name ? { agent_name: args.agent_name } : {}),
      });
    }

    if (!child.spawned_by_conversation_id) await ownPeerByItsSpawnersHuman(ctx, child, parent);

    if (args.agent_team_name && !parent.agent_team_name) {
      await ctx.db.patch(args.parent_conversation_id, {
        agent_team_name: args.agent_team_name,
        ...(parent.agent_name ? {} : { agent_name: "team-lead" }),
      });
    }
  },
});


export const linkPlanHandoff = mutation({
  args: {
    parent_conversation_id: v.id("conversations"),
    child_conversation_id: v.id("conversations"),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.api_token
      ? await getAuthenticatedUserId(ctx, args.api_token)
      : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const child = await ctx.db.get(args.child_conversation_id);
    if (!child || child.user_id !== userId) throw new Error("Child not found");

    if (child.parent_message_uuid === "plan-handoff") return;
    if (args.parent_conversation_id === args.child_conversation_id) return;
    // The parent must be the caller's too (linkSessions' rule).
    const parent = await ctx.db.get(args.parent_conversation_id);
    if (!parent || !(await isConversationOwner(ctx, userId, parent))) throw new Error("Parent not found");

    await ctx.db.patch(args.child_conversation_id, {
      parent_conversation_id: args.parent_conversation_id,
      parent_message_uuid: "plan-handoff",
      ...inheritNoMemory(parent),
    });
  },
});

export const adminLookupConversation = mutation({
  args: {
    conversation_id: v.optional(v.id("conversations")),
    session_id: v.optional(v.string()),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    let conv;
    if (args.conversation_id) {
      conv = await ctx.db.get(args.conversation_id);
      if (conv && conv.user_id.toString() !== userId.toString()) conv = null;
    } else if (args.session_id) {
      conv = await ctx.db
        .query("conversations")
        .withIndex("by_session_id", (q: any) => q.eq("session_id", args.session_id))
        .filter((q: any) => q.eq(q.field("user_id"), userId))
        .first();
    }
    if (!conv) return null;
    return {
      _id: conv._id,
      session_id: conv.session_id,
      title: conv.title,
      parent_conversation_id: conv.parent_conversation_id,
      parent_message_uuid: conv.parent_message_uuid,
      is_subagent: conv.is_subagent,
      inbox_dismissed_at: conv.inbox_dismissed_at,
      project_path: conv.project_path,
      created_at: conv._creationTime,
    };
  },
});

export const adminFindChildren = mutation({
  args: {
    parent_conversation_id: v.id("conversations"),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const children = await ctx.db
      .query("conversations")
      .withIndex("by_parent_conversation_id", (q) =>
        q.eq("parent_conversation_id", args.parent_conversation_id)
      )
      .collect();
    // Scope to the caller's own children, matching adminLookupConversation. The
    // sibling was correctly user-scoped; this one dropped it and listed any
    // parent's children.
    return children
      .filter((c) => c.user_id.toString() === userId.toString())
      .map((c) => ({
        _id: c._id,
        session_id: c.session_id,
        title: c.title,
        is_subagent: c.is_subagent,
        parent_conversation_id: c.parent_conversation_id,
      }));
  },
});

export const adminLinkChildrenBySessionId = mutation({
  args: {
    parent_session_id: v.string(),
    child_session_ids: v.array(v.string()),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");

    const parent = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q) => q.eq("session_id", args.parent_session_id))
      .filter((q) => q.eq(q.field("user_id"), userId))
      .first();
    if (!parent) throw new Error("Parent not found");

    const results: Array<{session_id: string; status: string; conversation_id?: string}> = [];
    for (const childSessionId of args.child_session_ids) {
      const child = await ctx.db
        .query("conversations")
        .withIndex("by_session_id", (q) => q.eq("session_id", childSessionId))
        .filter((q) => q.eq(q.field("user_id"), userId))
        .first();
      if (!child) {
        results.push({ session_id: childSessionId, status: "not_found" });
        continue;
      }
      if (child._id === parent._id) {
        results.push({ session_id: childSessionId, status: "self", conversation_id: child._id });
        continue;
      }
      if (child.parent_conversation_id === parent._id) {
        results.push({ session_id: childSessionId, status: "already_linked", conversation_id: child._id });
        continue;
      }
      await ctx.db.patch(child._id, {
        parent_conversation_id: parent._id,
        is_subagent: true,
        inbox_dismissed_at: Date.now(),
        ...inheritNoMemory(parent),
      });
      results.push({ session_id: childSessionId, status: "linked", conversation_id: child._id });
    }
    return { parent_id: parent._id, parent_session_id: parent.session_id, results };
  },
});

export const adminUnlinkSession = mutation({
  args: {
    session_id: v.string(),
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const conv = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q) => q.eq("session_id", args.session_id))
      .filter((q) => q.eq(q.field("user_id"), userId))
      .first();
    if (!conv) throw new Error("Not found");
    await ctx.db.patch(conv._id, {
      parent_conversation_id: undefined,
      is_subagent: undefined,
      inbox_dismissed_at: undefined,
    });
    return { unlinked: conv._id };
  },
});

export const updateSessionId = mutation({
  args: {
    conversation_id: v.id("conversations"),
    session_id: v.string(),
    // When the daemon links a real local session to a pre-created stub
    // (e.g. a web-started conversation), the stub's project_path/git_root were
    // a guess made before the session existed. Reconcile them to the actual
    // session cwd in the same patch so the displayed project can never diverge
    // from where the session is really running.
    project_path: v.optional(v.string()),
    git_root: v.optional(v.string()),
    git_remote_url: v.optional(v.string()),
    // The daemon found the session's cwd outside any git repo, so a git_root
    // the stub guessed from the chosen folder is cleared. Absent from older
    // daemons, which leave the stored value as it was.
    not_a_repo: v.optional(v.boolean()),
    device_id: v.optional(v.string()), // the machine the session runs on
    api_token: v.string(),
  },
  handler: async (ctx, args) => {
    args = withNormalizedRemotes(args);
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Unauthorized");

    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || conv.user_id.toString() !== userId.toString()) {
      throw new Error("Not found");
    }
    if (writesFromMachineLeft(conv, args.device_id)) return { updated: false };

    const patch: Record<string, any> = { session_id: args.session_id, ...rebindRunsInParentPatch(conv, args.session_id) };
    if (args.project_path) patch.project_path = args.project_path;
    if (args.git_root) patch.git_root = args.git_root;
    if (args.git_remote_url) patch.git_remote_url = args.git_remote_url;
    if (args.not_a_repo && !args.git_root) {
      patch.git_root = undefined;
      if (!args.git_remote_url) patch.git_remote_url = undefined;
    }

    // Stubs are created before their real path exists, so their team/privacy
    // resolved against nothing (→ private, teamless). Re-resolve against the
    // reconciled path; explicit user choices win inside the helper.
    const stampedPath = args.git_root || args.project_path;
    if (stampedPath) {
      const restamp = buildPathRestampUpdate({ ...conv, git_remote_url: args.git_remote_url ?? conv.git_remote_url }, await sharingRulesFor(ctx, conv), stampedPath);
      if (restamp) Object.assign(patch, restamp);
    }

    // A restamp can flip visibility, so linked work items must follow.
    if (patch.is_private !== undefined || patch.team_id !== undefined || patch.auto_shared !== undefined || patch.team_visibility !== undefined) {
      await patchConversationVisibility(ctx, conv, patch);
    } else {
      await ctx.db.patch(args.conversation_id, patch);
    }
    // A stable-context record posted under the real session id before this rebind (a web start carries a stub id) waits in the spool: attach it now.
    await consumeStableContextSpool(ctx, userId, args.session_id, args.conversation_id);
    await rememberSessionId(ctx, args.conversation_id, conv.session_id, args.session_id);
    return { updated: true };
  },
});

/**
 * Attach a spooled stable-context record (parked by recordStableContext when
 * no conversation carried the session id yet) to its now-known conversation.
 * Doesn't clobber an existing record — the direct recordStableContext patch is
 * fresher. Also lazily prunes this user's stale spool rows so the transient
 * table can't grow unbounded.
 */
export async function consumeStableContextSpool(
  ctx: { db: any },
  userId: Id<"users">,
  sessionId: string,
  conversationId: Id<"conversations">,
): Promise<void> {
  const spooled = await ctx.db
    .query("stable_context_spool")
    .withIndex("by_session_id", (q: any) => q.eq("session_id", sessionId))
    .filter((q: any) => q.eq(q.field("user_id"), userId))
    .first();
  if (spooled) {
    const conv = await ctx.db.get(conversationId);
    // Don't clobber an existing record (side row, or a legacy on-doc value not
    // yet swept) — the direct recordStableContext write is fresher.
    if (conv && !conv.stable_context && !(await getConvStableContext(ctx, conversationId))) {
      await setConvStableContext(ctx, conversationId, spooled.data);
    }
    await ctx.db.delete(spooled._id);
  }
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const stale = await ctx.db
    .query("stable_context_spool")
    .withIndex("by_user_created", (q: any) => q.eq("user_id", userId).lt("created_at", cutoff))
    .take(20);
  for (const row of stale) {
    if (row.created_at < cutoff) await ctx.db.delete(row._id);
  }
}

/**
 * Record the stable-context feed injected into a session at start (called by
 * `cast stable-context` — the SessionStart hook — and the daemon's Codex
 * launch). `data` is a StableContextData JSON string, rendered by the web as
 * cards at the top of the conversation. Keyed by conversation_id when the
 * daemon exported it into the session env; else by agent session id, spooled
 * until the conversation registers (createConversation / updateSessionId).
 */
export const recordStableContext = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.optional(v.string()),
    session_id: v.optional(v.string()),
    data: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Unauthorized");
    // Sanity-cap: the record is a trimmed feed snapshot, never a transcript.
    if (args.data.length > 64_000) throw new Error("stable_context too large");

    if (args.conversation_id) {
      let conv = null;
      try {
        conv = await ctx.db.get(args.conversation_id as Id<"conversations">);
      } catch {}
      if (conv && conv.user_id.toString() === userId.toString()) {
        await setConvStableContext(ctx, conv._id, args.data);
        return { recorded: "conversation" };
      }
    }

    if (args.session_id) {
      const conv = await ctx.db
        .query("conversations")
        .withIndex("by_session_id", (q) => q.eq("session_id", args.session_id!))
        .filter((q) => q.eq(q.field("user_id"), userId))
        .first();
      if (conv) {
        await setConvStableContext(ctx, conv._id, args.data);
        return { recorded: "conversation" };
      }
      // No conversation yet (hook fired before the daemon registered the
      // transcript) — park it; the registration paths consume the spool.
      const existing = await ctx.db
        .query("stable_context_spool")
        .withIndex("by_session_id", (q) => q.eq("session_id", args.session_id!))
        .filter((q) => q.eq(q.field("user_id"), userId))
        .first();
      if (existing) {
        await ctx.db.patch(existing._id, { data: args.data, created_at: Date.now() });
      } else {
        await ctx.db.insert("stable_context_spool", {
          user_id: userId,
          session_id: args.session_id,
          data: args.data,
          created_at: Date.now(),
        });
      }
      return { recorded: "spool" };
    }

    return { recorded: "none" };
  },
});

export const listDismissedSessions = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];

    const now = Date.now();
    const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
    const cutoff = now - WINDOW_MS;

    const conversations = await ctx.db
      .query("conversations")
      .withIndex("by_user_dismissed", (q) =>
        q.eq("user_id", userId).gte("inbox_dismissed_at", cutoff)
      )
      .order("desc")
      .take(200);

    const listed = listingRule(ctx, userId);
    const results = [];

    for (const conv of conversations) {
      if (!shouldShowInInbox(conv)) continue;

      const isDismissedCompleted = conv.status === "completed";

      let implementationSession: { _id: string; title?: string } | undefined;
      if (isDismissedCompleted) {
        implementationSession = await listedHandoff(await newestChildren(ctx, conv._id), listed);
      }

      results.push({
        _id: conv._id,
        session_id: conv.session_id,
        title: conv.title,
        subtitle: conv.subtitle,
        updated_at: conv.updated_at,
        project_path: conv.project_path,
        git_root: conv.git_root,
        git_branch: conv.git_branch,
        agent_type: conv.agent_type,
        message_count: conv.message_count,
        idle_summary: conv.idle_summary,
        is_idle: true,
        has_pending: false,
        implementation_session: implementationSession,
        worktree_name: conv.worktree_name,
        worktree_branch: conv.worktree_branch,
        cloud_seed: conv.cloud_seed ?? null,
        icon: conv.icon,
        icon_color: conv.icon_color,
        dismissed_at: conv.inbox_dismissed_at,
      });
    }

    results.sort((a, b) => (b.dismissed_at || b.updated_at) - (a.dismissed_at || a.updated_at));
    return results;
  },
});


// requireSessionCommandTarget lives in daemonCommandUtils (shared with
// users.resumeSession and the dispatch resume handler); re-exported for callers
// and tests that reach it through this module.
export { requireSessionCommandTarget };

// Escape pressed in an empty composer. The client forwards every press and
// paints the interruption line at once; the daemon decides whether there is a
// turn to interrupt (cli/src/escapeInterrupt.ts). `pressed_at` is the client's
// clock at the press: the daemon skips a press that predates a message it
// delivered afterwards, so an Escape aimed at the previous turn cannot cancel
// the one a queued message just started.
//
// `request_id` binds the row to the web's sessionCommands row for the press, so
// a stop no daemon picks up, or one it could not deliver, shows in the header
// (lib/sessionCommands interruptVerdict). Routed to the owning device like a
// resume: on a broadcast row the first daemon to answer settles it, and a
// machine without the session answers "No session found" while the owner
// never sends the keys.
export const sendEscapeToSession = mutation({
  args: {
    conversation_id: v.id("conversations"),
    pressed_at: v.optional(v.number()),
    request_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    if (args.request_id !== undefined) validateSessionCommandRequestId(args.request_id);

    const conv = await requireSessionCommandTarget(ctx, userId, args.conversation_id);
    await insertEscapeCommand(ctx, conv, { pressed_at: args.pressed_at, request_id: args.request_id });
  },
});

// "Stop and send" (the composer's Stop & send): stop the running turn, then
// deliver this message once the agent is at rest (stopAndSendForUser).
export const stopAndSendToSession = mutation({
  args: {
    conversation_id: v.id("conversations"),
    content: v.string(),
    client_id: v.string(),
    pressed_at: v.number(),
    request_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    if (args.request_id !== undefined) validateSessionCommandRequestId(args.request_id);
    return await stopAndSendForUser(ctx, userId, args.conversation_id, args.content, args.client_id, args.pressed_at, args.request_id);
  },
});

export const sendKeysToSession = mutation({
  args: {
    conversation_id: v.id("conversations"),
    keys: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const conv = await requireSessionCommandTarget(ctx, userId, args.conversation_id);

    await ctx.db.insert("daemon_commands", {
      user_id: conv.user_id,
      command: "send_keys",
      args: JSON.stringify({ conversation_id: args.conversation_id, keys: args.keys }),
      created_at: Date.now(),
    });
  },
});

// Shift+tab through the session's permission modes. The daemon presses and
// reads the mode back off the pane (Claude Code's cycle depends on version and
// launch flags, so nothing predicts it); with `target` it presses until the
// footer names that mode. The result reaches the client as the session's
// permission_mode, published like a hook post.
export const setPermissionMode = mutation({
  args: {
    conversation_id: v.id("conversations"),
    target: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const conv = await requireSessionCommandTarget(ctx, userId, args.conversation_id);

    // Routed to the owning device like a resume: a broadcast row is claimed by
    // whichever daemon answers first, and a daemon that predates this command
    // answers "Unknown command" and swallows the press (2 of 5 lost on
    // 2026-09-12). Unresolved owner = broadcast, and the daemon's own owner
    // guard decides.
    await ctx.db.insert("daemon_commands", {
      user_id: conv.user_id,
      command: "set_permission_mode",
      target_device_id: conv.owner_device_id ?? undefined,
      args: JSON.stringify({ conversation_id: args.conversation_id, ...(args.target ? { target: args.target } : {}) }),
      created_at: Date.now(),
    });
  },
});

export const rewindSession = mutation({
  args: {
    conversation_id: v.id("conversations"),
    steps_back: v.number(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const conv = await requireSessionCommandTarget(ctx, userId, args.conversation_id);

    await ctx.db.insert("daemon_commands", {
      user_id: conv.user_id,
      command: "rewind",
      args: JSON.stringify({ conversation_id: args.conversation_id, steps_back: args.steps_back }),
      created_at: Date.now(),
    });
  },
});

// ---------------------------------------------------------------------------
// Kill / restart recovery.
//
// The conversation id a client acts on can be a GHOST: the row was deleted
// server-side (GC sweeps, cleanup mutations) while the client's never-prune
// cache keeps rendering it. The underlying agent session is still real — its
// JSONL transcript (and sometimes tmux) lives on the daemon's machine — so
// "kill & restart" must keep working. Recovery resolves a live target row for
// the session instead of dead-ending: prefer the newest live twin bound to the
// same session_id (the daemon's local conversation cache usually already syncs
// there), else recreate a minimal row for the daemon to bind to. The context
// fields (session_id/project_path/agent_type/title) ride in from the client's
// cached copy, because for a deleted row the server knows nothing.
// ---------------------------------------------------------------------------

export async function resolveRestartTarget(
  ctx: MutationCtx,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  ghost: RestartGhostContext,
) {
  const conv = await ctx.db.get(conversationId);
  if (conv) {
    // The runner, or the session's second-party owner — same rule as dispatch
    // sendMessage/resumeSession. An owned session (Mr-Bot-run, assigned to this
    // user) restarts from the owner's inbox exactly like their own; the daemon
    // commands are routed to the runner by the callers.
    // On a team session, any member of the team.
    if (conv.user_id !== userId && conv.owner_user_id !== userId && !(await isTeamOwnedConversation(ctx, conv._id, conv) && await isSessionOwner(ctx, conv._id, userId))) throw new Error("Not authorized");
    // An explicit Restart IS the sanctioned revival — the same gesture class as
    // a human send, so it gets the send path's wake-up rules
    // (enqueuePendingMessage): clear the kill/hide stamps and re-activate, in
    // the SAME transaction that enqueues the resume. Without this the daemon
    // received "restart me" for a row still reading as killed and its hide gate
    // refused to bring it back. The ghost-recovery path below already did this
    // for the twin it restores; the existing row was the gap. Patch only what's
    // actually set, so an ordinary restart of a live session writes nothing.
    // Read the pre-patch state first: the re-arm below is decided on what the
    // row looked like when the user hit Restart, not on what the patch left.
    // A stop record left on a row that stands means a machine woke it while
    // triggers a person stopped stayed down: this person brings those back too.
    const wasRetired = !!(conv.inbox_dismissed_at || conv.inbox_killed_at || conv.stop_record);
    const revive: Record<string, any> = {};
    if (conv.status === "completed") revive.status = "active" as const;
    if (conv.inbox_killed_at) revive.inbox_killed_at = undefined;
    if (conv.inbox_dismissed_at) revive.inbox_dismissed_at = undefined;
    if (conv.inbox_stashed_at) revive.inbox_stashed_at = undefined;
    if (Object.keys(revive).length > 0) {
      await ctx.db.patch(conv._id, revive);
    }
    // A revival is a revival: undismiss re-arms the schedules the kill
    // canceled, so Restart must too — without this, `cast undismiss X` brings a
    // session's standing loops back but Restart leaves them dead forever, which
    // is the more common gesture.
    if (wasRetired) await rearmStoppedTriggers(ctx, conv, { by: userId });
    if (Object.keys(revive).length > 0 || wasRetired) return { conv: (await ctx.db.get(conv._id))!, restored: false };
    return { conv, restored: false };
  }
  let sessionId = ghost.session_id;
  if (!sessionId) {
    // A prior restore already tombstoned this dead id onto its replacement —
    // recover the session binding from there (covers old clients that send no
    // ghost context, for any ghost that has been restored once before).
    const prior = await ctx.db
      .query("conversations")
      .withIndex("by_restored_from", (q) => q.eq("restored_from_conversation_id", conversationId.toString()))
      .collect();
    const priorTarget = prior
      .filter((t) => t.user_id === userId)
      .reduce((a: any, b: any) => ((b.updated_at ?? 0) > (a?.updated_at ?? 0) ? b : a), null);
    sessionId = priorTarget?.session_id;
  }
  if (!sessionId) {
    // Old clients send no ghost context. The daemon's heartbeat rows can
    // outlive the conversation row — recover the session from there.
    const managed = await ctx.db
      .query("managed_sessions")
      .withIndex("by_conversation_id", (q) => q.eq("conversation_id", conversationId))
      .collect();
    const newest = managed
      .filter((m) => m.user_id === userId)
      .reduce((a: any, b: any) => ((b.last_heartbeat ?? 0) > (a?.last_heartbeat ?? 0) ? b : a), null);
    sessionId = newest?.session_id;
  }
  if (!sessionId) {
    // Deleted row and no recoverable session — nothing to bind a daemon
    // command to. Distinct error so the UI can say what actually happened.
    throw new Error("conversation_deleted");
  }
  // Live twin: pick the NEWEST row for this session. Never .first() — that's
  // creation order, which resolves to the oldest twin (the foot-gun that made
  // cleanup delete a live original instead of its doppelgänger; ct-36973).
  const twins = await ctx.db
    .query("conversations")
    .withIndex("by_session_id", (q) => q.eq("session_id", sessionId!))
    .collect();
  const owned = twins.filter((t) => t.user_id === userId);
  if (owned.length > 0) {
    const twin = owned.reduce((a, b) => ((b.updated_at ?? 0) > (a.updated_at ?? 0) ? b : a));
    // Restarting is an explicit "bring this back" — resurface it in the inbox,
    // and tombstone the dead id so stale links resolve here from now on.
    await ctx.db.patch(twin._id, {
      status: "active",
      inbox_dismissed_at: undefined,
      inbox_killed_at: undefined,
      restored_from_conversation_id: conversationId.toString(),
      updated_at: Date.now(),
    });
    if (twin.inbox_dismissed_at || twin.inbox_killed_at || twin.stop_record) await rearmStoppedTriggers(ctx, twin, { by: userId });
    return { conv: (await ctx.db.get(twin._id))!, restored: true };
  }
  // No surviving row anywhere: recreate a minimal one (same in-file creation
  // idiom as createQuickSession — team/privacy resolution + short_id).
  const now = Date.now();
  const mappings = await ctx.db
    .query("directory_team_mappings")
    .withIndex("by_user_id", (q) => q.eq("user_id", userId))
    .collect();
  // How the lost row was shared went with it, and its transcript syncs back in
  // whole: it returns private, for its owner to share again.
  const { teamId } = resolveTeamForPath(mappings, ghost.project_path, undefined);
  const agentType = toConvexAgentType(fromConvexAgentType(ghost.agent_type));
  const newId = await ctx.db.insert("conversations", {
    user_id: userId, runs_in_parent: false,
    team_id: teamId,
    agent_type: agentType,
    session_id: sessionId,
    title: ghost.title,
    project_path: ghost.project_path,
    ...(await noMemoryFor(ctx, ghost.no_memory)),
    started_at: now,
    updated_at: now,
    message_count: 0,
    ...PRIVATE_LOCK,
    status: "active",
    restored_from_conversation_id: conversationId.toString(),
  });
  await ctx.db.patch(newId, { short_id: newId.toString().slice(0, 7) });
  return { conv: (await ctx.db.get(newId))!, restored: true };
}

// Enqueue the kill→resume daemon command pair for a conversation, deduped
// against an already-pending restart. Explicit Codex restarts rebuild history
// with current settings; automatic recovery omits explicitRestart.
export async function enqueueKillAndResume(
  ctx: MutationCtx,
  userId: Id<"users">,
  conv: { _id: Id<"conversations">; session_id?: string; project_path?: string; git_root?: string; agent_type?: string; owner_device_id?: string; fork_status?: string; fork_daemon_args?: string; register_only?: boolean; model?: string; model_from_default?: string },
  // requestId: the client's id for this restart (store restartSession).
  // It lands on the resume row, the one whose outcome IS the restart's, so the
  // row the click painted settles from it. A replayed request queues nothing.
  // start: fields a row still waiting in the work queue starts with instead of
  // its stored ones (a folder move's new folder). Only for that row: a
  // restart of a running session ignores it.
  opts: { explicitRestart?: boolean; forceReconstitute?: boolean; switchAgent?: boolean; model?: string; effort?: string; requestId?: string; cause?: string; start?: Record<string, unknown> } = {},
) {
  opts = { ...opts, forceReconstitute: opts.forceReconstitute || (opts.explicitRestart && conv.agent_type === "codex") };
  if (conv.register_only) throw new Error("codecast does not resume a registered session");
  if (opts.cause) noteWriteCause(ctx, opts.cause);
  const now = Date.now();
  // Throws for a hosted conversation: no daemon kills or resumes it.
  const agentType = localAgentTypeOf(conv.agent_type);
  if (opts.requestId !== undefined && await findSessionCommandByRequest(ctx, userId, opts.requestId)) {
    return { deduplicated: true };
  }
  // Still waiting in the work queue: there is nothing to kill or resume, and a
  // resume would bring it up beside the drain's later start. It starts now,
  // with whatever agent, model or effort this restart carries.
  const queued = await startQueuedForResume(ctx, conv._id, {
    requestId: opts.requestId,
    start: { agentType, ...(opts.model !== undefined ? { model: opts.model } : {}), ...(opts.effort !== undefined ? { effort: opts.effort } : {}), ...opts.start },
  });
  if (queued) return { deduplicated: false };
  const modelArgs = commandModelArgs(conv, opts.model);
  const resumeArgs = {
    session_id: conv.session_id,
    conversation_id: conv._id,
    project_path: conv.project_path ?? conv.git_root,
    agent_type: agentType,
    ...(opts.forceReconstitute ? { force_reconstitute: true } : {}),
    ...(opts.switchAgent ? { switch_agent: true, force_reconstitute: true } : {}),
    ...modelArgs,
    ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
  };
  if (opts.switchAgent && conv.fork_status === "copying") {
    const deferred = JSON.parse(conv.fork_daemon_args || "{}");
    await ctx.db.patch(conv._id, {
      fork_daemon_args: JSON.stringify({ ...resumeArgs, fork: true, _target_device_id: deferred._target_device_id }),
    });
    return { deduplicated: false, deferred: true };
  }
  const pendingCommands = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q) => q.eq("user_id", userId).eq("executed_at", undefined))
    .collect();

  const changesModel = opts.model !== undefined || opts.effort !== undefined;
  // A plain resume has no stop ahead of it. Replace it before rebuilding so
  // the new kill runs first and the old thread cannot keep editing unseen.
  const replaced = new Set<string>();
  let carriedArgs: Record<string, unknown> = {};
  let carriedDevice: string | undefined;
  if (opts.forceReconstitute && !opts.switchAgent) {
    for (const command of pendingCommands) {
      if (command.command !== "resume_session" || command.claimed_by ||
          extractDaemonCommandConversationId(command.args) !== conv._id.toString()) continue;
      const hasKill = pendingCommands.some(kill => kill.command === "kill_session" &&
        extractDaemonCommandConversationId(kill.args) === conv._id.toString() &&
        now - kill._creationTime < DAEMON_COMMAND_TTL_MS &&
        kill.created_at < command.created_at &&
        !pendingCommands.some(resume => resume.command === "resume_session" &&
          extractDaemonCommandConversationId(resume.args) === conv._id.toString() &&
          resume.created_at > kill.created_at && resume.created_at < command.created_at));
      if (!hasKill) {
        if (!conv.owner_device_id || !command.target_device_id || command.target_device_id === conv.owner_device_id) {
          carriedArgs = { ...carriedArgs, ...JSON.parse(command.args || "{}") };
          carriedDevice = command.target_device_id ?? carriedDevice;
        }
        await ctx.db.patch(command._id, { executed_at: now, error: "Superseded by restart; this resume did not execute", result: JSON.stringify({ superseded_by_restart: true }) });
        replaced.add(command._id);
      }
    }
  }
  const candidates = pendingCommands.filter(command => {
    if (replaced.has(command._id)) return false;
    if ((changesModel || opts.switchAgent || opts.forceReconstitute) && command.claimed_by) return false;
    if (!opts.switchAgent) return true;
    if (extractDaemonCommandConversationId(command.args) !== conv._id.toString()) return false;
    const args = JSON.parse(command.args || "{}");
    return args.switch_agent === true && args.agent_type === resumeArgs.agent_type;
  });
  if (hasRecentPendingDaemonCommand(candidates as any, {
    conversationId: conv._id.toString(),
    command: "resume_session",
    now,
  })) {
    if (changesModel || opts.forceReconstitute) {
      const queued = candidates.find(command => hasRecentPendingDaemonCommand([command], {
        conversationId: conv._id.toString(), command: "resume_session", now,
      }));
      if (queued) {
        await ctx.db.patch(queued._id, {
          ...(conv.owner_device_id ? { target_device_id: conv.owner_device_id } : {}),
          args: JSON.stringify({
            ...carriedArgs,
            ...JSON.parse(queued.args || "{}"),
            ...modelArgs,
            ...(opts.forceReconstitute ? { force_reconstitute: true } : {}),
            ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
          }),
        });
      }
    }
    // The click joins the resume already queued: it carries the request id
    // when no earlier click bound one, so the painted row still settles.
    if (opts.requestId !== undefined) {
      const queued = candidates.find(command => !command.request_id && hasRecentPendingDaemonCommand([command], {
        conversationId: conv._id.toString(), command: "resume_session", now,
      }));
      if (queued) await ctx.db.patch(queued._id, { request_id: opts.requestId });
    }
    await resetConversationPendingMessages(ctx, conv._id);
    return { deduplicated: true };
  }

  await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "kill_session",
    args: JSON.stringify({
      conversation_id: conv._id,
      session_id: conv.session_id,
      // Survives a split kill/resume batch: the daemon otherwise treats this
      // as a user kill, marks the conversation completed, and Codex keeps
      // answering under the old thread (ct-51691).
      ...(opts.switchAgent ? { switch_agent: true } : {}),
      cause: opts.cause ?? (opts.switchAgent ? "switch_agent" : "kill_and_resume"),
    }),
    created_at: now,
  });

  await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "resume_session",
    target_device_id: conv.owner_device_id ?? carriedDevice,
    request_id: opts.requestId,
    args: JSON.stringify({ ...carriedArgs, ...resumeArgs }),
    created_at: now + 1,
  });

  await resetConversationPendingMessages(ctx, conv._id);
  return { deduplicated: false };
}

/** The kill itself, for every caller that has already authenticated: the
 *  daemon teardown, the completed stamp, and the sweeps that keep it dead. */
export async function killConversation(ctx: any, userId: Id<"users">, args: { conversation_id: Id<"conversations">; mark_completed?: boolean; session_id?: string }, opts?: { retiring?: boolean; cause?: string; keepWorkspace?: boolean; by?: StoppedBy; spare?: ReadonlySet<string> }) {
  noteWriteCause(ctx, opts?.cause ?? "killSession");
  const conv = await ctx.db.get(args.conversation_id);
  // The runner, or the session's second-party owner — same rule as
  // restartSession/dispatch.sendMessage. An owned session kills from the
  // owner's inbox exactly like their own.
  if (conv && conv.user_id !== userId && conv.owner_user_id !== userId) throw new Error("Not authorized");
  if (!opts?.retiring) await refuseSeatKill(ctx, conv);

  // Enqueue even when the row is gone: the daemon tears backends down from the
  // conversation id alone (derived tmux names, local caches) plus the cached
  // session_id the client passes along. Address the command to the RUNNER's
  // daemon (conv.user_id) — an owner's kill must reach the machine actually
  // running the session; ghost rows fall back to the caller.
  await ctx.db.insert("daemon_commands", {
    user_id: conv?.user_id ?? userId,
    command: "kill_session",
    args: JSON.stringify({
      conversation_id: args.conversation_id,
      session_id: args.session_id ?? conv?.session_id,
      cause: opts?.cause ?? "killSession",
      // The worktree is someone else's to release (a run's, shared by its stations).
      ...(opts?.keepWorkspace ? { keep_workspace: true } : {}),
    }),
    created_at: Date.now(),
  });

  let canceledSchedules = 0;
  let canceledMessages = 0;
  if (conv) {
    // First-kill time, preserved across re-kills (same rule as
    // applyHideTransition): a repeat kill re-runs teardown, it doesn't
    // rewrite when the session was retired.
    const at = conv.inbox_killed_at ?? Date.now();
    const patch: Record<string, any> = { ...(conv.inbox_killed_at ? {} : { inbox_killed_at: at }), stop_record: recordStop(conv, { at, cause: opts?.cause ?? "killSession", by: opts?.by, already: !!conv.inbox_killed_at }) };
    // A persistent anchor session never auto-completes — a dismiss/kill gesture
    // on its pinned card puts it to sleep, it isn't retired. Only an explicit
    // decommissionAnchor (which clears `persistent` first) may complete it.
    if (args.mark_completed && !conv.persistent) {
      patch.status = "completed";
    }
    await ctx.db.patch(args.conversation_id, patch);
    // Sessions waiting on this one (`cast state --on`) hear it stopped.
    if (!conv.persistent) await scheduleSessionWaiters(ctx, conv._id);
    // A retired row leaves the Lock Screen strip with the next push. The org
    // cores that retire a seat run without a scheduler in their pure form.
    if (ctx.scheduler) await scheduleLiveActivityRefresh(ctx, conv.user_id, { urgent: true });
    // Kill must stick: cancel any armed schedule that injects into this
    // conversation, or its next fire would resurrect the session the user
    // just killed (see cancelTasksBoundToConversation). Scan the RUNNER's
    // schedules (theirs are the ones bound to their session), plus the
    // caller's when a second-party owner is killing.
    // Both sweeps are RETIREMENT effects, so a persistent anchor is exempt
    // from both — killing an anchor is dormancy, not death. Same guard as
    // applyHideTransition: the two kill surfaces must agree about anchors, or
    // the web button and `cast kill` leave the same session in different
    // states (its queue survives one and not the other). A priority's own session retires (killRetires).
    if (await killRetires(ctx, conv)) {
      canceledSchedules = await cancelTasksBoundToConversation(ctx, conv.user_id, args.conversation_id);
      if (conv.user_id !== userId) {
        canceledSchedules += await cancelTasksBoundToConversation(ctx, userId, args.conversation_id);
      }
      // Kill is terminal for messages already queued too — same reason the
      // schedules die: a retained message that lands later revives the session
      // the user just killed. Only the pre-kill queue; a later send re-enqueues.
      canceledMessages = await cancelQueuedMessagesOnKill(ctx, args.conversation_id);
    }
    // Take the nested group (Task subagents + agent-team teammates) down
    // with the card. The web store also sweeps optimistically for its own
    // gesture; this server twin covers every other caller. Forced, like the
    // unconditional enqueue above: this mutation IS an explicit kill gesture,
    // so an already-hidden child whose worker came back gets torn down again
    // rather than skipped — the group comes down as one unit.
    await cascadeHideToNestedChildren(ctx, conv, { inbox_dismissed_at: Date.now() }, { forceKill: true, cause: opts?.cause ?? "killSession", by: opts?.by, spare: opts?.spare });
    // A killed session waiting in the work queue, or for the machine it left, never starts.
    await leaveStartQueue(ctx, conv);
    await dropMoveWait(ctx, conv._id);
    if (!conv.persistent) await subagentEnded(ctx, conv, "killed");
  }
  return { existed: !!conv, canceled_schedules: canceledSchedules, canceled_messages: canceledMessages };
}

export const killSession = mutation({
  args: {
    conversation_id: v.id("conversations"),
    mark_completed: v.optional(v.boolean()),
    session_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    return killConversation(ctx, userId, args, { by: { user_id: userId } });
  },
});

// A line station the person dismissed from the blocked banner (accountSwitch.acknowledgeBlocked).
// Its run waits on the park and re-stamps a cleared flag (restampStationPark), so the only way the
// dismissal holds is to stop the hand: the runner reads it killed and routes the step. The worktree
// is the run's, shared by its stations, so it stays.
export const killDismissedStation = internalMutation({
  args: { user_id: v.id("users"), conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    await killConversation(ctx, args.user_id, { conversation_id: args.conversation_id, mark_completed: true }, { cause: "station_dismissed", keepWorkspace: true, by: { user_id: args.user_id } });
  },
});

// A restart the dispatch outbox delivers twice: answer from the command the
// first delivery queued, before a ghost restore can mint a second conversation.
async function replayedRestart(ctx: MutationCtx, userId: Id<"users">, requestId: string | undefined) {
  if (requestId === undefined) return null;
  validateSessionCommandRequestId(requestId);
  const existing = await findSessionCommandByRequest(ctx, userId, requestId);
  const convId = existing && extractDaemonCommandConversationId(existing.args);
  return convId ? { conversation_id: convId as Id<"conversations">, restored: false } : null;
}

export const restartSession = mutation({
  args: {
    conversation_id: v.id("conversations"),
    request_id: v.optional(v.string()),
    ...RESTART_GHOST_ARGS,
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const replay = await replayedRestart(ctx, userId, args.request_id);
    if (replay) return replay;
    noteWriteCause(ctx, "restart");
    const { conv, restored } = await resolveRestartTarget(ctx, userId, args.conversation_id, args);
    if (!conv.session_id) throw new Error("No session to restart");
    // The hosted assistant runs on the server, not on a machine: no daemon
    // polls for it, and its turn engine owns delivery.
    if (isHostedAgentType(conv.agent_type)) throw new Error("The assistant runs here, so there is nothing to restart");

    // Daemon commands are polled by the RUNNER's daemon — for a second-party
    // owner restarting a session run by another account, address the commands
    // to the runner, not the caller (same routing as dispatch.resumeSession).
    await enqueueKillAndResume(ctx, conv.user_id, conv, { requestId: args.request_id, cause: "restart", explicitRestart: true });
    return { conversation_id: conv._id, restored };
  },
});

export const repairSession = mutation({
  args: {
    conversation_id: v.id("conversations"),
    request_id: v.optional(v.string()),
    ...RESTART_GHOST_ARGS,
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const replay = await replayedRestart(ctx, userId, args.request_id);
    if (replay) return replay;
    noteWriteCause(ctx, "repair");
    const { conv, restored } = await resolveRestartTarget(ctx, userId, args.conversation_id, args);
    if (!conv.session_id) throw new Error("No session to repair");

    // Runner-routed for the same reason as restartSession above.
    await enqueueKillAndResume(ctx, conv.user_id, conv, { forceReconstitute: true, requestId: args.request_id, cause: "repair" });
    return { conversation_id: conv._id, restored };
  },
});

// The pre-store shape of a conversation's restart/move commands, for web
// clients older than sessionCommands.forConversation (which feeds the same rows
// into the store). Remove once no deployed web reads it.
export const getRestartProgress = query({
  args: { conversation_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    return (await recentConversationCommands(ctx, userId, args.conversation_id)).map((c) => ({
      command: c.command,
      created_at: c.created_at,
      executed_at: c.executed_at ?? null,
      result: c.result ?? null,
      error: c.error ?? null,
    }));
  },
});

export const switchSessionProject = mutation({
  args: {
    conversation_id: v.id("conversations"),
    project_path: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    // Both the kill and the relaunch are routed under the runner's account —
    // the session stays on the machine that runs it, whichever party asked
    // for the switch (paths are that machine's).
    const conv = await requireSessionCommandTarget(ctx, userId, args.conversation_id);

    const now = Date.now();

    // A row still waiting in the work queue has no runtime to kill; an
    // untargeted kill left pending could land after its start.
    if (conv.start_queue_key === undefined) {
      await ctx.db.insert("daemon_commands", {
        user_id: conv.user_id,
        command: "kill_session",
        args: JSON.stringify({ conversation_id: args.conversation_id, cause: "switch_project" }),
        created_at: now,
      });
    }

    await ctx.db.patch(args.conversation_id, {
      project_path: args.project_path,
      git_root: args.project_path,
    });

    const daemonAgentType = fromConvexAgentType(conv.agent_type);
    await enqueueStartSession(ctx, conv.user_id, {
      conversationId: args.conversation_id,
      agentType: daemonAgentType,
      projectPath: args.project_path,
      gitRoot: args.project_path,
      createdAt: now + 1,
    });
  },
});

// Scan caps for the user-prompt navigation list. The user-role index range is
// dominated by tool results (they sync as user-role rows), so a monster agent
// session holds thousands of docs here — an unbounded collect blew Convex's
// system-operation budget ("too many system operations") on every reactive
// re-run, and this query is live-subscribed by every open conversation view.
// Newest-first take keeps the recent prompts (rewind/fork). Oldest-first take
// keeps the opening prompts so the list's #1 is the first thing in the
// transcript, not a later prompt after the newest window filled with tool
// results. A prompt in the gap is filled in by the client from the loaded
// window. Removing both caps re-introduces the timeout.
export const NAV_USER_MESSAGES_SCAN_LIMIT = 2000;
export const NAV_USER_MESSAGES_OLDEST_LIMIT = 500;
// The scan's real ceiling. A "user" message is not only a person's prompt: in
// an agent transcript every TOOL RESULT is written with role "user", carrying
// the whole command output or file body, and the navigator throws all of those
// away. Reading 2500 of them to keep a few dozen prompts moved megabytes per
// execution, which is exactly what the 1s user-JS cap and the
// system-operation budget both measure — this query timed out in production on
// both counts (Sentry JAVASCRIPT-REACT-5J and -5B).
//
// So the scan is bounded in BYTES as well as in documents, and it streams:
// each document is judged and reduced to its two-line row as it arrives, so
// only one heavy body is ever in the heap and the discarded ones cost nothing
// past the read. Both ceilings below are spent ACROSS the two directions, not
// per direction, so they bound the whole execution.
export const NAV_USER_MESSAGES_BYTE_BUDGET = 2_000_000;
// The byte budget alone could starve the very list it protects: a transcript
// whose newest turns are two 1MB file reads would spend the budget before
// reaching a single prompt, and the navigator would open empty. So the soft
// budget only stops a scan that already has this many rows — a heavy document
// is discarded, and discarding it is not a reason to stop looking.
export const NAV_USER_MESSAGES_MIN_ROWS = 50;
// The stop with no floor under it. Whatever the transcript looks like, one
// execution never deserializes past this — the timeout must not come back just
// because the rows were slow to appear.
export const NAV_USER_MESSAGES_HARD_BYTE_CEILING = 4_000_000;

// Bytes and rows spent so far, shared by both direction passes.
type NavScanBudget = { bytes: number; kept: number };

// Walk one direction of the user-message index, keeping only navigable rows.
// Stops at whichever ceiling comes first — documents, or bytes deserialized.
// `indexed` walks the nav_prompt index, which holds only navigable rows, instead
// of the whole user-role range; the predicate still runs, so a row whose flag
// lags its content can never leak a tool result into the list.
async function streamNavigableUserMessages(
  db: { query: (table: "messages") => any },
  conversationId: Id<"conversations">,
  order: "desc" | "asc",
  docLimit: number,
  into: Map<string, FilteredUserMessage>,
  budget: NavScanBudget,
  indexed: boolean,
  whole = false,
): Promise<void> {
  const q = (indexed
    ? db.query("messages").withIndex("by_conversation_nav_prompt", (qq: any) =>
        qq.eq("conversation_id", conversationId).eq("nav_prompt", true))
    : db.query("messages").withIndex("by_conversation_role_timestamp", (qq: any) =>
        qq.eq("conversation_id", conversationId).eq("role", "user"))
  ).order(order);
  let docs = 0;
  for await (const m of q) {
    docs++;
    budget.bytes += approxMessageBytes(m as any);
    if (isNavigableUserMessage(m as any)) {
      if (!into.has(m._id)) budget.kept++;
      into.set(m._id, toNavigatorRow(m as any, whole));
    }
    if (budget.bytes >= NAV_USER_MESSAGES_HARD_BYTE_CEILING) break;
    if (budget.bytes >= NAV_USER_MESSAGES_BYTE_BUDGET && budget.kept >= NAV_USER_MESSAGES_MIN_ROWS) break;
    if (docs >= docLimit) break;
  }
}

// `indexed` once the conversation's history carries nav_prompt flags
// (conversations.nav_prompts_indexed_at); before that, the bounded scan.
export async function collectNavigableUserMessages(
  db: { query: (table: "messages") => any },
  conversationId: Id<"conversations">,
  indexed = false,
  // Keep a row that holds a sender wrapper whole, for the caller to name and clip.
  whole = false,
) {
  const byId = new Map<string, FilteredUserMessage>();
  // Newest first: the end of the transcript is what the navigator opens on, so
  // it gets the budget first and the oldest pass only fills in the head with
  // whatever is left.
  const budget: NavScanBudget = { bytes: 0, kept: 0 };
  await streamNavigableUserMessages(db, conversationId, "desc", NAV_USER_MESSAGES_SCAN_LIMIT, byId, budget, indexed, whole);
  await streamNavigableUserMessages(db, conversationId, "asc", NAV_USER_MESSAGES_OLDEST_LIMIT, byId, budget, indexed, whole);
  return [...byId.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export const getUserMessages = query({
  args: { conversation_id: v.string(), share_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    const conv = await getConversationByRawId(ctx, args.conversation_id);
    if (!conv) return [];
    // Same admission as listMessages: owner, team, or share link. The message
    // browser must serve every viewer the transcript itself serves — including
    // unauthenticated visitors presenting a public share token.
    const access = await checkConversationAccess(ctx, userId, conv, args.share_token);
    if (access === "denied") return [];
    // A share-link viewer's rows are named before the 500 character cut, not after.
    const outside = access !== "owner" && access !== "team";
    const rows = await collectNavigableUserMessages(ctx.db, conv._id, conv.nav_prompts_indexed_at !== undefined, outside);
    return outside ? (await publicTranscriptMessages(ctx, conv, access, rows as any[])).map(clipNavigatorRow) : rows;
  },
});

// User-role rows per backfill page. Most are tool results carrying whole
// command outputs, so the page is small enough to stay well under a
// mutation's read limit even when every row is a large file body.
const NAV_PROMPT_BACKFILL_PAGE_SIZE = 100;
// A sweep that started this recently is presumed still running; a newer open
// does not start a second chain. One that died is restarted after this.
const NAV_PROMPT_BACKFILL_CLAIM_MS = 10 * 60_000;

/**
 * Flag a conversation's history for the navigator's prompt index. Live
 * writes flag every new row, so this only catches up rows written before the
 * flag existed: once per conversation, on first open by anyone who can read
 * it. Idempotent: each page writes only the rows whose flag disagrees.
 */
export const backfillNavPrompts = mutation({
  args: { conversation_id: v.string(), share_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const conv = await getConversationByRawId(ctx, args.conversation_id);
    if (!conv || conv.nav_prompts_indexed_at !== undefined) return;
    const userId = await getAuthUserId(ctx);
    if ((await checkConversationAccess(ctx, userId, conv, args.share_token)) === "denied") return;
    const started = conv.nav_prompts_backfill_started_at;
    if (started !== undefined && Date.now() - started < NAV_PROMPT_BACKFILL_CLAIM_MS) return;
    await ctx.db.patch(conv._id, { nav_prompts_backfill_started_at: Date.now() });
    await ctx.scheduler.runAfter(0, internal.conversations.backfillNavPromptsPage, { conversation_id: conv._id });
  },
});

export const backfillNavPromptsPage = internalMutation({
  args: { conversation_id: v.id("conversations"), cursor: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("messages")
      .withIndex("by_conversation_role_timestamp", (q) => q.eq("conversation_id", args.conversation_id).eq("role", "user"))
      .paginate({ cursor: args.cursor ?? null, numItems: NAV_PROMPT_BACKFILL_PAGE_SIZE });
    let flagged = 0;
    for (const m of page.page) {
      const nav = navPromptPatch(m, {});
      if ("nav_prompt" in nav) {
        await ctx.db.patch(m._id, nav);
        flagged++;
      }
    }
    if (page.isDone) {
      await ctx.db.patch(args.conversation_id, { nav_prompts_indexed_at: Date.now(), nav_prompts_backfill_started_at: undefined });
    } else {
      await ctx.scheduler.runAfter(0, internal.conversations.backfillNavPromptsPage, {
        conversation_id: args.conversation_id,
        cursor: page.continueCursor,
      });
    }
    return { scanned: page.page.length, flagged, done: page.isDone };
  },
});
