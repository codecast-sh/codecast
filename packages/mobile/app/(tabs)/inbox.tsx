import { StyleSheet, RefreshControl, TouchableOpacity, View as RNView, FlatList, type ListRenderItem } from 'react-native';
import { probeRender, PERF_PROBE } from '@/lib/perfProbe';
import { TextInput, Text as RNText } from '@/components/Themed';
import { SafeAreaView } from 'react-native-safe-area-context';
import { api } from '@codecast/convex/convex/_generated/api';
import { isDimmed } from '@codecast/shared/contracts';
import { Component, type ReactNode, useState, useCallback, useRef, useMemo, useEffect } from 'react';
import { useViewableOwnerCards } from '@/hooks/useViewableOwnerCards';
import { pendingSendIdsOf } from '@codecast/web/store/inboxOverlays';
import { useRouter } from 'expo-router';
import { useScreenShown } from '@/hooks/useScreenShown';
import { useDrawerShown } from '@/components/inbox/SlideOutDrawer';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { Theme, Spacing, themedStyles, useTheme, useAppearanceKey } from '@/constants/Theme';
import {
  SessionData, SwipeableSessionItem, InboxRowEnvProvider, sessionTitle, SharedBlockerCard,
} from '@/components/SessionItem';
import {
  useInboxStore, type InboxSession, type BucketItem,
  chipMatchesSession, chipFilterOpts, resolveInboxViewMode, subagentKeepOf, flatViewSessions, convBucketMap,
  groupSessionsForLabelView, sortLabels, selectFavoriteSessions, orgLensSourcesOf, orgLensWakeSig, orgLensAvailable, ORG_LENS_MODES,
  sessionUnreadMap, sessionUnreadWakeSig, sectionHeaderCount, computeChipCounts, projectOfFromState,
} from '@codecast/web/store/inboxStore';
import { arrangeRows, inboxArrangeOptions, resolveInboxArrange } from '@codecast/web/store/inboxArrange';
import { countFilterMatches } from '@codecast/web/store/filterPreview';
import { priorityOrderSig } from '@codecast/web/store/priorityOrder';
import { machineChipKey, machineIdOfChipKey } from '@codecast/web/store/workProjects';
import { browserTabsByConversation, groupSessionsByBrowser, type BrowserTabRow } from '@codecast/web/store/browserTabsView';
import { useSyncBrowserTabs } from '@codecast/web/hooks/useSyncBrowserTabs';
import { useSyncInitiatives } from '@codecast/web/hooks/useInitiatives';
import { resolveCardBars } from '@codecast/web/lib/uiPrefDefaults';
import { useConvexSync } from '@codecast/web/hooks/useConvexSync';
import { hiddenBucketTree, killAllIds } from '@codecast/web/store/hiddenBucketTree';
import { inboxFoldsOf } from '@codecast/web/store/inboxFolds';
import { partitionTriggerInbox, type TaskRow } from '@codecast/web/components/triggerTasks';
import { DecisionsBadge } from '@/components/decisions/DecisionsBadge';
import { useTriggers } from '@codecast/web/hooks/useSyncTriggers';
import { SearchResults } from '@/components/search/SearchResults';
import { labelHexColor } from '@/lib/labelColors';
import { SessionListSkeleton } from '@/components/SkeletonLoader';
import { useDecisionQueue } from '@codecast/web/hooks/useDecisionQueue';
import type { QueueItem } from '@codecast/web/lib/decisionQueue';
import { DecisionRow } from '@/components/inbox/DecisionRow';
import { useQuery } from 'convex/react';
import { mobileCreateErrorMessage, mobileCreateFailureDisposition } from '@/lib/durableCreatePolicy';
import { bootMark } from '@/lib/bootProfile';
import { MenuButton } from '@/components/nav/MenuButton';
import { closeWithAdvice, holdKill, showNotice, useUndoBar } from '@/lib/undoBar';
import { appAlert, appPrompt, showActionSheet } from '@/lib/popups';
import { closeDetail, reviewedKill } from '@/lib/sessionVerbs';
import { useInboxPlacement } from '@/hooks/useInboxPlacement';
import Feather from '@expo/vector-icons/Feather';
import * as Haptics from 'expo-haptics';
import { InboxControls, FilterMark, useAxisKeyName, useFilterFace, useRosterMachines } from '@/components/inbox/InboxControls';
import { lensGroups, type LensGroup } from '@/lib/inboxLensGroups';
import { cardBarLines, cardTriggerRows } from '@/lib/cardBars';
import { CardBars } from '@/components/inbox/CardBars';
import { AreaBar } from '@/components/nav/AreaBar';
import { LivePulse } from '@/components/calls/LiveRooms';
import { InboxFooter } from '@/components/inbox/InboxFooter';
import { SessionStatusMark, useWebColor } from '@/components/marks';
import { SECTION_HEADER_STATUS, SESSION_STATUS } from '@codecast/web/lib/sessionStatus';
import { useInboxPriorityView } from '@/hooks/useInboxPriorityView';
import { useSubagentLines } from '@/hooks/useSubagentLines';
import { flatAllItems, listHeaderTotal, needsYouItems, sectionItems, withSharedBlockers, type InboxListItem } from '@/lib/inboxListItems';
import { movedWeight } from '@codecast/web/lib/railActivity';
import { workspaceSheetItems } from '@/lib/workspaceSheet';
import { useWorkspaceFeatureState } from '@/lib/teamFeatures';
import { useDormantSplit } from '@/hooks/useDormantSplit';

// A thrown Convex query error (e.g. searchConversations timing out on a
// multi-word query) must cost the user the RESULTS LIST, not the whole inbox —
// web survives this, so the phone must too. The boundary re-arms whenever the
// query changes so the next keystroke retries cleanly.
class SearchErrorBoundary extends Component<{ resetKey: string; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }
  render() {
    if (this.state.error) {
      return (
        <RNView style={styles.emptyInbox}>
          <FontAwesome name="exclamation-triangle" size={22} color={Theme.textMuted0} />
          <RNText style={styles.emptyText}>Search failed</RNText>
          <RNText style={styles.emptySubtext}>Try a shorter or simpler query</RNText>
        </RNView>
      );
    }
    return this.props.children;
  }
}

export default function InboxScreen() {
  return <InboxView />;
}

// Rows that fill a phone screen with some to spare, mounted with the list.
const FIRST_PAINT_ROWS = 14;

const inboxItemKey = (item: InboxListItem) => item.key;

/** The inbox list. The tab shows it whole; a conversation's slide-out panel
 *  shows it as `panel`, where a row opens in place of the conversation
 *  (`onOpenSession`) and `currentId`'s row is marked as the one on screen. */
