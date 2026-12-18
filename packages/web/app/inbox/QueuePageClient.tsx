import { withInboxView } from "../../lib/inboxViewHistory";
import { useState, useCallback, useRef, memo, useMemo, Suspense, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { useBoundedDeferredValue } from "../../hooks/useBoundedDeferredValue";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useEventListener } from "../../hooks/useEventListener";
import { useMissingSessionLookup } from "../../hooks/useMissingSessionRow";
import { SessionPrewarm } from "../../components/SessionPrewarm";
import { useRouter, useSearchParams } from "next/navigation";
import { useTabActive } from "../../hooks/usePagePresence";
import { useComposeLink } from "../../hooks/useComposeLink";
import { urlSessionId } from "../../lib/pathLabel";
import { blankFate, isDroppedBlankEntry, poppedSessionTarget, sessionHistoryWrite } from "../../lib/sessionHistoryEntry";
import { ConversationUnavailable } from "../../components/ConversationUnavailable";
import { Id } from "@codecast/convex/convex/_generated/dataModel";
import { DashboardLayout } from "../../components/DashboardLayout";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { ConversationPlaceholder } from "../../components/ConversationPlaceholder";
import { ConversationDiffLayout, type ConversationDiffLayoutProps } from "../../components/ConversationDiffLayout";
import type { ConversationData } from "../../components/conversation/types";
import { useConversationMessages } from "../../hooks/useConversationMessages";
import { useInboxStore, useTrackedStore, isConvexId, sortSessions, sessionsWakeSig, ensureHydrated, resolveInboxHome, viewerCommandsSession } from "../../store/inboxStore";
import { freshHomeLaunchPending } from "../../store/viewNav";
import { FleetBoard, InboxHomeToggle } from "../../components/FleetBoard";
import { ConversationSharePopover } from "../../components/ConversationSharePopover";
import { SessionErrorBanner, SessionResumeBanner } from "../../components/SessionErrorBanner";
import { CloudPlacementStrip } from "../../components/CloudPlacementStrip";
import { ActivityFeed } from "../../components/ActivityFeed";
import { EmptyState } from "../../components/EmptyState";
import { useFirstRun } from "../../lib/firstRun";
import { PlanContextPanel } from "../../components/PlanContextPanel";
import { usePriorityPinLine } from "../../hooks/usePriorityPinLine";
import { threadStateShown } from "@codecast/shared/contracts/threadState";
import { TriggerContextPanel } from "../../components/TriggerContextPanel";
import { stashAfterSend } from "../../store/undoActions";
import { isParkedDispatchError } from "../../store/mutativeMiddleware";
import { useTitlebarHead } from "../../hooks/useTitlebarHead";
import { devRenderCount } from "../../lib/devRenderCount";
import { InboxShortcuts } from "../../components/inbox/InboxEffects";
import { useOrgScope, useSyncOrgTreeFeeder } from "../../hooks/useSyncOrgTree";
import { WorkspaceScopeProvider } from "../../hooks/useWorkspaceScope";
import { activeWorkspaceKey, activeWorkspaceKeyOf } from "../../lib/workspaceScope";
import { useSeedOwnership } from "../../hooks/useSeedOwnership";
import { bootstrapCut, windowConversationSince, type WindowedConversation } from "../../lib/anchorWindow";
import { standingRoleIdOf } from "../../lib/sessionIdentity";
import { settleSessionViewAsk, useSessionViewAsk } from "../../lib/sessionViewVisit";
import { requestSessionRestart } from "../../lib/sessionCommands";
import { RolePageControl } from "../../components/org/scope/SeatHead";
import { windowOrgTree } from "../../store/orgSlice";
import { lazyNamed } from "../../lib/lazyNamed";

// The role page is a whole surface (the board's tabs, the org tree feeder), so
// the inbox loads it only when a seat is opened. The dynamic import also keeps
// the two modules out of a static cycle: the role page mounts InboxConversation.
const ScopePageInner = lazyNamed(() => import("../../components/org/scope/ScopePage"), "ScopePageInner");

/** What the role page asks of the pane when the session is a role's standing
 *  session (initiatives-projects-role-page.md I3). The pane stays the session
 *  page: its banners, share control, context panels and every header action
 *  are the same ones. The seat changes how the transcript reads (the agent
 *  talking to the person, under the role's lead), and its header is the
 *  session header with the role's face and name in the title's place and the
 *  role's own controls (its menu, the panel beside it) at the end. */
export type SeatConversation = {
  layout: Pick<ConversationDiffLayoutProps, "leadNode" | "leadPinned" | "stickyPrompt" | "initialDensity" | "foldWorkingTurns" | "composerPlaceholder" | "composerNode" | "hideDiff">;
  /** The person may talk to the seat (host, parent or admin): see useSeedOwnership. */
  seedOwnership: boolean;
  onSessionView: () => void;
  /** What the hosting page puts in the session header: `title` replaces the
   *  session's title, `end` sits before the pane's own end controls. */
  head: { title: ReactNode; end: ReactNode };
};