export function InboxView({ panel = false, currentId, onOpenSession, onExit, onOpenMenu }: {
  panel?: boolean;
  currentId?: string;
  onOpenSession?: (conversationId: string, messageId?: string) => void;
  /** The panel's title leaves for the inbox tab. */
  onExit?: () => void;
  /** The panel's ☰ leaves for the app menu. */
  onOpenMenu?: () => void;
} = {}) {
  if (PERF_PROBE) probeRender('InboxView');
  const Theme = useTheme();
  // Both list memos below bake palette values into React nodes.
  const appearance = useAppearanceKey();
  const [refreshing, setRefreshing] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  // Search stays folded away until asked for: it opens from its icon or by
  // pulling the list down past its first row. Labels, projects and the view
  // lens live in the slide-out panel (components/inbox/InboxDrawer).
  const [searchOpen, setSearchOpen] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const router = useRouter();
  const isSearching = searchQuery.trim().length >= 2;
  const openSession = useCallback((conversationId: string, messageId?: string) => {
    if (onOpenSession) onOpenSession(conversationId, messageId);
    else router.push(`/session/${conversationId}${messageId ? `?message=${messageId}` : ''}`);
  }, [onOpenSession, router]);

  // The rows as the shared chokepoint places them (hooks/useInboxPlacement):
  // the same computation the slide-out panel's counts and web run. The body
  // reads the raw sessions map off the store at render, gated by sessionsSig.
  // Out of view (the tab under a conversation or behind another tab, the
  // panel shut), the rows hold as last placed: re-placing every row on each
  // store write cost a covered conversation a JS stall per write. Each lets
  // go as a swipe or drag starts to uncover it.
  const tabShown = useScreenShown();
  const panelShown = useDrawerShown();
  const held = !(panel ? panelShown : tabShown);
  const { placed, sessionsSig, pendingSendSig, coarseNow, currentSessionId, sessionsWithQueuedMessages } = useInboxPlacement(held);
  // A send of yours still waiting locally (the outbox), per row: a row that
  // waits on it reads working, as web's card reads it.
  const pendingSendIds = useMemo(
    () => pendingSendIdsOf(useInboxStore.getState(), coarseNow),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the signatures stand in for the churny refs
    [pendingSendSig, sessionsWithQueuedMessages, coarseNow],
  );
  const inboxPainted = useRef(false);
  useEffect(() => {
    if (inboxPainted.current) return;
    const n = Object.keys(useInboxStore.getState().sessions).length;
    if (n === 0) return;
    inboxPainted.current = true;
    bootMark("inbox-rows", { n });
  }, [sessionsSig]);
  // Unread has its own signature: sessionsWakeSig deliberately omits
  // updated_at, which is exactly the number the read model compares against.
  const unreadSig = useInboxStore((s) => sessionUnreadWakeSig(s));
  const sessions = useInboxStore.getState().sessions;
  // First-payload state of the live sessions subscription (set by
  // useSyncInboxSessions). Distinguishes "still loading" from "account has no
  // sessions" — a brand-new account (e.g. App Review's demo login) otherwise
  // sits on the skeleton list forever. Pair with clientStateInitialized so a
  // kill-and-reopen that still has the SQLite cache never looks like a cold
  // load: splash stays up until this is true, and the list then paints from
  // disk even if the live subscription hasn't connected yet.
  const sessionsFirstLoad = useInboxStore((s) => s.liveLoading.sessions);
  // Liveness held after a launch, a wake or a reconnect (web livenessHold.ts):
  // rows show as they last were until a fresh read lands, and this dot says so.
  const catchingUp = useInboxStore((s) => s.livenessHeldAt != null);
  const hydrated = useInboxStore((s) => s.clientStateInitialized);
  const stashSession = useInboxStore((s) => s.stashSession);
  const restoreSession = useInboxStore((s) => s.restoreSession);
  const pinSession = useInboxStore((s) => s.pinSession);
  // Store actions, not the raw convex mutation: the hide data-transition is
  // what triggers the server-side agent teardown, and the store's optimistic
  // move + reconcile keep the row's bucket honest (same path as web).
  const killSessions = useInboxStore((s) => s.killSessions);
  // Which sections are folded: the person's, the same map the desktop reads.
  const collapsedSections = useInboxStore(inboxFoldsOf);
  // The plan rows the "By plan" lens orders by: only while that lens is up.
  const planRows = useInboxStore((s) => (resolveInboxViewMode(s) === "plan" ? s.plans : null));
  const toggleCollapsedSection = useInboxStore((s) => s.toggleCollapsedSection);
  const activeProjectFilter = useInboxStore((s) => s.activeProjectFilter);
  const setActiveProjectFilter = useInboxStore((s) => s.setActiveProjectFilter);
  // Labels ("buckets") + the view-mode preference — all shared web-store state,
  // so filing and filtering stay consistent across phone and desktop.
  const buckets = useInboxStore((s) => s.buckets);
  const bucketAssignments = useInboxStore((s) => s.bucketAssignments);
  const activeBucketFilter = useInboxStore((s) => s.activeBucketFilter);
  const setActiveBucketFilter = useInboxStore((s) => s.setActiveBucketFilter);
  // Scalars off clientState, never the whole singleton — it churns on every
  // draft keystroke synced from any device. inbox_manual_order is an array, so
  // its wake rides a stringified key (ref may flip without content change).
  // Group and Sort (store/inboxArrange): the group decides the sections
  // (viewMode, the structural mode it draws), the sort orders each one.
  const viewMode = useInboxStore((s) => resolveInboxViewMode(s));
  const arrangeSort = useInboxStore((s) => resolveInboxArrange(s).sort);
  const oldestFirst = useInboxStore((s) => resolveInboxArrange(s).oldestFirst);
  const showFavorites = useInboxStore((s) => s.showFavorites);
  // How cards show their subagents and which ones, and each card's line.
  const { subagentFilter, showSubagents, lines: subagentLinesByParent, sectionCounts } = useSubagentLines(placed, coarseNow, viewMode === 'recent' || viewMode === 'time', currentSessionId, held);
  const manualOrderKey = useInboxStore((s) => JSON.stringify(s.clientState?.ui?.inbox_manual_order ?? null));
  const bucketByConv = useMemo(() => convBucketMap(bucketAssignments), [bucketAssignments]);

  // Every row its rank; with the Priority sort, the standing each group orders by.
  const priorityView = useInboxPriorityView(arrangeSort === 'priority');
  const sortPlaceOf = arrangeSort === 'priority' ? priorityView?.placeOf : undefined;
  // One group's rows in the chosen sort (store/inboxArrange), as the desktop's panel and keyboard walk order them.
  const arranged = useCallback(
    (rows: InboxSession[]) => arrangeRows(rows, { sort: arrangeSort, oldestFirst }, { placeOf: sortPlaceOf }),
    [arrangeSort, oldestFirst, sortPlaceOf],
  );

  const { visibleSessions, sorted: sortedAll, subsByParent, questions, pinned, newSessions, needsInput, done, dormant, working, stashed: stashedSessions, dismissed: dismissedOnly, roleSessionsByLead } = placed;
  const activeSessions = useMemo(() => sortedAll.filter((s) => !s.is_deferred), [sortedAll]);

  // The desktop's matcher (store chipFilterOpts): it resolves each session's
  // project and priority rank, so project and Top N terms match too.
  const priorityRanksKey = useInboxStore((s) => (activeProjectFilter ? priorityOrderSig(s) : ''));
  const chipOpts = useMemo(
    () => chipFilterOpts(useInboxStore.getState() as never, bucketByConv),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the filter fields and the ranks' signature are the wake; the body reads the store they describe
    [activeProjectFilter, activeBucketFilter, bucketByConv, priorityRanksKey, sessionsSig],
  );
  const chipMatches = useCallback((s: InboxSession) => chipMatchesSession(s, chipOpts), [chipOpts]);
  const chipFilter = useCallback((items: InboxSession[]) => {
    if (!activeProjectFilter && !activeBucketFilter) return items;
    return items.filter(chipMatches);
  }, [activeProjectFilter, activeBucketFilter, chipMatches]);

  const handleSearchChange = useCallback((text: string) => {
    setSearchQuery(text);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setDebouncedQuery(text.trim());
    }, 300);
  }, []);

  const clearSearch = useCallback(() => {
    setSearchQuery('');
    setDebouncedQuery('');
  }, []);

  const closeSearch = useCallback(() => {
    clearSearch();
    setSearchOpen(false);
  }, [clearSearch]);

  const handleStash = useCallback((conversationId: string) => {
    stashSession(conversationId);
  }, [stashSession]);

  // Close: done looking at it, the web card's one remove (store closeSession).
  // A turn in progress is set aside and finishes; anything else stops and
  // files under Closed, keeping its triggers and queued messages. Close
  // advice is asked beside it (lib/undoBar closeWithAdvice).
  const handleClose = useCallback((conversationId: string) => {
    closeWithAdvice(conversationId);
  }, []);

  const handleRestore = useCallback((conversationId: string) => {
    restoreSession(conversationId);
  }, [restoreSession]);

  const handlePin = useCallback((conversationId: string) => {
    pinSession(conversationId);
  }, [pinSession]);

  // A single kill waits behind the undo bar (lib/undoBar) and stops the agent
  // only when the bar drains, so Undo takes it back whole. Until then the row
  // stays where it is, dimmed.
  const heldKillId = useUndoBar((s) => s.heldKillId);

  const confirmKillAllStashed = useCallback((ids: string[]) => {
    appAlert('Kill all stashed', `Stop every stashed session? (${ids.length})`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Kill', style: 'destructive', onPress: () => killSessions(ids) },
    ]);
  }, [killSessions]);

  // Label filing — the web session-card context menu's "label" half. Picks from
  // existing labels (tap the current one to unfile), creates on the fly, all
  // through the shared store's optimistic actions.
  const openLabelPicker = useCallback((session: InboxSession) => {
    const store = useInboxStore.getState();
    const labels = sortLabels(store.buckets);
    const current = convBucketMap(store.bucketAssignments)[session._id];
    const pick = (bucket: BucketItem) =>
      store.assignSessionToBucket(session._id, bucket._id === current ? null : bucket._id);
    const createAndAssign = () => appPrompt('New label', {
      placeholder: 'Name',
      confirm: 'Create',
      onSubmit: (name) => {
        const trimmed = name.trim();
        if (!trimmed) return;
        const attemptCreate = async () => {
          try {
            await useInboxStore.getState().createBucket(
              { name: trimmed },
              {
                version: 1,
                kind: "assignBucket",
                conversationIds: [session._id],
              },
            );
          } catch (error) {
            if (mobileCreateFailureDisposition(error) === "accepted-pending") {
              showNotice('Label queued until CodeCast reconnects');
              return;
            }
            appAlert(
              "Couldn't create label",
              mobileCreateErrorMessage("label", error),
              [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Retry', onPress: () => void attemptCreate() },
              ],
            );
          }
        };
        void attemptCreate();
      },
    });
    showActionSheet('Label', [
      ...labels.map((b) => ({ label: b.name, selected: b._id === current, onPress: () => pick(b) })),
      { label: 'New label…', onPress: createAndAssign },
    ]);
  }, []);

  // One Kill for every phone surface (the menu, a Stashed row): it asks first
  // when it would cut a turn off or cancel a trigger or a queued message (the
  // web's kill review, as an alert), else goes behind the undo bar.
  const reviewedKillOf = useCallback((session: InboxSession) => {
    const tasks = Object.values(useInboxStore.getState().agentTasks ?? {}) as TaskRow[];
    reviewedKill(session as any, tasks, {
      hold: holdKill,
      ask: (review, confirm) => appAlert(review.title, review.message, [
        { text: review.keep, style: 'cancel' },
        { text: review.confirm, style: 'destructive', onPress: confirm },
      ]),
    });
  }, []);

  const handleSessionLongPress = useCallback((session: InboxSession) => {
    const favoriteLabel = session.is_favorite ? 'Unfavorite' : 'Favorite';
    const toggleFavorite = () => useInboxStore.getState().toggleFavorite(session._id);
    // Same verb as the web card's right-click menu, same store action, so the
    // dot the phone lights is the dot the desktop shows.
    const markUnread = () => useInboxStore.getState().markSessionUnread(session._id);
    const store = useInboxStore.getState();
    const kill = () => reviewedKillOf(session);
    showActionSheet(sessionTitle(session), [
      { label: 'Close', detail: closeDetail(session, store as any, Date.now()), icon: 'x', onPress: () => handleClose(session._id) },
      { label: session.is_pinned ? 'Unpin' : 'Pin', icon: 'map-pin', onPress: () => handlePin(session._id) },
      { label: favoriteLabel, icon: 'star', onPress: toggleFavorite },
      { label: 'Mark unread', icon: 'circle', onPress: markUnread },
      { label: 'Label…', icon: 'tag', onPress: () => openLabelPicker(session) },
      ...workspaceSheetItems(session),
      { label: 'Stash', icon: 'archive', onPress: () => handleStash(session._id) },
      { label: isDimmed(session) ? 'Undim' : 'Dim until something happens', icon: 'sun', onPress: () => store.dimSession(session._id) },
      { label: 'Kill session', icon: 'x-octagon', destructive: true, onPress: kill },
    ]);
  }, [handlePin, handleStash, handleClose, openLabelPicker, reviewedKillOf]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    setTimeout(() => setRefreshing(false), 1000);
  }, []);

  // Which rows are lit, derived once per list render from the same shared
  // predicate web uses — the phone and the desktop cannot disagree.
  const unreadByConv = useMemo(
    () => sessionUnreadMap(useInboxStore.getState()),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the signature IS the dep
    [unreadSig],
  );

  // A row's times read in minutes ("2m ago"), so rows re-render once a
  // minute; placement itself re-runs on the finer clock.
  const rowMinute = Math.floor(coarseNow / 60_000);

  const dormantSplit = useDormantSplit(dormant, coarseNow, chipFilter);
  // The split's under-lines belong to the status sections; other groupings draw rows as before.
  const statusLens = !showFavorites && (viewMode === 'grouped' || viewMode === 'priorities');

  // Schedules in the inbox (mirrors GlobalSessionPanel). The same per-user
  // webList the badges/dock subscribe to (Convex dedupes), partitioned into one
  // row per armed schedule plus the set of sessions absorbed behind those rows
  // (resting loop homes + uneventful runs). All membership rules live in
  // partitionTriggerInbox. schedules_seen_at is read as a scalar off clientState
  // (never the whole singleton), same as showSubagents.
  // Store-fed (StoreSyncBridge mounts useSyncTriggers): the schedule rows
  // paint from the cached roster at boot instead of waiting a round-trip.
  const { tasks: scheduleTaskRows, ready: schedulesReady } = useTriggers();
  const scheduleTasks = (schedulesReady || scheduleTaskRows.length > 0 ? scheduleTaskRows : undefined) as TaskRow[] | undefined;
  const schedulesSeenAt = useInboxStore((s) => s.clientState?.ui?.schedules_seen_at ?? 0);
  const schedulePartition = useMemo(
    () => partitionTriggerInbox(scheduleTasks, visibleSessions, {
      sessionsWithQueuedMessages,
      seenAt: schedulesSeenAt,
      focusedId: currentSessionId,
    }),
    [scheduleTasks, visibleSessions, sessionsWithQueuedMessages, schedulesSeenAt, currentSessionId],
  );
  // The trigger bars under each card, as the ⋯ menu sets them (lib/cardBars).
  const cardBars = useInboxStore((s) => resolveCardBars(s.clientState?.ui as never));
  // Read here once for every row (components/SessionItem InboxRowEnv).
  const reviveByConv = useInboxStore((s) => s.blockedReviveRequestedAt);

  const openRole = useCallback((roleShortId: string) => router.push(`/org/${roleShortId}`), [router]);

  const renderSessionItem = useCallback((s: InboxSession, underParent = false) => {
    const activity = statusLens && !underParent ? dormantSplit.activity.get(s._id) : undefined;
    const row = (
    <SwipeableSessionItem
      key={s._id}
      session={s as SessionData}
      isUnread={!!unreadByConv[s._id]}
      selected={currentId === s._id}
      onPress={openSession}
      onClose={handleClose}
      onLongPress={handleSessionLongPress as (session: SessionData) => void}
      roleSessions={roleSessionsByLead.get(s._id)}
      onOpenRole={openRole}
      clock={rowMinute}
      reviveAt={reviveByConv[s._id]}
      placedBucket={placed.placements.get(s._id)?.bucket}
      placedState={placed.placements.get(s._id)?.work_state}
      pendingSend={pendingSendIds.has(s._id)}
      underParent={underParent}
      priorityRank={priorityView ? priorityView.rankOf(s) : undefined}
      subagents={subagentLinesByParent?.get(s._id)}
      activity={activity}
    />
    );
    // A card's trigger bars; a Dormant card's activity line speaks in their place, as on the desktop.
    const bars = underParent || activity ? [] : cardBarLines(cardTriggerRows(schedulePartition.rows, s), cardBars);
    const card = bars.length ? <RNView key={s._id}>{row}<CardBars lines={bars} /></RNView> : row;
    return s._id === heldKillId
      ? <RNView key={s._id} style={styles.heldKill} pointerEvents="none">{card}</RNView>
      : card;
  }, [openSession, currentId, handleClose, handleSessionLongPress, openRole, rowMinute, reviveByConv, unreadByConv, roleSessionsByLead, heldKillId, placed, pendingSendIds, priorityView, subagentLinesByParent, statusLens, dormantSplit, schedulePartition, cardBars]);

  // Collapsible section — collapse state lives in the shared store's
  // synced folds (inboxFoldsOf). Every section passes the key web's rail gives
  // it (needs_input, done, bucket_<id>, plan_<key>, all), so a section folded
  // on the desktop is folded here.
  // `count` is the chokepoint's section count (flat cards plus members nested
  // under a same-bucket lead) — the header number web, the tally and the CLI
  // agree on; items.length is only the flat cards.
  const renderSection = useCallback((label: string, items: InboxSession[], color?: string, collapseKey?: string, count?: number, lead?: InboxListItem[]): InboxListItem[] => {
    const key = collapseKey ?? label;
    return sectionItems(label, items, { key, collapsed: !!collapsedSections?.[key], color, count, lead, titleOf: sessionTitle });
  }, [collapsedSections]);

  // A decision opens to be answered; a terminal prompt is answered in its session.
  const openDecision = useCallback((item: QueueItem) => {
    if (item.source === 'decide' && item.decisionId) router.push(`/decisions/${item.decisionId}`);
    else openSession(item.conversationId);
  }, [router, openSession]);

  // One heading for every lens: sentence case in the interface face, muted
  // ink, the count beside it, and the section's mark. Folded, it is one short
  // line that names its first rows. Needs you is the one heading that does
  // not fold: it wears the attention colour and has no arrow.
  const yoursColor = useWebColor(SESSION_STATUS.needs_you.color);
  const renderListItem = useCallback<ListRenderItem<InboxListItem>>(({ item }) => {
    if (item.kind === 'row') return renderSessionItem(item.session, item.underParent);
    if (item.kind === 'node') return <>{item.node}</>;
    if (item.kind === 'decision') return <DecisionRow item={item.item} now={coarseNow} onOpen={openDecision} />;
    const { section, label, color, count, collapsed, peek, fixed } = item;
    const yours = section === 'needs_you';
    const status = yours ? 'needs_you' : SECTION_HEADER_STATUS[section];
    const mark = status ? (
      <RNView style={styles.sectionMark}><SessionStatusMark status={status} /></RNView>
    ) : color || fixed ? <RNView style={styles.sectionMark}><RNView style={[styles.sectionDot, { backgroundColor: color ?? Theme.textMuted0 }]} /></RNView> : null;
    if (fixed) {
      return (
        <RNView style={styles.sectionHeader} accessibilityRole="header">
          {mark}
          <RNText style={[styles.sectionTitle, yours && styles.sectionTitleYours, yours && { color: yoursColor }]}>{label}</RNText>
          <RNText style={[styles.sectionCount, yours && styles.sectionCountYours, yours && { color: yoursColor }]}>{count}</RNText>
        </RNView>
      );
    }
    return (
      <TouchableOpacity
        style={[styles.sectionHeader, collapsed && styles.sectionHeaderFolded]}
        onPress={() => { void Haptics.selectionAsync(); toggleCollapsedSection(section); }}
        activeOpacity={0.6}
        accessibilityRole="header"
        accessibilityState={{ expanded: !collapsed }}
      >
        {mark}
        <RNText style={styles.sectionTitle}>{label}</RNText>
        <RNText style={styles.sectionCount}>{count}</RNText>
        {peek ? <RNText style={styles.sectionPeek} numberOfLines={1}>{peek}</RNText> : <RNView style={{ flex: 1 }} />}
        <Feather name={collapsed ? "chevron-right" : "chevron-down"} size={15} color={Theme.textMuted0} />
      </TouchableOpacity>
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- appearance re-reads the palette baked into the heading
  }, [renderSessionItem, toggleCollapsedSection, appearance, coarseNow, openDecision, yoursColor]);

  const filteredPinned = useMemo(() => chipFilter(pinned), [chipFilter, pinned]);
  const filteredNew = useMemo(() => chipFilter(newSessions), [chipFilter, newSessions]);
  const filteredNeedsInput = useMemo(() => chipFilter(needsInput), [chipFilter, needsInput]);
  const filteredDone = useMemo(() => chipFilter(done), [chipFilter, done]);
  const filteredDormant = useMemo(() => chipFilter(dormant), [chipFilter, dormant]);
  const filteredWorking = useMemo(() => chipFilter(working), [chipFilter, working]);
  const { working: filteredDormantWorking, shipping: filteredShipping, sleeping: filteredSleeping } = dormantSplit;
  const railWorking = useMemo(() => (filteredDormantWorking.length ? [...filteredWorking, ...filteredDormantWorking] : filteredWorking), [filteredWorking, filteredDormantWorking]);
  const filteredStashed = useMemo(() => chipFilter(stashedSessions), [chipFilter, stashedSessions]);
  // A stashed card's subagents ride it: they open from its conversation, and
  // "Kill all" names only the rows a kill does not already take down.
  const stashedCards = useMemo(() => hiddenBucketTree(filteredStashed).topLevel, [filteredStashed]);
  const filteredKilled = useMemo(() => chipFilter(dismissedOnly), [chipFilter, dismissedOnly]);

  // Trigger absorption is no longer a client pass (sync-convergence C5): an
  // armed inject trigger or a live loop parks its home in DORMANT as data
  // (armed_trigger_kind / loop_state reach the shared classifier inside the
  // chokepoint), identically on web, mobile and the server. QUESTIONS renders
  // ahead of Needs You — same lift web ships; it was missing here.
  // Each status section in the chosen sort; Pinned keeps the person's own order in every view.
  const filteredQuestions = useMemo(() => chipFilter(questions), [chipFilter, questions]);
  const statusQuestions = useMemo(() => arranged(filteredQuestions), [arranged, filteredQuestions]);
  const statusNew = useMemo(() => arranged(filteredNew), [arranged, filteredNew]);
  const statusNeedsInput = useMemo(() => arranged(filteredNeedsInput), [arranged, filteredNeedsInput]);
  const statusDone = useMemo(() => arranged(filteredDone), [arranged, filteredDone]);
  const statusSleeping = useMemo(() => arranged(filteredSleeping), [arranged, filteredSleeping]);
  const statusWorking = useMemo(() => arranged(railWorking), [arranged, railWorking]);
  const statusShipping = useMemo(() => arranged(filteredShipping), [arranged, filteredShipping]);

  // The decisions in the person's queue, each by its own question: the
  // authored asks web's Decisions section lists (needsYouItems sets the ones
  // a role's lead holds apart). A session parked
  // on a terminal prompt has no question to show here, so it stays a session
  // row in the same block. Narrowed like the rows: under a chip, only those
  // whose session passes it.
  const decisionQueue = useDecisionQueue();
  const decisions = useMemo(() => {
    const asked = decisionQueue.filter((d) => d.source === 'decide');
    if (!activeProjectFilter && !activeBucketFilter) return asked;
    const rows = useInboxStore.getState().sessions as Record<string, InboxSession | undefined>;
    return asked.filter((d) => { const row = rows[d.conversationId] ?? d.session; return !!row && chipMatches(row); });
  }, [decisionQueue, activeProjectFilter, activeBucketFilter, chipMatches]);
  // The block is in the list in the status sections; elsewhere the badge
  // beside the title carries the count.
  const needsYouListed = !showFavorites && (viewMode === 'grouped' || viewMode === 'priorities');

  // The lenses' facts, read the way the desktop panel reads them: the org
  // lenses' sources (goals fed here; tasks, plans, projects and the org tree
  // are fed app-wide), the named machines, the browser tabs.
  useSyncInitiatives();
  useSyncBrowserTabs();
  const lensSig = useInboxStore(orgLensWakeSig as never) as string;
  const lensSources = useMemo(
    () => orgLensSourcesOf(useInboxStore.getState() as never),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- lensSig and sessionsSig are the wake
    [lensSig, sessionsSig],
  );
  const machines = useRosterMachines();
  const axisName = useAxisKeyName();
  const browserTabsRows = useInboxStore((s) => s.browserTabs) as Record<string, BrowserTabRow> | undefined;
  const browserTabsByConv = useMemo(() => browserTabsByConversation(browserTabsRows, coarseNow), [browserTabsRows, coarseNow]);
  // The lens pool, as the desktop's: every active row, pinned ones included
  // (each leads its own group), the asking ones back among the rest.
  const lensRows = useMemo(
    () => [...filteredPinned, ...filteredNew, ...filteredQuestions, ...filteredNeedsInput, ...filteredDone, ...filteredDormant, ...filteredWorking],
    [filteredPinned, filteredNew, filteredQuestions, filteredNeedsInput, filteredDone, filteredDormant, filteredWorking],
  );
  const lensView = useMemo((): LensGroup[] | null => {
    if (showFavorites) return null;
    const st = useInboxStore.getState();
    return lensGroups({
      mode: viewMode,
      rows: lensRows,
      arrange: { sort: arrangeSort, oldestFirst },
      placeOf: sortPlaceOf,
      buckets,
      bucketByConv,
      plan: { plans: planRows ?? undefined, placements: placed.placements, sessions: st.sessions, now: coarseNow },
      org: lensSources,
      namedMachine: (deviceId) => machines.has(deviceId),
      machineName: (deviceId) => axisName(machineChipKey(deviceId)),
      triggerRows: schedulePartition.rows,
      hidden: [...filteredStashed, ...filteredKilled],
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- axisName reads the roster machines already in deps
  }, [showFavorites, viewMode, lensRows, arrangeSort, oldestFirst, sortPlaceOf, buckets, bucketByConv, planRows, placed, coarseNow, lensSources, machines, schedulePartition, filteredStashed, filteredKilled]);
  // Browser: every cached session with a tab open, most recently driven
  // first (or in the chosen sort), whatever its state, the filter narrowing it.
  const browserView = useMemo(
    () => (viewMode === 'browser' && !showFavorites
      ? arranged(groupSessionsByBrowser(Object.values(useInboxStore.getState().sessions).filter(chipMatches), browserTabsByConv))
      : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sessionsSig gates the sessions map
    [viewMode, showFavorites, arranged, chipMatches, browserTabsByConv, sessionsSig],
  );
  // Favorites (the ⋯ menu): the kept sessions, whatever their age or state,
  // pinned first, then by folder, as the desktop's shelf draws them.
  // The kept list, fed while the shelf is up (the desktop's Sidebar feeds it).
  const favoritesList = useQuery(api.conversations.listFavorites, showFavorites ? {} : 'skip');
  useConvexSync(favoritesList, useCallback((list: unknown) => useInboxStore.getState().syncTable('favorites', list as never), []));
  const favoritesSig = useInboxStore((s) => (showFavorites ? ((s.favorites ?? []) as Array<{ _id?: string }>).map((f) => f?._id).join(',') : ''));
  const allFavorites = useMemo(
    () => (showFavorites ? selectFavoriteSessions(useInboxStore.getState().sessions as never, undefined, useInboxStore.getState().favorites as never) as InboxSession[] : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- favoritesSig and sessionsSig are the wake
    [showFavorites, favoritesSig, sessionsSig],
  );

  // What the Group by and Sort by menus offer, from the desktop's availability
  // inputs (GlobalSessionPanel's inboxViewModes call).
  const prioritiesOn = useWorkspaceFeatureState('priorities') === true;
  const arrangeOptions = useMemo(() => {
    const named = computeChipCounts(activeSessions, bucketByConv).machineCounts.filter(([k]) => machines.has(machineIdOfChipKey(k)!));
    return inboxArrangeOptions({
      hasPriorities: prioritiesOn,
      hasLabels: sortLabels(buckets).length > 0,
      hasPlans: activeSessions.some((x) => !!x.active_plan),
      orgLenses: ORG_LENS_MODES.filter((m) => orgLensAvailable(m, activeSessions, lensSources)),
      hasTriggers: schedulePartition.rows.length > 0,
      hasMachines: named.length > 1,
      hasBrowser: browserTabsByConv.size > 0 || viewMode === 'browser',
    });
  }, [prioritiesOn, buckets, activeSessions, bucketByConv, machines, lensSources, schedulePartition, browserTabsByConv, viewMode]);
  // The cards the Filter counts, the desktop's: the asking rows and the
  // status sections' cards (placed.sorted also holds the asking rows).
  const countRows = useMemo(
    () => (showFavorites ? allFavorites : [...questions, ...pinned, ...newSessions, ...needsInput, ...done, ...dormant, ...working]),
    [showFavorites, allFavorites, questions, pinned, newSessions, needsInput, done, dormant, working],
  );

  const listData = useMemo((): InboxListItem[] => {
    const sections: InboxListItem[][] = [];
    if (Object.keys(sessions).length === 0) {
      // Skeletons only for a genuinely cold cache: hydration has landed with
      // no rows AND the live subscription hasn't delivered its first payload
      // (undefined = sync hook not mounted yet). Kill-and-reopen hydrates
      // sessions from SQLite before splash hides, so this branch is not
      // taken. Once the live payload has arrived, an empty collection is a
      // real empty account — not an eternal skeleton.
      if (!hydrated || sessionsFirstLoad !== false) {
        return [{ kind: 'node', key: 'skeleton', node: <SessionListSkeleton /> }];
      }
      return [{ kind: 'node', key: 'empty', node: (
        <RNView style={styles.emptyInbox}>
          <FontAwesome name="inbox" size={32} color={Theme.textMuted0} />
          <RNText style={styles.emptyText}>No sessions yet</RNText>
          <RNText style={styles.emptySubtext}>Sessions you run with the codecast CLI will appear here</RNText>
        </RNView>
      ) }];
    }
    if (activeSessions.length === 0 && !showFavorites) {
      return [{ kind: 'node', key: 'empty', node: (
        <RNView style={styles.emptyInbox}>
          <FontAwesome name="inbox" size={32} color={Theme.textMuted0} />
          <RNText style={styles.emptyText}>Inbox zero</RNText>
          <RNText style={styles.emptySubtext}>All sessions stashed, closed, or idle</RNText>
        </RNView>
      ) }];
    }
    const countOf = (shown: InboxSession[], full: InboxSession[], n: number) =>
      sectionHeaderCount(shown, full, n, showSubagents);
    // A lens group's heading colour, as the desktop marks it.
    const toneColor = (g: LensGroup) => g.tone === 'label' ? labelHexColor(g.label)
      : g.tone === 'other' ? Theme.textMuted0 : g.tone === 'plan' ? '#2dd4bf' : g.tone === 'goal' ? Theme.violet : Theme.cyan;
    // Favorites (the ⋯ menu): the kept sessions, pinned first, then by
    // folder, the filter narrowing them.
    if (showFavorites) {
      const kept = allFavorites.filter(chipMatches);
      if (kept.length === 0) {
        return [{ kind: 'node', key: 'empty', node: (
          <RNView style={styles.emptyInbox}>
            <Feather name="star" size={28} color={Theme.textMuted0} />
            <RNText style={styles.emptyText}>{activeProjectFilter || activeBucketFilter ? 'No favorites here' : 'No favorites yet'}</RNText>
          </RNView>
        ) }];
      }
      sections.push(renderSection('Pinned', kept.filter((x) => x.is_pinned), Theme.magenta, 'favpinned'));
      for (const { name, items } of groupSessionsForLabelView(kept.filter((x) => !x.is_pinned), {}, {}).projectGroups)
        sections.push(renderSection(name, items, name === 'other' ? Theme.textMuted0 : labelHexColor(name), `favproj_${name}`));
      return sections.flat();
    }
    // No groups: one "All" run, by recent activity, by creation (honoring any
    // manual order dragged on desktop), or by priority rank.
    if (viewMode === "recent" || viewMode === "time") {
      const flat = flatViewSessions(sortedAll, subsByParent, {
        mode: arrangeSort === 'priority' ? 'priority' : viewMode,
        priorityPlaceOf: sortPlaceOf,
        showSubagents,
        focusedId: currentSessionId,
        manualOrder: useInboxStore.getState().clientState?.ui?.inbox_manual_order,
        chipMatches,
        oldestFirst,
        // Full rows: the nested ones the filter keeps, as the rail lists them.
        keepSub: showSubagents ? subagentKeepOf(subagentFilter, coarseNow, currentSessionId) : undefined,
      });
      return flatAllItems(flat, subsByParent, { collapsed: !!collapsedSections?.all, color: Theme.cyan, meId: useInboxStore.getState().currentUser?._id?.toString() ?? null, titleOf: sessionTitle });
    }
    // Browser: the sessions with a tab open, one run.
    if (browserView) {
      sections.push(renderSection('Browser', browserView, Theme.cyan, 'browser'));
      return sections.flat();
    }
    // The lenses (label, plan, project, goal, reports, machine, trigger):
    // the active set regrouped, each group in the chosen sort with its pins
    // leading, the folder tier after (lib/inboxLensGroups).
    if (lensView) {
      for (const g of lensView) sections.push(renderSection(g.label, g.items, toneColor(g), g.key));
      return sections.flat();
    }
    // What waits on the person leads, in one block that never folds: each
    // decision in their queue by its question, the sessions that asked
    // outside it, then Needs You's rows. The count is the block's lines.
    sections.push(withSharedBlockers(statusNeedsInput, countOf(statusNeedsInput, needsInput, sectionCounts.needsInput), (g) => <SharedBlockerCard group={g} onOpen={openSession} />, (rows, n, lead) => needsYouItems({ decisions, asking: statusQuestions, rows, count: n, lead, color: Theme.accent })));
    // The header number is the section COUNT while no chip narrows the list
    // and the nested rows are on screen; shared sectionHeaderCount, so this
    // inbox and the web panel can't drift.
    sections.push(renderSection("Pinned", filteredPinned, Theme.magenta, "pinned", countOf(filteredPinned, pinned, sectionCounts.pinned)));
    sections.push(renderSection('New', statusNew, Theme.blue, "new", countOf(statusNew, newSessions, sectionCounts.newSessions)));
    // Then top-down "who acts next": you (Done to review), the agent
    // (Working), a machine (Sleeping) — same order as the web panel.
    sections.push(renderSection("Done", statusDone, Theme.cyan, "done", countOf(statusDone, done, sectionCounts.done)));
    // A card moved out of Dormant takes its nested rows' count along, as web's rail does.
    const keep = showSubagents ? subagentKeepOf(subagentFilter, coarseNow, currentSessionId) : null;
    const moved = (rows: InboxSession[]) => movedWeight(rows, keep, subsByParent, placed.nestedSectionOf);
    const plus = (base: number | undefined, n: number) => (base === undefined ? undefined : base + n);
    sections.push(renderSection("Working", statusWorking, Theme.greenBright, "working", plus(countOf(filteredWorking, working, sectionCounts.working), moved(filteredDormantWorking))));
    const dormantCount = countOf(filteredDormant, dormant, sectionCounts.dormant);
    sections.push(renderSection('Shipping', statusShipping, Theme.textMuted, "shipping", dormantCount === undefined ? undefined : moved(statusShipping)));
    sections.push(renderSection('Sleeping', statusSleeping, Theme.blue, "dormant", plus(dormantCount, -moved([...filteredDormantWorking, ...filteredShipping]))));
    return sections.flat();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sessionsSig gates the sessions map; manualOrderKey gates the getState() manual-order read
  }, [showFavorites, allFavorites, arranged, arrangeSort, sortPlaceOf, browserView, lensView, statusQuestions, activeProjectFilter, activeBucketFilter, activeSessions, sessionsSig, sessionsFirstLoad, hydrated, filteredQuestions, filteredPinned, statusWorking, statusNeedsInput, decisions, statusDone, statusSleeping, statusShipping, filteredWorking, filteredDormant, filteredDormantWorking, filteredShipping, filteredNew, statusNew, renderSection, openSession, viewMode, sortedAll, subsByParent, showSubagents, subagentFilter, oldestFirst, manualOrderKey, currentSessionId, chipMatches, buckets, bucketByConv, sectionCounts, pinned, newSessions, needsInput, done, dormant, working, appearance, unreadByConv, coarseNow, planRows, placed]);

  // The schedules, the stashed and the closed: one line under the list.
  const ListFooter = useMemo(() => (
    <InboxFooter
      triggers={schedulePartition.rows}
      unreadTriggers={schedulePartition.unreadCount}
      stashed={stashedCards}
      closed={filteredKilled}
      heldKillId={heldKillId}
      onOpen={openSession}
      onRestore={handleRestore}
      onKill={reviewedKillOf}
      onKillAllStashed={() => confirmKillAllStashed(killAllIds(filteredStashed))}
    />
  ), [schedulePartition, filteredStashed, stashedCards, filteredKilled, openSession, handleRestore, confirmKillAllStashed, heldKillId, reviewedKillOf]);

  // What the inbox is narrowed to, named in the title with its mark: the
  // filter picked in the Filter menu, else the Favorites shelf. The clear
  // mark beside it goes back to the whole inbox.
  const face = useFilterFace();
  const clearFilter = useCallback(() => {
    void Haptics.selectionAsync();
    if (activeBucketFilter || activeProjectFilter) {
      setActiveBucketFilter(null);
      setActiveProjectFilter(null);
    } else useInboxStore.getState().setShowFavorites(false);
  }, [activeBucketFilter, activeProjectFilter, setActiveBucketFilter, setActiveProjectFilter]);
  // The number beside the title: under a filter, the cards it holds, counted
  // as the Filter menu's row counted them (lib/inboxFilterMenu pickCount);
  // else what the headings under it add up to.
  const shownCount = useMemo(
    () => (face ? countFilterMatches(countRows, useInboxStore.getState() as never, bucketByConv) : showFavorites ? allFavorites.length : listHeaderTotal(listData)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- chipOpts wakes on every filter and rank change
    [face?.name, countRows, bucketByConv, showFavorites, allFavorites, listData, chipOpts],
  );

  // Pull-to-reveal: the list opens scrolled past a search row that sits above
  // its first section, so a short pull shows it and a longer one refreshes.
  const SEARCH_REVEAL_HEIGHT = 44;
  // The conversation's slide-out has no such row: a short list there showed
  // it for good, under a header that already has the magnifier.
  const searchRow = !panel && !searchOpen;
  const [listHeight, setListHeight] = useState(0);
  const listRef = useRef<FlatList<InboxListItem>>(null);
  const onViewableItemsChanged = useViewableOwnerCards<InboxListItem>();
  // contentOffset applies only at mount, before the list is measured, so a
  // short list would open with the search row showing. Tuck it once the list
  // has a height, and again whenever a new filter replaces the rows.
  useEffect(() => {
    if (listHeight > 0 && searchRow) listRef.current?.scrollToOffset({ offset: SEARCH_REVEAL_HEIGHT, animated: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-tuck on measure and on a filter change only
  }, [listHeight > 0, activeProjectFilter, activeBucketFilter]);

  return (
    <InboxRowEnvProvider viewableOwners>
    <SafeAreaView style={styles.container} edges={panel ? ['top', 'bottom', 'left'] : ['top']}>
      <RNView style={styles.header}>
        {/* The ☰ opens the app menu. In a conversation's panel the menu sits
            behind the tabs, so it leaves for the inbox tab with it open. */}
        <MenuButton onPress={panel ? onOpenMenu : undefined} />
        {face || showFavorites ? (
          <RNView style={styles.filterTitle}>
            {face ? <FilterMark axisKey={face.axisKey} label={face.label} size={16} /> : <Feather name="star" size={16} color={Theme.textMuted} />}
            <RNText style={[styles.headerTitle, styles.headerTitleShrink]} numberOfLines={1} onPress={panel ? onExit : undefined}>{face ? face.name : 'Favorites'}</RNText>
            {!isSearching && <RNText style={styles.headerCount}>{shownCount}</RNText>}
            <TouchableOpacity onPress={clearFilter} hitSlop={10} accessibilityLabel={face ? 'Clear filter' : 'Leave favorites'}>
              <Feather name="x-circle" size={17} color={Theme.textMuted0} />
            </TouchableOpacity>
          </RNView>
        ) : (
          <>
            <RNText style={styles.headerTitle} onPress={panel ? onExit : undefined}>Inbox</RNText>
            {shownCount > 0 && !isSearching && <RNText style={styles.headerCount}>{shownCount}</RNText>}
          </>
        )}
        {catchingUp && !isSearching && (
          <RNView accessible accessibilityLabel="Syncing">
            <LivePulse color={Theme.cyan} size={6} />
          </RNView>
        )}
        {/* Title-side badges (counts that link elsewhere) sit here; the
            panel's narrow header moves them down beside the order. */}
        {!isSearching && !needsYouListed && <DecisionsBadge />}
        <RNView style={{ flex: 1 }} />
        {!searchOpen && (
          <TouchableOpacity
            style={styles.headerIconBtn}
            onPress={() => setSearchOpen(true)}
            activeOpacity={0.6}
            hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
            accessibilityLabel="Search conversations"
          >
            <Feather name="search" size={19} color={Theme.text} />
          </TouchableOpacity>
        )}
      </RNView>

      {!isSearching && (
        <InboxControls
          groups={arrangeOptions.groups}
          sorts={arrangeOptions.sorts}
          countRows={countRows}
          bucketByConv={bucketByConv}
          subsByParent={subsByParent}
          compact={panel}
        />
      )}

      {(searchOpen || searchQuery.length > 0) && (
        <RNView style={styles.searchContainer}>
          <RNView style={styles.searchBarRow}>
            <RNView style={styles.searchInputRow}>
              <FontAwesome name="search" size={14} color={Theme.textMuted0} style={{ marginRight: 8 }} />
              <TextInput
                style={styles.searchInput}
                value={searchQuery}
                onChangeText={handleSearchChange}
                placeholder='Search sessions... "phrases", file: pr: commit:'
                placeholderTextColor={Theme.textMuted0}
                returnKeyType="search"
                autoCorrect={false}
                autoCapitalize="none"
                autoFocus
              />
              {searchQuery.length > 0 && (
                <TouchableOpacity onPress={clearSearch} hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}>
                  <FontAwesome name="times-circle" size={16} color={Theme.textMuted0} />
                </TouchableOpacity>
              )}
            </RNView>
            <TouchableOpacity onPress={closeSearch} hitSlop={{ top: 10, bottom: 10, left: 6, right: 10 }}>
              <RNText style={styles.searchCancel}>Cancel</RNText>
            </TouchableOpacity>
          </RNView>
        </RNView>
      )}

      {isSearching ? (
        <SearchErrorBoundary resetKey={debouncedQuery}>
          <SearchResults
            query={searchQuery}
            onOpenSession={openSession}
          />
        </SearchErrorBoundary>
      ) : (
        <FlatList
          ref={listRef}
          data={listData}
          keyExtractor={inboxItemKey}
          renderItem={renderListItem}
          onViewableItemsChanged={onViewableItemsChanged}
          initialNumToRender={FIRST_PAINT_ROWS}
          maxToRenderPerBatch={10}
          windowSize={7}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={onRefresh}
              tintColor={Theme.textMuted}
            />
          }
          onLayout={(e) => setListHeight(e.nativeEvent.layout.height)}
          // At least a screen plus the search row tall, so even a short list
          // opens with the row tucked above it.
          contentContainerStyle={[activeSessions.length === 0 ? styles.emptyList : styles.listContent, { minHeight: listHeight + (searchRow ? SEARCH_REVEAL_HEIGHT : 0) }]}
          contentOffset={searchRow ? { x: 0, y: SEARCH_REVEAL_HEIGHT } : undefined}
          showsVerticalScrollIndicator={false}
          ListHeaderComponent={!searchRow ? null : (
            <TouchableOpacity style={styles.searchReveal} onPress={() => setSearchOpen(true)} activeOpacity={0.7}>
              <FontAwesome name="search" size={13} color={Theme.textMuted0} />
              <RNText style={styles.searchRevealText}>Search all conversations</RNText>
            </TouchableOpacity>
          )}
          ListFooterComponent={ListFooter}
        />
      )}
      {panel && <AreaBar onOpenSession={openSession} />}

    </SafeAreaView>
    </InboxRowEnvProvider>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Theme.bg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.sm,
    backgroundColor: Theme.bg,
    gap: 8,
  },
  headerTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: Theme.text,
  },
  headerTitleShrink: {
    flexShrink: 1,
  },
  // The open count beside the title: a quiet figure, so the eye goes to the
  // rows that wait rather than the total.
  headerCount: {
    fontSize: 15,
    fontWeight: '500',
    color: Theme.textMuted0,
    fontVariant: ['tabular-nums'],
  },
  filterTitle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    flexShrink: 1,
  },
  headerIconBtn: {
    width: 34,
    height: 30,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerIconBtnActive: {
    backgroundColor: Theme.bg,
  },
  searchBarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  searchCancel: {
    fontSize: 14,
    color: Theme.blue,
  },
  searchReveal: {
    height: 44,
    marginHorizontal: Spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  searchRevealText: {
    fontSize: 14,
    color: Theme.textMuted0,
  },
  listContent: {
    paddingBottom: Spacing.lg,
  },
  emptyList: {
    flexGrow: 1,
  },
  emptyInbox: {
    alignItems: 'center',
    paddingVertical: 60,
    gap: 8,
  },
  emptyText: {
    fontSize: 17,
    fontWeight: '600',
    color: Theme.textMuted,
  },
  emptySubtext: {
    fontSize: 14,
    color: Theme.textMuted0,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: Spacing.lg,
    paddingTop: 18,
    paddingBottom: 6,
    backgroundColor: Theme.bg,
  },
  sectionDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  sectionMark: { width: 10, alignItems: 'center' },
  sectionTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: Theme.textMuted,
  },
  sectionCount: {
    fontSize: 13,
    color: Theme.textMuted0,
    fontVariant: ['tabular-nums'],
  },
  // A folded section is one line a finger can hit, the same height each.
  sectionHeaderFolded: {
    paddingTop: 0,
    paddingBottom: 0,
    minHeight: 44,
  },
  sectionPeek: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    color: Theme.textMuted0,
  },
  // Needs you: the one heading in the attention colour.
  sectionTitleYours: {
    fontWeight: '700',
  },
  sectionCountYours: {
    fontWeight: '600',
  },
  // A row whose kill is waiting behind the undo bar.
  heldKill: { opacity: 0.4 },
  searchContainer: {
    backgroundColor: Theme.bgAlt,
    paddingHorizontal: Spacing.md,
    paddingTop: Spacing.xs,
    paddingBottom: Spacing.xs,
  },
  searchInputRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Theme.bg,
    borderRadius: 10,
    paddingHorizontal: Spacing.md,
    height: 34,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    color: Theme.text,
    paddingVertical: 0,
  },
  conversationMeta: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  metaText: {
    fontSize: 12,
    color: Theme.textMuted,
  },
  metaSeparator: {
    color: Theme.textMuted0,
    marginHorizontal: 4,
    fontSize: 12,
  },
}));