export const InboxConversation = memo(function InboxConversation({ sessionId: liveSessionId, isIdle, onSendAndAdvance, onSendAndDismiss, lastUserMessage, sessionError, onBack, targetMessageId, targetNonce, targetTimestamp, highlightQuery, onClearHighlight, seat, headerEnd, autoFocusInput = true, diffOnlyWithChanges, hideHeaderTitle }: { sessionId: string; isIdle: boolean; onSendAndAdvance?: () => void; onSendAndDismiss?: () => void; lastUserMessage?: string | null; sessionError?: string; onBack?: () => void; targetMessageId?: string; targetNonce?: number; targetTimestamp?: number; highlightQuery?: string; onClearHighlight?: () => void; seat?: SeatConversation; headerEnd?: ReactNode; autoFocusInput?: boolean; diffOnlyWithChanges?: boolean; hideHeaderTitle?: boolean }) {
  devRenderCount("InboxConversation2");
  // Non-blocking switch: the heavy work of a session switch is mounting the new
  // conversation's message tree (every block keyed by msg._id unmounts/remounts,
  // re-parsing markdown). Defer the id the BODY renders from so a switch stays
  // interruptible — React keeps the previous conversation painted and
  // interactive while it mounts the next one at transition priority, instead of
  // freezing the main thread on one synchronous render. The parent's sidebar
  // highlight still moves instantly off the live id. Renaming the prop to
  // liveSessionId means every existing reference below reads the deferred value,
  // so the whole pane (body + banners + resume target) stays self-consistent and
  // swaps atomically when the next conversation is ready. Bounded: a session
  // streaming on screen re-renders this pane on every message, and each of
  // those renders restarts the deferred mount, so a plain useDeferredValue
  // never lands and the pane stays on the old conversation.
  const sessionId = useBoundedDeferredValue(liveSessionId);
  const {
    conversation,
    hasMoreAbove,
    hasMoreBelow,
    isLoadingOlder,
    isLoadingNewer,
    loadOlder,
    loadNewer,
    jumpToStart,
    jumpToEnd,
    jumpToTimestamp,
    effectiveTargetMessageId,
    isJumpingToTarget,
    targetMode,
  } = useConversationMessages(sessionId, targetMessageId, undefined, targetTimestamp, targetNonce);

  const convCommand = useInboxStore((s) => s.convCommand);
  const [resumeState, setResumeState] = useState<"idle" | "resuming" | "sent" | "failed">("idle");
  const forceRestartAttemptedRef = useRef(false);
  const [_trackedSessionId, _setTrackedSessionId] = useState(sessionId);
  if (_trackedSessionId !== sessionId) {
    _setTrackedSessionId(sessionId);
    setResumeState("idle");
    forceRestartAttemptedRef.current = false;
  }

  useWatchEffect(() => {
    if (!isIdle && (resumeState === "sent" || resumeState === "resuming")) {
      setResumeState("idle");
      forceRestartAttemptedRef.current = false;
    }
  }, [isIdle, resumeState]);

  useWatchEffect(() => {
    if (resumeState !== "sent") return;
    const timeout = setTimeout(async () => {
      if (!forceRestartAttemptedRef.current && isConvexId(sessionId)) {
        forceRestartAttemptedRef.current = true;
        try {
          await requestSessionRestart(sessionId);
          setResumeState("sent");
        } catch (err) {
          // The outbox owns delivery now. Stay in the pending recovery state;
          // a later response-dependent redirect cannot be fabricated here.
          if (isParkedDispatchError(err)) return;
          setResumeState("failed");
        }
      } else {
        setResumeState("failed");
      }
    }, 45_000);
    return () => clearTimeout(timeout);
  }, [resumeState, sessionId, convCommand]);

  // `leave_out` answers a cloud placement whose context was over the cap.
  const handleManualResume = useCallback((extra?: { leave_out?: string[] }) => {
    setResumeState("resuming");
    convCommand(sessionId, "resumeSession", extra?.leave_out ? { leave_out: extra.leave_out } : undefined)
      .then(() => setResumeState("sent"))
      .catch((err) => {
        if (isParkedDispatchError(err)) {
          setResumeState("sent");
          return;
        }
        setResumeState("failed");
      });
  }, [sessionId, convCommand]);

  const convId = (conversation?._id ?? sessionId) as Id<"conversations">;
  useSeedOwnership(sessionId, !!seat?.seedOwnership);
  const isOwnSession = !!conversation && (!!seat?.seedOwnership || (conversation as any).is_own !== false);
  // Resume is a daemon command: only the session's runner or second-party
  // owner may send it (commandsSession), a narrower set than is_own.
  const meId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const canCommand = isOwnSession && viewerCommandsSession(conversation as any, meId);
  // A seat opens on the agent talking to the person: its provisioning prompt,
  // and whatever came before it, fold into one row at the top
  // (scopes-and-feed.md F4.1). They are still the session's context, so the
  // row opens them in place. A deep link to a message keeps the whole window,
  // because its target may sit above the cut.
  const [earlierOpenFor, setEarlierOpenFor] = useState<string | null>(null);
  const earlierOpen = earlierOpenFor === sessionId;
  const cut = useMemo(
    () => (seat && !targetMessageId ? windowConversationSince(conversation as WindowedConversation | null, bootstrapCut(conversation as WindowedConversation | null)) : null),
    [seat, targetMessageId, conversation],
  );
  const shown = earlierOpen ? null : cut;
  const earlierCount = cut?.reachedStart ? (cut.conversation.loaded_start_index ?? 0) - ((conversation as any)?.loaded_start_index ?? 0) : 0;
  const seatLead = seat?.layout.leadNode;
  const leadNode = useMemo(
    () => (earlierCount > 0
      ? <>{seatLead}<SeatEarlier count={earlierCount} open={earlierOpen} onToggle={() => setEarlierOpenFor(earlierOpen ? null : sessionId)} /></>
      : seatLead),
    [seatLead, earlierCount, earlierOpen, sessionId],
  );
  const seatTitle = seat?.head.title;
  const seatEnd = seat?.head.end;
  const paneHeaderEnd = useMemo(() => (seatEnd ? <div className="flex items-center gap-0.5">{seatEnd}{headerEnd}</div> : headerEnd), [seatEnd, headerEnd]);
  // Element props for the memoized ConversationView: built once per input
  // change, not per render, or the memo below it never holds.
  const shareControls = useMemo(
    () => conversation ? <ConversationSharePopover conversation={conversation} canManage={isOwnSession} /> : null,
    [conversation, isOwnSession],
  );
  const activePlanId = (conversation as any)?.active_plan_id;
  const convSessionId = (conversation as any)?.session_id;
  const agentTaskId = (conversation as any)?.agent_task_id;
  // A session bound to its priority's own plan already names that priority in
  // the line under its pinned state: a plan chip of the same name in the
  // header would show it twice, so the line stands alone while it shows.
  const priorityLine = usePriorityPinLine(convId);
  const planIsPriorityLine = !!activePlanId && priorityLine?.plan_id === String(activePlanId)
    && threadStateShown(conversation as any, (conversation as any)?.message_count ?? 0);
  const planChipId = planIsPriorityLine ? null : activePlanId;
  const subHeaderContent = useMemo(() => <>
    {/* Every viewer of the conversation sees its triggers, a teammate's
        session included: webListForConversation returns foreign rows and
        the verbs authorize by conversation access. */}
    <TriggerContextPanel
      key={convId}
      conversationId={convId}
      sessionId={convSessionId}
      agentTaskId={agentTaskId}
    />
    {planChipId && <PlanContextPanel planId={planChipId} />}
    {/* A run's own session shows its run as the flow strip under the header (SessionFlowContext), never a second rail chip. */}
  </>, [convId, convSessionId, agentTaskId, planChipId]);

  if (!conversation) {
    return <ConversationPlaceholder id={sessionId} />;
  }

  return (
    <div className="relative h-full flex flex-col" data-seat={seat ? "" : undefined}>
      {canCommand && (
        <SessionResumeBanner
          resumeState={resumeState}
          onResume={handleManualResume}
        />
      )}
      {isOwnSession && <CloudPlacementStrip sessionId={sessionId} />}
      {isOwnSession && sessionError && resumeState === "idle" && (
        <SessionErrorBanner
          // Remount per session: the dismiss state is keyed by error TEXT, and
          // two sessions can fail with the identical message.
          key={conversation._id}
          error={sessionError}
          sessionId={sessionId}
          projectPath={conversation.project_path || conversation.git_root}
          ownerDeviceId={(conversation as any).owner_device_id}
          onResume={canCommand ? handleManualResume : undefined}
        />
      )}
      <div className="flex-1 min-h-0">
        <ConversationDiffLayout
          conversation={(shown?.conversation ?? conversation) as ConversationData}
          embedded
          {...seat?.layout}
          diffOnlyWithChanges={diffOnlyWithChanges}
          hideHeaderTitle={hideHeaderTitle || !!seatTitle}
          leadNode={leadNode}
          headerLeft={seatTitle}
          headerEnd={paneHeaderEnd}
          headerExtra={shareControls}
          hasMoreAbove={hasMoreAbove && !shown?.reachedStart}
          hasMoreBelow={hasMoreBelow}
          isLoadingOlder={isLoadingOlder}
          isLoadingNewer={isLoadingNewer}
          onLoadOlder={loadOlder}
          onLoadNewer={loadNewer}
          onJumpToStart={jumpToStart}
          onJumpToEnd={jumpToEnd}
          onJumpToTimestamp={jumpToTimestamp}
          isOwner={isOwnSession}
          onSendAndAdvance={isOwnSession ? onSendAndAdvance : undefined}
          onSendAndDismiss={isOwnSession ? onSendAndDismiss : undefined}
          autoFocusInput={autoFocusInput}
          backHref="/inbox"
          onBack={onBack}
          targetMessageId={effectiveTargetMessageId}
          targetNonce={targetNonce}
          isJumpingToTarget={isJumpingToTarget}
          liveTail={!targetMode}
          highlightQuery={highlightQuery}
          onClearHighlight={onClearHighlight}
          fallbackStickyContent={isOwnSession ? lastUserMessage : undefined}
          subHeaderContent={subHeaderContent}
        />
      </div>
    </div>
  );
});

export type InboxConversationProps = React.ComponentProps<typeof InboxConversation>;

/** The seat's history above its provisioning prompt, folded to one row: the
 *  role's brief, and the earlier work of an agent the role was seated on. */
function SeatEarlier({ count, open, onToggle }: { count: number; open: boolean; onToggle: () => void }) {
  const what = count === 1 ? "The role's brief" : `The role's brief and ${count - 1} earlier ${count === 2 ? "message" : "messages"}`;
  return (
    <button type="button" onClick={onToggle} className="w-full flex items-center gap-1.5 px-4 py-1 text-left text-meta border-t transition-colors hover:bg-sol-bg-highlight/40" style={{ color: "var(--sol-text-dim)", borderColor: "color-mix(in srgb, var(--sol-border) 18%, transparent)" }} aria-expanded={open} data-seat-earlier={open ? "open" : "folded"}>
      <ChevronRight className={`w-3 h-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
      {open ? `Hide ${what.charAt(0).toLowerCase()}${what.slice(1)}` : what}
    </button>
  );
}

/** The pane's own props, handed through the role page to the conversation it
 *  mounts, plus the way out to the plain view. */
export type SeatSession = Omit<InboxConversationProps, "seat"> & { onSessionView: () => void };

/**
 * What opening a session renders (initiatives-projects-role-page.md I3). A
 * role's standing session is the role page: the conversation with the scope
 * beside it, in place, at the session's own address. Every way a session
 * opens (a card, the chart, a pill, the palette, a link) ends in this pane, so
 * the rule lives here once. A hand is a session and keeps the session page.
 *
 * "Session view" is a view, not a setting: it lasts until the person leaves
 * this session, and the next open is the role page again. A page that is not
 * this pane (the role's own route, an initiative) asks for it through
 * lib/sessionViewVisit; the ask is read at mount, on a session change, and
 * when it lands while this pane already shows the seat.
 *
 * The stage pane and the pop out window mount this too, with their own end
 * controls in `headerEnd`, so a seat is the role page there as well.
 */
export function SessionPage(props: InboxConversationProps) {
  const { sessionId, headerEnd } = props;
  const roleId = useInboxStore((s) => {
    const row = s.sessions[sessionId];
    return row ? standingRoleIdOf(row) : null;
  });
  // The role page paints from the org tree, and the window's tree is the
  // active workspace's. A seat of another workspace holds the tree to its own
  // while it is on screen, the way /line holds its workspace, so a Union role
  // opens as its page from the Codecast inbox. Only the active tab holds it:
  // a background tab never moves the org the rest of the window reads.
  const isActiveTab = useTabActive();
  const seatKey = useInboxStore((s) => {
    const row = s.sessions[sessionId];
    return roleId && row ? activeWorkspaceKey(row.team_id, s.currentUser?._id ? String(s.currentUser._id) : null) : null;
  });
  const activeKey = useInboxStore(activeWorkspaceKeyOf);
  const foreignKey = isActiveTab && seatKey && seatKey !== activeKey ? seatKey : null;
  useOrgScope(foreignKey);
  const feed = useSyncOrgTreeFeeder(undefined, !!roleId);
  // While the seat's own tree is on its way the held one is another
  // workspace's: wait for it rather than flash the plain session. A feed that
  // fails or is refused ends the wait, and the seat stays a plain session.
  const awaitingTree = useInboxStore((s) => !!foreignKey && `${s.orgTree?.workspace?.kind}:${s.orgTree?.workspace?.id}` !== foreignKey) && !feed.error && !feed.refused;
  // A seat whose role the tree does not hold (one the viewer cannot read, or a
  // cold cache still filling) stays a plain session rather than a page that
  // says it cannot find the role.
  const roleKnown = useInboxStore((s) => !!roleId && !!windowOrgTree(s)?.roles.some((r) => r._id === roleId));
  const ask = useSessionViewAsk(sessionId);
  const [visit, setVisit] = useState(() => ({ sessionId, plain: ask != null, ask }));
  // A new session, or a new ask for the one on screen: this visit's answer.
  if (visit.sessionId !== sessionId || (ask != null && ask !== visit.ask)) setVisit({ sessionId, plain: ask != null, ask });
  useWatchEffect(() => { if (ask != null) settleSessionViewAsk(sessionId); }, [ask, sessionId]);
  const plain = visit.sessionId === sessionId && visit.plain;
  const setPlain = useCallback((next: boolean) => setVisit((v) => ({ ...v, sessionId, plain: next })), [sessionId]);
  const onSessionView = useCallback(() => setPlain(true), [setPlain]);
  const plainHeaderEnd = useMemo(
    () => (roleId && roleKnown ? <><RolePageControl onRolePage={() => setPlain(false)} />{headerEnd}</> : headerEnd),
    [roleId, roleKnown, setPlain, headerEnd],
  );

  if (roleId && !plain && awaitingTree) return <ConversationPlaceholder id={sessionId} />;
  if (roleId && roleKnown && !plain) {
    return (
      <WorkspaceScopeProvider value={foreignKey}>
        <Suspense fallback={<ConversationPlaceholder id={sessionId} />}>
          <ScopePageInner id={roleId} session={{ ...props, onSessionView }} />
        </Suspense>
      </WorkspaceScopeProvider>
    );
  }
  return <InboxConversation {...props} headerEnd={plainHeaderEnd} />;
}

// SessionCard moved to GlobalSessionPanel.tsx as part of the shared SessionListPanel

export function QueuePageClient() {
  const searchParams = useSearchParams();
  const homeTitlebarRef = useTitlebarHead<HTMLDivElement>();
  // When this inbox lives inside a tab, only the ACTIVE tab owns global view
  // state (currentSessionId, the URL, the sidebar highlight). A background tab
  // stays mounted but renders FROZEN on its own ?s= param so its conversation
  // and scroll position survive untouched until it's brought forward again.
  // Outside the tab shell (web standalone), there's no context → always active.
  const isActiveTab = useTabActive();
  // `/inbox?compose=…`: a link from outside opens the new-session composer
  // with its draft (lib/composeLink).
  useComposeLink(isActiveTab);

  // The session rail's route defaults (auto-open on entering the inbox) live
  // in DashboardLayout's navigation effects, gated so a tab switch — which
  // mounts this pane lazily on first activation — never reshapes the frame.

  // Wake on STRUCTURAL session change (membership/bucket/order), never on the
  // ~1s liveness heartbeat: the raw s.sessions ref flips on every tick, and this
  // page was measured re-sorting the whole never-prune cache per flip. Every use
  // below is presence checks and ordering — all covered by the signature; field
  // freshness rides the next structural render. See store/wakeSig.ts.
  const trackedSessions = useTrackedStore([s => sessionsWakeSig(s.sessions)]);
  const sessions = trackedSessions.sessions;
  const clientStateInitialized = useInboxStore((s) => s.clientStateInitialized);
  // No machine and no conversation (lib/firstRun.ts); the string stays
  // stable across heartbeat churn on currentUser.
  const showFirstRun = useFirstRun() === "yes";
  // A first run with no team, before the person has walked the setup flow:
  // that flow is the start (/start), so the inbox hands them to it once.
  // Finishing or skipping it stamps setup_done_at.
  const sendToSetup = useInboxStore((s) =>
    showFirstRun && s.clientStateInitialized && !s.clientState.ui?.setup_done_at
    && !(s.currentUser as any)?.team_id && (s.teams ?? []).length === 0);
  const currentSessionId = useInboxStore((s) => s.currentSessionId);
  const advanceToNext = useInboxStore((s) => s.advanceToNext);
  const setCurrentSession = useInboxStore((s) => s.setCurrentSession);
  const navigateToSession = useInboxStore((s) => s.navigateToSession);
  const viewingDismissedId = useInboxStore((s) => s.viewingDismissedId);
  const setViewingDismissedId = useInboxStore((s) => s.setViewingDismissedId);
  const touchMru = useInboxStore((s) => s.touchMru);
  const showMySessions = useInboxStore((s) => s.showMySessions);
  const setShowMySessions = useInboxStore((s) => s.setShowMySessions);
  // Which surface the inbox home shows: the fleet board (default) or the
  // chronological feed. Persisted per-user (stamped LWW).
  const inboxHome = useInboxStore((s) => resolveInboxHome(s.clientState.ui));
  // Sorted once per structural change (the same signature this component
  // wakes on): sorting every row classifies each one, and the sessions
  // object is new on every heartbeat, so any other re-render re-sorted all.
  const sessionsSig = sessionsWakeSig(sessions);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const sortedSessions = useMemo(() => sortSessions(sessions), [sessionsSig]);


  const isPopstateRef = useRef(false);
  const lastAppliedParamId = useRef<string | null>(null);
  const paramProcessedRef = useRef(!searchParams.get("s"));

  const injectSession = useInboxStore((s) => s.injectSession);

  // ID we're trying to navigate to that isn't yet in the queue
  const [pendingInjectId, setPendingInjectId] = useState<string | null>(null);
  // A deep-link target the server would not hand over (deleted, or private to
  // someone else). Rendered as an honest note instead of an empty pane.
  const [unavailableId, setUnavailableId] = useState<string | null>(null);
  const [scrollTarget, setScrollTarget] = useState<{ sessionId: string; messageId: string; timestamp?: number; nonce: number } | null>(null);
  const [activeHighlight, setActiveHighlight] = useState<string | undefined>(undefined);

  // The row for a target the queue does not hold, fetched for injection. An
  // unavailable target stays subscribed: a session that syncs late, or is
  // shared with the viewer afterwards, opens on its own.
  const { row: missingRow, failed: missingRowFailed } = useMissingSessionLookup(pendingInjectId ?? unavailableId);

  // Select session from URL param -- only when the param actually changes
  const paramSessionId = searchParams.get("s") || null;
  const router = useRouter();
  useWatchEffect(() => {
    if (sendToSetup) router.replace("/start");
  }, [sendToSetup, router]);
  // Whether this tab's `?s=` target is already in the local cache. Used as the
  // re-assert effect's dependency INSTEAD of the whole `sessions` object: that
  // object gets a fresh reference on every daemon heartbeat (~4s, the only inbox
  // channel that re-runs on heartbeats), and depending on it made the effect
  // below re-fire constantly — snapping the view back to a stale `?s=` every few
  // seconds. A boolean only flips when the target appears/disappears, so the
  // effect now runs on the events that actually matter: param change, tab
  // activation, or the target loading in.
  const paramSessionLoaded = paramSessionId != null && !!sessions[paramSessionId];
  // Drives global view state from THIS tab's ?s= param — but only while this is
  // the active tab (a background tab must never reach into global state). It also
  // doubles as the activation handler: when a backgrounded tab is brought
  // forward, a sibling may have moved global currentSessionId, so we re-assert
  // this tab's session even if its param itself didn't change.
  useWatchEffect(() => {
    if (!isActiveTab || !paramSessionId) return;
    // Only a full id selects in place. Any other reference (a short id, a
    // session UUID) belongs to the conversation route's resolver, which
    // redirects back here with the id it found; selecting it as an id
    // selected nothing, and the view fell to whatever session was on top.
    // A local stub is the exception: its id is a key in this store and
    // nowhere else, so the resolver can only answer Not Found for it (and
    // before hydration there is no telling a stub from a short id yet).
    const store = useInboxStore.getState();
    if (Object.keys(store.sessions).length === 0 && !clientStateInitialized) return;
    // Back, Forward or a reload onto a blank new session the sweep has since dropped.
    const dropped = isDroppedBlankEntry(paramSessionId, window.history.state, !!store.sessions[paramSessionId], blankFate(paramSessionId, store));
    if (dropped) { router.replace("/inbox"); return; }
    if (!isConvexId(paramSessionId) && !store.sessions[paramSessionId]) {
      // A stub that has since rekeyed (its first send created it) is followed
      // to its real id: the resolver would answer Not Found for the stub.
      router.replace(`/conversation/${encodeURIComponent(store.resolveLiveSessionId(paramSessionId))}`);
      return;
    }
    const paramChanged = paramSessionId !== lastAppliedParamId.current;
    if (!paramChanged && store.currentSessionId === paramSessionId) return;
    lastAppliedParamId.current = paramSessionId;
    if (paramChanged) {
      // Consume any pending highlight/scroll from the store (set by ConversationPageClient redirect)
      if (store.pendingHighlightQuery) {
        setActiveHighlight(store.pendingHighlightQuery);
        useInboxStore.setState({ pendingHighlightQuery: null });
      }
      if (store.pendingScrollToMessageId) {
        setScrollTarget({ sessionId: paramSessionId, messageId: store.pendingScrollToMessageId, timestamp: store.pendingScrollToMessageTimestamp ?? undefined, nonce: Date.now() });
        useInboxStore.setState({ pendingScrollToMessageId: null, pendingScrollToMessageTimestamp: null });
      }
    }
    setUnavailableId(null);
    if (store.showMySessions) setShowMySessions(false);
    if (store.sessions[paramSessionId]) {
      navigateToSession(paramSessionId);
      setPendingInjectId(null);
      paramProcessedRef.current = true;
    } else {
      setPendingInjectId(paramSessionId);
    }
  }, [paramSessionId, paramSessionLoaded, navigateToSession, clientStateInitialized, isActiveTab, setShowMySessions, router]);

  // The activation handler's other half: a home tab (no ?s=) brought forward
  // must restore the home surface. A sibling conversation tab's re-assert
  // flips global showMySessions off, so without this the stale global
  // currentSession renders inside the home tab. Transition-gated (background →
  // active) so boot restore of the last conversation is untouched.
  const wasActiveTabRef = useRef(isActiveTab);
  useWatchEffect(() => {
    const wasActive = wasActiveTabRef.current;
    wasActiveTabRef.current = isActiveTab;
    if (!isActiveTab || wasActive || paramSessionId) return;
    if (!useInboxStore.getState().showMySessions) setShowMySessions(true);
  }, [isActiveTab, paramSessionId, setShowMySessions]);

  // Once we have the conversation data, inject it into the queue
  useWatchEffect(() => {
    if (unavailableId && !pendingInjectId) {
      if (!missingRow) return;
      setUnavailableId(null);
      injectSession(missingRow);
      return;
    }
    if (!pendingInjectId) return;
    if (sessions[pendingInjectId]) {
      navigateToSession(pendingInjectId);
      setPendingInjectId(null);
      paramProcessedRef.current = true;
      return;
    }
    // Invalid ID format -- query was skipped, just clear pending state
    if (!isConvexId(pendingInjectId)) {
      setPendingInjectId(null);
      paramProcessedRef.current = true;
      return;
    }
    // undefined = still loading; null = not found, no access, or a terminal
    // server error — the target is unavailable, and the honest note beats an
    // unmounted inbox.
    if (missingRow === undefined) return;
    if (missingRow === null) {
      setUnavailableId(pendingInjectId);
      setPendingInjectId(null);
      paramProcessedRef.current = true;
      return;
    }
    // A stashed/dismissed target arrives hidden (ct-42666), and injectSession's
    // own hidden check routes the view through the peek path.
    injectSession(missingRow);
    setPendingInjectId(null);
    paramProcessedRef.current = true;
  }, [pendingInjectId, unavailableId, missingRow, sessions, navigateToSession, injectSession]);

  // The note answers the link, not the inbox: once the viewer opens any other
  // session it steps aside.
  useWatchEffect(() => {
    setUnavailableId(null);
  }, [currentSessionId, viewingDismissedId]);

  // Handle store-based navigation (from CommandPalette, bookmarks, etc.)
  const pendingNavigateId = useInboxStore((s) => s.pendingNavigateId);
  const pendingScrollToMessageId = useInboxStore((s) => s.pendingScrollToMessageId);
  const pendingScrollToMessageTimestamp = useInboxStore((s) => s.pendingScrollToMessageTimestamp);
  const pendingHighlightQuery = useInboxStore((s) => s.pendingHighlightQuery);
  useWatchEffect(() => {
    if (!pendingNavigateId) return;
    const scrollTarget = pendingScrollToMessageId;
    const scrollTs = pendingScrollToMessageTimestamp;
    const highlight = pendingHighlightQuery;
    useInboxStore.setState({ pendingNavigateId: null, pendingScrollToMessageId: null, pendingScrollToMessageTimestamp: null, pendingHighlightQuery: null, showMySessions: false });
    if (highlight) setActiveHighlight(highlight);
    if (scrollTarget) {
      setScrollTarget({ sessionId: pendingNavigateId, messageId: scrollTarget, timestamp: scrollTs ?? undefined, nonce: Date.now() });
    }
    if (sessions[pendingNavigateId]) {
      setPendingInjectId(null);
      navigateToSession(pendingNavigateId);
    } else {
      setPendingInjectId(pendingNavigateId);
    }
  }, [pendingNavigateId, pendingScrollToMessageId, pendingScrollToMessageTimestamp, sessions, navigateToSession]);

  // Consume pendingScrollToMessageId / pendingHighlightQuery on cache-hit navigation:
  // navigateToSession sets currentSessionId (or viewingDismissedId for a dismissed
  // target) directly when sessions[id] is in store, bypassing pendingNavigateId, so the
  // watcher above never fires for deep-links to already-cached sessions.
  //
  // Bail while a pendingNavigateId navigation is in flight: that scroll target belongs
  // to the *incoming* conversation, and the watcher above owns pairing it. Consuming it
  // here would pin it to the stale currentSessionId (the conversation we're leaving).
  // Use viewingDismissedId as the view target so bookmarks into dismissed conversations
  // scroll to the right message instead of keying off the previous session.
  useWatchEffect(() => {
    if (pendingNavigateId) return;
    const viewSessionId = viewingDismissedId ?? currentSessionId;
    if (!viewSessionId) return;
    if (!pendingScrollToMessageId && !pendingHighlightQuery) return;
    const scrollTarget = pendingScrollToMessageId;
    const scrollTs = pendingScrollToMessageTimestamp;
    const highlight = pendingHighlightQuery;
    useInboxStore.setState({ pendingScrollToMessageId: null, pendingScrollToMessageTimestamp: null, pendingHighlightQuery: null });
    if (highlight) setActiveHighlight(highlight);
    if (scrollTarget) {
      setScrollTarget({ sessionId: viewSessionId, messageId: scrollTarget, timestamp: scrollTs ?? undefined, nonce: Date.now() });
    }
  }, [currentSessionId, viewingDismissedId, pendingNavigateId, pendingScrollToMessageId, pendingScrollToMessageTimestamp, pendingHighlightQuery]);

  const prevSessionRef = useRef(currentSessionId);
  prevSessionRef.current = currentSessionId;

  // One-shot deep-link scroll target. A bookmark/link/search jump sets
  // `scrollTarget`, which drives `targetMessageId` (load the window AROUND that
  // message + scroll to it once). We keep it for the WHOLE visit so target mode
  // stays stable — clearing it mid-visit would flip useConversationMessages back
  // to normal mode and swap the message window out from under the user. Instead
  // we drop it only once we've navigated AWAY from the targeted session, so
  // returning later opens at the live tail instead of re-jumping to the message.
  const scrollTargetArrivedRef = useRef(false);
  useWatchEffect(() => {
    if (!scrollTarget) { scrollTargetArrivedRef.current = false; return; }
    const viewSessionId = viewingDismissedId ?? currentSessionId;
    if (viewSessionId === scrollTarget.sessionId) {
      scrollTargetArrivedRef.current = true;
    } else if (scrollTargetArrivedRef.current && viewSessionId) {
      setScrollTarget(null);
      scrollTargetArrivedRef.current = false;
    }
  }, [currentSessionId, viewingDismissedId, scrollTarget]);

  const handleSendAndAdvance = useCallback(() => {
    advanceToNext();
  }, [advanceToNext]);

  // "Send and stash": the message needs a live agent to process it, so this
  // hides without killing — never the killing dismiss.
  const handleSendAndDismiss = useCallback(() => {
    if (currentSessionId) stashAfterSend(currentSessionId);
  }, [currentSessionId]);


  const setCurrentConversation = useInboxStore((s) => s.setCurrentConversation);

  const rawCurrentSession = currentSessionId ? sessions[currentSessionId] : undefined;
  // A linked target still loading, or one the server refused, holds the view:
  // whatever was shown before (the current session or a stashed peek) must not
  // paint in its place (that was the silent redirect to another session).
  const heldTargetId = pendingInjectId ?? unavailableId;
  const unlessHeld = <T extends { _id: string }>(row: T | null | undefined) =>
    heldTargetId && row && row._id !== heldTargetId ? undefined : row;
  const currentSession = unlessHeld(rawCurrentSession);
  const viewingDismissedSession = unlessHeld(viewingDismissedId ? sessions[viewingDismissedId] : undefined) ?? null;
  // Per-session chords and the triage bar read the held target from the store
  // (focusedActionSessionId), so they act on what this pane shows, not on the
  // session hidden behind it. Only the active tab speaks for the screen.
  const publishedHeldId = isActiveTab ? heldTargetId : null;
  useWatchEffect(() => {
    if (useInboxStore.getState().heldViewId !== publishedHeldId) useInboxStore.setState({ heldViewId: publishedHeldId });
    if (!publishedHeldId) return;
    return () => {
      if (useInboxStore.getState().heldViewId === publishedHeldId) useInboxStore.setState({ heldViewId: null });
    };
  }, [publishedHeldId]);

  // What THIS pane renders. The active tab follows live global view state; a
  // background tab freezes on its own ?s= param (its conversation, or the feed
  // when it has none) so it stays exactly as left — same DOM, same scroll —
  // regardless of what a sibling tab does to global state.
  const renderSession = isActiveTab
    ? currentSession
    : (paramSessionId ? sessions[paramSessionId] ?? null : null);
  const renderDismissedSession = isActiveTab ? viewingDismissedSession : null;
  const renderShowMine = isActiveTab ? showMySessions : !paramSessionId;

  useWatchEffect(() => {
    if (!isActiveTab) return;
    if (currentSession) {
      setCurrentConversation({
        conversationId: currentSession._id,
        projectPath: currentSession.project_path,
        gitRoot: currentSession.git_root,
        agentType: currentSession.agent_type,
        source: "inbox",
      });
      touchMru(currentSession._id);
    }
  }, [currentSession?._id, currentSession?.project_path, currentSession?.git_root, currentSession?.agent_type, setCurrentConversation, touchMru, isActiveTab]);
  // The inbox claims a /conversation/ path (`source: "inbox"`, lib/inboxRouting) only while active: left behind, a split's session pane lit the inbox's old session.
  useWatchEffect(() => {
    if (!isActiveTab) return;
    return () => {
      const ctx = useInboxStore.getState().currentConversation;
      if (ctx.source === "inbox") setCurrentConversation({ ...ctx, source: undefined });
    };
  }, [isActiveTab, setCurrentConversation]);

  // Machine adoption of a view when none exists. "adopt" is boot-only: the
  // store rejects it before hydration completes (a live sync racing IDB must
  // not pick top-of-inbox over the user's restored position) and after any
  // view has been shown (a mid-session null — e.g. a background stub discard —
  // must leave the view empty, never teleport to another session).
  useWatchEffect(() => {
    if (!isActiveTab) return;
    if (paramSessionId || currentSessionId || currentSession || showMySessions || viewingDismissedId || pendingInjectId) return;
    // A fresh open is DashboardLayout's to land on the new-session page.
    if (freshHomeLaunchPending()) return;
    // Board home: an empty view means "show the fleet", never "adopt a
    // conversation" — the board is the landing surface, drilling in is a
    // gesture. Feed home keeps the old top-of-inbox adoption.
    if (inboxHome === "board") {
      setShowMySessions(true);
      return;
    }
    const top = sortedSessions[0];
    if (top) setCurrentSession(top._id, "adopt");
  }, [paramSessionId, currentSessionId, currentSession, showMySessions, viewingDismissedId, pendingInjectId, sortedSessions, setCurrentSession, isActiveTab, inboxHome, setShowMySessions]);

  // Sync URL when current session changes (but not before initial param is
  // resolved). Only the active tab owns the address bar — a background pane must
  // never write the shared URL to its own frozen session. The active tab's
  // /conversation/<id> URL is normalized back to /inbox?s=<id> by stampedTabPath
  // when it's backgrounded, keeping the tab on the inbox route.
  useWatchEffect(() => {
    if (!isActiveTab) return;
    if (!paramProcessedRef.current) return;
    if (isPopstateRef.current) {
      isPopstateRef.current = false;
      return;
    }
    // A held target (a link still loading, or refused) owns the address bar:
    // a reload or a copied URL must ask for it again, not for the session
    // that happened to be open before. A peek at a hidden session names the
    // session it shows too, as opening its link does, or a reload or a tab
    // switch lands on the session behind it.
    // The pane's own ?s= naming a session the store does not hold yet is
    // such a target too. The path moves in lockstep with every in-pane select
    // (syncActiveInboxTabPath), so it only names an absent session when a
    // link brought the pane forward on it; the param effect's hold for it
    // lands a render later, and in between the session the person LEFT is
    // still current. Writing that one pushed it over the link (ct-97961).
    const store = useInboxStore.getState();
    const linkTarget = paramSessionId && isConvexId(paramSessionId) && !store.sessions[paramSessionId] ? paramSessionId : null;
    const targetId = heldTargetId ?? linkTarget ?? viewingDismissedId ?? store.getCurrentSession()?._id;
    // A non-Convex id the store does not hold is a link still resolving (a short id, a UUID), not a
    // blank. Push, replace or step back, and a blank's spelling: lib/sessionHistoryEntry.
    if (!targetId || (!isConvexId(targetId) && !store.sessions[targetId])) return;
    const { pathname, search } = window.location;
    const shownId = urlSessionId(pathname, search);
    const write = sessionHistoryWrite(targetId, shownId, pathname + search, shownId ? blankFate(shownId, store) : null, window.history.state);
    if (write?.mode === "back") window.history.back();
    else if (write) window.history[write.mode === "push" ? "pushState" : "replaceState"](withInboxView(write.state), "", write.path);
  }, [currentSession?._id, viewingDismissedId, isActiveTab, heldTargetId]);

  // Handle browser back/forward
  useEventListener("popstate", (e: PopStateEvent) => {
    if (!isActiveTab) return;
    const url = new URL(window.location.href);
    const id = e.state?.inboxId
      || url.searchParams.get("s")
      || url.pathname.match(/^\/conversation\/([a-z0-9]{32})$/)?.[1];
    if (!id) return;
    const store = useInboxStore.getState();
    const target = poppedSessionTarget(id, e.state, store);
    if (target === "home") {
      router.replace("/inbox");
      setShowMySessions(true);
    } else if (target) {
      // Kept for the URL sync only when it will run (a session change) and the entry's URL is right.
      isPopstateRef.current = target === id && id !== store.currentSessionId;
      navigateToSession(target);
      if (showMySessions) setShowMySessions(false);
    }
  });


  // Warm the IDB message cache for the sessions most likely to be opened next.
  // This used to iterate the WHOLE never-prune map in the render body — with a
  // long-lived cache that meant thousands of IDB probes per render, ~2x/sec
  // (ensureHydrated dedupes only in-flight loads, so conversations with nothing
  // cached were re-probed forever). Warm only the top of the actionable inbox,
  // once per structural change, off the render path.
  const currentSessionIdForWarm = currentSession?._id ?? null;
  useWatchEffect(() => {
    if (currentSessionIdForWarm) ensureHydrated(currentSessionIdForWarm);
    for (const s of sortedSessions.slice(0, 50)) {
      if (s._id !== currentSessionIdForWarm) ensureHydrated(s._id);
    }
  }, [sortedSessions, currentSessionIdForWarm]);

  const handleClearHighlight = useCallback(() => {
    setActiveHighlight(undefined);
    // Also clean URL param if present
    const url = new URL(window.location.href);
    if (url.searchParams.has("highlight")) {
      url.searchParams.delete("highlight");
      window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    }
  }, []);

  const handleNavigateToConversation = useCallback((conversationId: string) => {
    navigateToSession(conversationId);
    if (showMySessions) setShowMySessions(false);
  }, [navigateToSession, showMySessions, setShowMySessions]);

  const handleBack = useCallback(() => {
    setShowMySessions(true);
  }, [setShowMySessions]);

  // The first run: no machine has ever checked in and there is nothing to
  // show, so the home (board or feed alike) offers the two starts instead.
  const firstRun = (
    <div className="h-full overflow-y-auto" data-main-scroll>
      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-8">
        <ErrorBoundary name="Onboarding" level="inline">
          <EmptyState variant="onboarding" title="" description="" />
        </ErrorBoundary>
      </div>
    </div>
  );
  const inboxContent = (
    <>
      {pendingInjectId && isConvexId(pendingInjectId) && <SessionPrewarm sessionId={pendingInjectId} />}
      {renderShowMine ? (
        showFirstRun ? firstRun : inboxHome === "board" ? (
          <ErrorBoundary name="FleetBoard" level="inline">
            <FleetBoard />
          </ErrorBoundary>
        ) : (
          <div className="h-full overflow-y-auto" data-main-scroll>
            <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-8">
              <div ref={homeTitlebarRef} className="flex justify-end pb-2">
                <InboxHomeToggle />
              </div>
              <ErrorBoundary name="ActivityFeed" level="inline">
                <ActivityFeed mode="personal" compact onNavigate={handleNavigateToConversation} />
              </ErrorBoundary>
            </div>
          </div>
        )
      ) : renderDismissedSession ? (
        <ErrorBoundary name="Conversation" level="inline">
          <SessionPage
            sessionId={renderDismissedSession._id}
            isIdle={renderDismissedSession.is_idle}
            onSendAndAdvance={() => setViewingDismissedId(null)}
            lastUserMessage={renderDismissedSession.last_user_message}
            sessionError={renderDismissedSession.session_error}
            onBack={handleBack}
            targetMessageId={scrollTarget?.sessionId === renderDismissedSession._id ? scrollTarget.messageId : undefined}
            targetNonce={scrollTarget?.sessionId === renderDismissedSession._id ? scrollTarget.nonce : undefined}
            targetTimestamp={scrollTarget?.sessionId === renderDismissedSession._id ? scrollTarget.timestamp : undefined}
            highlightQuery={activeHighlight}
            onClearHighlight={handleClearHighlight}          />
        </ErrorBoundary>
      ) : renderSession ? (
        <ErrorBoundary name="Conversation" level="inline">
          <SessionPage
            sessionId={renderSession._id}
            isIdle={renderSession.is_idle}
            onSendAndAdvance={handleSendAndAdvance}
            onSendAndDismiss={handleSendAndDismiss}
            lastUserMessage={renderSession.last_user_message}
            sessionError={renderSession.session_error}
            onBack={handleBack}
            targetMessageId={scrollTarget?.sessionId === renderSession._id ? scrollTarget.messageId : undefined}
            targetNonce={scrollTarget?.sessionId === renderSession._id ? scrollTarget.nonce : undefined}
            targetTimestamp={scrollTarget?.sessionId === renderSession._id ? scrollTarget.timestamp : undefined}
            highlightQuery={activeHighlight}
            onClearHighlight={handleClearHighlight}          />
        </ErrorBoundary>
      ) : pendingInjectId ? (
        <ConversationPlaceholder id={pendingInjectId} />
      ) : unavailableId ? (
        <ConversationUnavailable
          failed={missingRowFailed}
          actionLabel="Back to inbox"
          onAction={() => { setUnavailableId(null); handleBack(); }}
        />
      ) : showFirstRun ? (
        firstRun
      ) : sortedSessions.length > 0 ? (
        <div className="h-full" />
      ) : (
        <div className="h-full overflow-y-auto" data-main-scroll>
          <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-8">
            <ErrorBoundary name="ActivityFeed" level="inline">
              <ActivityFeed mode="personal" compact onNavigate={handleNavigateToConversation} />
            </ErrorBoundary>
          </div>
        </div>
      )}
    </>
  );

  return (
    <DashboardLayout>
      <InboxShortcuts />
      <div className="h-full">{inboxContent}</div>
    </DashboardLayout>
  );
}
