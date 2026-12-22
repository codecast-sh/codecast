import { StyleSheet, TouchableOpacity, View as RNView, Animated as RNAnimated, PanResponder, Image, Pressable } from 'react-native';
import { probeGesture, probeRender, PERF_PROBE } from '@/lib/perfProbe';
import { Text as RNText } from '@/components/Themed';
import { createContext, memo, useContext, useRef, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { cleanUserMessage } from '@codecast/web/components/sessionMessage';
import { showsBlockedBadge, useInboxStore } from '@codecast/web/store/inboxStore';
import { apiErrorBadge } from '@codecast/web/lib/apiErrorBadge';
import { resolveImageThumbs } from '@codecast/web/lib/uiPrefDefaults';
import { useAckAssignment } from '@codecast/web/hooks/useAckAssignment';
import { threadStateView } from '@codecast/web/lib/threadState';
import { undeliveredLine } from '@codecast/web/lib/machineWait';
import { gestureHandler } from '@/lib/gestureHandler';
import { sessionRowPropsEqual } from '@/lib/sessionRowEqual';
import * as Haptics from 'expo-haptics';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import Feather from '@expo/vector-icons/Feather';
import { Theme, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { MOBILE_PULSE, MOBILE_SESSION_STYLE } from '@codecast/shared/render/mobileSessionStyle';
import { SessionAgentBadge } from '@/components/SessionAgentBadge';
import { ImageViewer } from '@/components/chat/ImageViewer';
import { IdentityPrefsOverride, useIdentityPrefs } from '@codecast/web/hooks/useIdentityPrefs';
import { MobileIdentityFace, MobileSessionIdentityLine, useSessionIdentityRow } from '@/components/identity';
import { coOwnersOf, coOwnersSig } from '@codecast/web/lib/coOwners';
import { rowWithOwnerLabel } from '@/lib/rowWithOwner';
import { isDimmed, underOwnersModel } from '@codecast/shared/contracts';
import { holdOwnerCard } from '@codecast/web/lib/visibleOwnerCards';
import { teamMembersOf } from '@codecast/web/lib/activeTeam';
import { isConvexId } from '@codecast/web/lib/entityLinks';
import { useWatchEffect } from '@codecast/web/hooks/useWatchEffect';
import { CoOwnerFaces } from '@/components/owners/OwnerFace';
import { RowStatusMark } from '@/components/inbox/RowStatusMark';
import { SubagentLine } from '@/components/inbox/SubagentLine';
import type { SubagentStateGroup } from '@codecast/web/lib/subagentRows';
import { ActivityLine } from '@/components/inbox/ActivityLine';
import type { RowActivity } from '@/lib/inboxActivity';

export type SessionData = {
  _id: string;
  session_id?: string;
  title?: string;
  subtitle?: string;
  updated_at: number;
  started_at?: number;
  project_path?: string | null;
  git_root?: string | null;
  agent_type?: string;
  message_count: number;
  is_idle?: boolean;
  is_unresponsive?: boolean;
  is_connected?: boolean;
  has_pending?: boolean;
  // The daemon's raw status; the row's dot reads the verdict (agentStatusAt).
  agent_status?: string;
  last_heartbeat?: number | null;
  open_tasks?: unknown[] | null;
  open_tasks_at?: number | null;
  is_deferred?: boolean;
  is_pinned?: boolean;
  last_user_message?: string | null;
  idle_summary?: string | null;
  // The agent's pinned "where this stands" line (cast state) and its
  // provenance: when it was written, and the message count it was written at.
  thread_state?: string | null;
  thread_state_at?: number | null;
  thread_state_msg_count?: number | null;
  thread_state_status?: string | null;
  session_error?: string;
  author_name?: string | null;
  is_own?: boolean;
  icon?: string;
  icon_color?: string;
  is_favorite?: boolean;
  model?: string | null;
  inbox_stashed_at?: number | null;
  inbox_stash_hidden?: boolean | null;
  inbox_dimmed_at?: number | null; last_turn_at?: number | null;
  inbox_closed_at?: number | null;
  inbox_dismissed_at?: number | null;
  // Newest image in the session (server-denormalized) — the row thumbnail
  // when the inbox_image_thumbs pref is on.
  image_preview_url?: string | null;
  // Unacknowledged handoff: a teammate assigned this session to the current
  // user (see listInboxSessions enrichment). "Got it" acks it in place.
  assigned_ping?: { by_name: string; note?: string | null; at: number } | null;
  role?: { handle: string; name: string; short_id?: string } | null;
};

export * from '@/components/sessionFormat';
import { useSessionShip } from '@codecast/web/hooks/useSessionShipState';
import type { SessionShip } from '@codecast/web/lib/ship/sessionShip';
import { formatRelativeTime, sessionTitle, projectColor, statusColor, statusLabel, projectName } from '@/components/sessionFormat';
import type { PriorityRankLabel } from '@codecast/web/store/priorityOrder';
import { PriorityRankTag } from '@/components/PriorityRankTag';
import { RepoIconOrDot } from '@/components/RepoIconMark';
import { serverImageSource } from '@/lib/serverSources';

/** Where a session's work is on its way to production, as a small tag in its tone. */
function ShipTag({ ship }: { ship: SessionShip }) {
  const Theme = useTheme();
  const color = { working: Theme.blue, agent: Theme.orange, session: Theme.violet, you: Theme.yellow, wait: Theme.yellow, ok: Theme.green, bad: Theme.red }[ship.tone];
  return (
    <RNView style={styles.projectTag}>
      <RNView style={[styles.projectDot, { backgroundColor: color }]} />
      <RNText style={[styles.projectText, { color, fontWeight: '600' }]} numberOfLines={1}>{ship.words}</RNText>
    </RNView>
  );
}

/** A project's name in quiet ink, led by its repo's icon or its colour as a dot. Inbox rows and search hits draw it. */
export function ProjectTag({ name, maxFontSizeMultiplier, repo }: { name: string; maxFontSizeMultiplier?: number; /** The session whose repo may have an icon, which takes the dot's place. */ repo?: object }) {
  return (
    <RNView style={styles.projectTag}>
      <RepoIconOrDot repo={repo} fallback={<RNView style={[styles.projectDot, { backgroundColor: projectColor(name) }]} />} />
      <RNText style={styles.projectText} numberOfLines={1} maxFontSizeMultiplier={maxFontSizeMultiplier}>{name}</RNText>
    </RNView>
  );
}

// One breath of the pulse (down and back up) as a cosine sampled for native
// interpolation, so the loop is a single timing the native driver repeats on
// its own. A looped sequence restarts each leg from JS.
const PULSE_IN = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1];
const PULSE_OUT = PULSE_IN.map((t) => MOBILE_PULSE.status.low + (1 - MOBILE_PULSE.status.low) * (1 + Math.cos(2 * Math.PI * t)) / 2);

/** The one live dot a screen shows beside an agent's status (the composer).
 *  Never in a list row: a pulse per row is a native prop write per row every
 *  frame, and dozens of live sessions kept the phone busy while idle. */
export function PulsingDot({ color }: { color: string }) {
  const phase = useRef(new RNAnimated.Value(0)).current;
  useEffect(() => {
    const animation = RNAnimated.loop(
      RNAnimated.timing(phase, { toValue: 1, duration: 2 * MOBILE_PULSE.status.leg, easing: (t) => t, useNativeDriver: true }),
    );
    animation.start();
    return () => animation.stop();
  }, [phase]);
  const opacity = phase.interpolate({ inputRange: PULSE_IN, outputRange: PULSE_OUT });
  return <RNAnimated.View style={[styles.statusDot, { backgroundColor: color, opacity }]} />;
}

// What every row of a list reads from the store, read once by the list and
// handed down. A subscription inside each row runs its selector on every store
// write, for every row (store/storeListenerCensus), and a list holds hundreds.
type InboxRowEnv = {
  /** The project the list is narrowed to: its rows leave the chip off. */
  projectFilter: string | null;
  /** The inbox_image_thumbs pref, stamped LWW so the toggle follows the user. */
  showImageThumb: boolean;
  /** The viewer, for the owners faces of rows under the owners model. */
  meId: string | null;
  /** The list reports which rows are on screen (lib/visibleOwnerCards'
   *  setViewableOwnerCards), so a row does not hold its owners id itself. */
  viewableOwners: boolean;
};
const InboxRowEnvContext = createContext<InboxRowEnv | null>(null);

/** Wraps a list of session rows (SwipeableSessionItem). */
export function InboxRowEnvProvider({ children, viewableOwners = false }: { children: ReactNode; viewableOwners?: boolean }) {
  const projectFilter = useInboxStore((s) => s.activeProjectFilter);
  const showImageThumb = useInboxStore((s) => resolveImageThumbs(s.clientState?.ui));
  const meId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  // The faces and identity lines read this instead of each subscribing.
  const prefs = useIdentityPrefs();
  const env = useMemo(
    () => ({ projectFilter, showImageThumb, meId, viewableOwners }),
    [projectFilter, showImageThumb, meId, viewableOwners],
  );
  return (
    <IdentityPrefsOverride.Provider value={prefs}>
      <InboxRowEnvContext.Provider value={env}>{children}</InboxRowEnvContext.Provider>
    </IdentityPrefsOverride.Provider>
  );
}

function useRowEnv(): InboxRowEnv {
  const env = useContext(InboxRowEnvContext);
  if (!env) throw new Error('A session row renders inside InboxRowEnvProvider');
  return env;
}

/** The row's other owners' faces, from the owners read (sessionOwners). It
 *  holds its id for the window's owners feeder unless the list reports
 *  which rows are on screen. */
function RowCoOwners({ id }: { id: string }) {
  const env = useRowEnv();
  const sig = useInboxStore((s) => coOwnersSig(s as never, id));
  const coOwners = useMemo(() => (sig ? coOwnersOf(useInboxStore.getState() as never, id, env.meId, teamMembersOf(useInboxStore.getState())) : null), [sig, env.meId, id]);
  useWatchEffect(() => (!env.viewableOwners && isConvexId(id) ? holdOwnerCard(id) : undefined), [env.viewableOwners, id]);
  return coOwners ? <CoOwnerFaces owners={coOwners} /> : null;
}

/** Where the list placed a row (store placedRailPlacement) and whether a send
 *  of yours waits on it locally: the facts the row's state reads, as web's
 *  card reads its section. A list that places nothing leaves them out. */
export type RowPlacementProps = { placedBucket?: string; placedState?: string; pendingSend?: boolean; underParent?: boolean };

/** "With <owner>": who answers the row's wait, its role and owning session as
 *  the owners read says them, drawn only while the row reads working (web's
 *  sessionStatusOf and withOwnerShown). `line` draws it as the row's only
 *  detail line, with no separator after it. */
function RowWithOwner({ session, line = false, placedBucket, placedState, pendingSend, underParent }: { session: SessionData; line?: boolean } & RowPlacementProps) {
  const Theme = useTheme();
  const label = useInboxStore((s) => rowWithOwnerLabel(s, session as any, { placedBucket, placedState, pendingSend, underParent }, Date.now()));
  if (!label) return null;
  const lead = <RNText style={{ color: Theme.green, fontWeight: '600' }} testID="row-with-owner">With {label}{line ? null : <RNText style={{ color: Theme.textMuted0, fontWeight: '400' }}> · </RNText>}</RNText>;
  return line ? <RNText style={styles.summaryText} numberOfLines={1}>{lead}</RNText> : lead;
}

export function SessionItem({ session, isUnread, selected, onPress, onLongPress, roleSessions, onOpenRole, reviveAt, placedBucket, placedState, pendingSend, underParent, priorityRank, subagents, onOpenSubagent, activity }: { session: SessionData; isUnread?: boolean; selected?: boolean; onPress: () => void; roleSessions?: number; onOpenRole?: () => void; onLongPress?: () => void; reviveAt?: number; priorityRank?: PriorityRankLabel; subagents?: readonly SubagentStateGroup[]; onOpenSubagent?: (conversationId: string) => void; activity?: RowActivity } & RowPlacementProps) {
  if (PERF_PROBE) probeRender('SessionItem');
  const Theme = useTheme();
  const { projectFilter, showImageThumb } = useRowEnv();
  // The project names itself on the row unless the inbox is already narrowed
  // to it (the title says it then).
  const rowProject = projectName(session);
  const project = rowProject && rowProject !== projectFilter ? rowProject : null;
  const sColor = statusColor(session);
  const sLabel = statusLabel(session);
  const showAuthor = session.author_name && session.is_own === false;
  // Same preview filter as the web inbox cards: machine-delivered messages
  // (cast send, teammate broadcasts, scheduled tasks) and harness noise never
  // surface as "what the human said".
  const userMessage = cleanUserMessage(session.last_user_message);
  // The agent's pinned thread state, shared with the web card so both surfaces
  // agree on the headline and on when a state has gone stale. Read at render
  // rather than on a ticker: a row re-renders on every list update, and the
  // freshness only drives a colour.
  const needsYou = placedBucket === 'needs_input' || placedState === 'needs_input';
  const stateView = threadStateView(session, session.message_count ?? 0, Date.now(), needsYou ? 'blocked' : undefined);
  // A message the machine has not taken is what the row needs the person for, so it takes the line (web's card).
  const undelivered = pendingSend ? null : undeliveredLine(session, Date.now());
  // Where this session's work is on its way to production (web lib/ship/sessionShip): the same words as the web card.
  const ship = useSessionShip(session._id);
  // Parked on an account banner (signed out, out of usage): the same amber
  // pill and rule as web's card. Opening the session offers the fix.
  const blockedBadge = showsBlockedBadge((session as any).pending_api_error, !!session.has_pending, reviveAt, Date.now())
    ? apiErrorBadge((session as any).pending_api_error_kind, session.agent_type)
    : null;
  const [thumbZoom, setThumbZoom] = useState(false);
  // Broken preview image → drop the slot, otherwise it reserves row width.
  const [thumbBroken, setThumbBroken] = useState(false);
  // Row thumbnail for sessions that contain images (env.showImageThumb).
  // Tapping it zooms the image in a modal instead of opening the session
  // (the nested Pressable wins the touch over the row's TouchableOpacity).
  const thumbUrl = showImageThumb && !thumbBroken ? session.image_preview_url : null;
  const identityRow = useSessionIdentityRow(session._id, session as any);
  const ackAssignment = useAckAssignment();
  // Handoff note starts clamped; tapping the pill body reveals the full reason.
  const [pingExpanded, setPingExpanded] = useState(false);
  const title = sessionTitle(session);
  // Under the owners model the row draws its other owners' faces and who
  // answers its wait ("With <owner>"), each in a child mounted only for such a
  // row: a row off the model reads nothing of the owners.
  const ownersModel = underOwnersModel(session as any);
  const place = { placedBucket, placedState, pendingSend, underParent };
  const withLead = ownersModel ? <RowWithOwner session={session} {...place} /> : null;
  // Shipping and Sleeping need nobody to watch them: a quiet title line
  // (title, time), the priority chip alone on the chip row when ranked, and
  // the under-line saying where its change is or what wakes it.
  // A dimmed row (isDimmed) is that one quiet line, faded, until its next turn.
  const dimmed = isDimmed(session);
  const compact = dimmed || (!!activity && activity.state !== 'working');

  return (
    <TouchableOpacity
      onPress={onPress}
      onLongPress={onLongPress ? () => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); onLongPress(); } : undefined}
      delayLongPress={400}
      style={[styles.conversationContent, selected ? { backgroundColor: Theme.bgHighlight } : null, dimmed ? { opacity: 0.45 } : null]}
      activeOpacity={0.6}
    >
      <RNView style={styles.conversationHeader}>
        <RNView style={styles.titleRow}>
          <RNView style={styles.iconWithStatus}>
            <RowStatusMark session={session} blocked={!!blockedBadge} activity={activity?.state ?? null} {...place} />
          </RNView>
          {session.is_favorite && (
            <Feather name="star" size={11} color={Theme.accent} style={{ marginRight: 3 }} />
          )}
          {/* Unread carries by WEIGHT plus a leading dot — the same two signals
              the web card and the chat rail use, never a count. */}
          {isUnread && <RNView style={styles.unreadDot} />}
          {/* Personified: the face, then the name leading the title (the web
              card's order). Nobody opted in: the row reads as it always did. */}
          <MobileIdentityFace
            row={identityRow}
            size={18}
            style={styles.identityFace}
            badge={session.agent_type ? <SessionAgentBadge row={session} size={8} /> : undefined}
          />
          <MobileSessionIdentityLine
            row={identityRow}
            title={title}
            style={[styles.conversationTitle, isUnread && styles.conversationTitleUnread]}
          />
        </RNView>
        <RNView style={styles.rightMeta}>
          {sLabel && <RNText style={[styles.statusBadge, { color: sColor }]}>{sLabel}</RNText>}
          {ownersModel && <RowCoOwners id={session._id} />}
          <RNText style={styles.timeText}>
            {formatRelativeTime(session.updated_at)}
          </RNText>
          {session.is_pinned && (
            <FontAwesome name="thumb-tack" size={10} color={Theme.magenta} />
          )}
        </RNView>
      </RNView>

      {/* The title runs the row's full width; the thumb sits beside the lines
          under it (web's card puts it below the title line too). */}
      <RNView style={thumbUrl ? styles.bodyWithThumb : null}>
      <RNView style={thumbUrl ? styles.contentColumn : null}>
      {session.assigned_ping && (
        // Mirror of the web card's handoff pill: who handed this over, their
        // note, and "Got it" to accept without opening the session. The nested
        // Pressable wins the touch over the row's TouchableOpacity.
        <RNView style={styles.assignedPingRow}>
          <FontAwesome name="user-plus" size={10} color={Theme.violet} style={{ marginTop: 3 }} />
          {/* The note is the REASON for the handoff — clamped for the list,
              tap the body to read all of it without opening the session. */}
          <Pressable
            style={{ flex: 1, minWidth: 0 }}
            onPress={session.assigned_ping.note ? () => setPingExpanded((v) => !v) : onPress}
          >
            <RNText style={styles.assignedPingTitle} numberOfLines={1}>
              {session.assigned_ping.by_name} assigned this to you
            </RNText>
            {session.assigned_ping.note ? (
              <RNText style={styles.assignedPingNote} numberOfLines={pingExpanded ? undefined : 2}>
                “{session.assigned_ping.note}”
              </RNText>
            ) : null}
          </Pressable>
          <Pressable
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              ackAssignment(session._id);
            }}
            hitSlop={8}
            style={styles.assignedPingAck}
          >
            <RNText style={styles.assignedPingAckText}>Got it</RNText>
          </Pressable>
        </RNView>
      )}

      {/* A role's sessions are the role's (org-staffing.md S23.3): never rows
          in the inbox; the card says how many and opens the role's page. */}
      {!!roleSessions && roleSessions > 0 && (
        <Pressable onPress={onOpenRole} hitSlop={6} style={{ alignSelf: 'flex-start', marginTop: 4, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border }} accessibilityRole="button" accessibilityLabel={`${roleSessions} ${roleSessions === 1 ? 'session' : 'sessions'} under this role`}>
          <RNText maxFontSizeMultiplier={1.2} style={{ fontSize: 11, color: Theme.textSecondary }}>{roleSessions} {roleSessions === 1 ? 'session' : 'sessions'}</RNText>
        </Pressable>
      )}
      {compact ? null : undelivered ? (
        <RNText style={[styles.summaryText, { color: Theme.orange }]} numberOfLines={1}>{withLead}{undelivered}</RNText>
      ) : stateView ? (
        // The agent's pinned "where this stands" line (cast state) replaces the
        // generated summary, same rule as the web card. It dims once the
        // thread has run far past the write, so a neglected line stops
        // reading as current.
        <RNText style={[styles.stateText, stateView.freshness !== 'fresh' && styles.stateTextStale]} numberOfLines={2}>
          {withLead}{stateView.cardLine}
        </RNText>
      ) : null}
      {/* A phone row carries one line of detail: the agent's pinned state,
          else the generated summary, else what the person last asked. */}
      {!compact && !undelivered && !stateView && (session.idle_summary || session.subtitle) ? (
        <RNText style={styles.summaryText} numberOfLines={1}>
          {withLead}{(session.idle_summary || session.subtitle)!.replace(/^\s*[-*•]\s+/, '')}
        </RNText>
      ) : null}

      {!compact && !undelivered && !stateView && !(session.idle_summary || session.subtitle) && userMessage && (
        <RNText style={styles.userMessage} numberOfLines={1}>
          {withLead}<RNText style={styles.userMessageCaret}>&gt; </RNText>
          {userMessage}
        </RNText>
      )}

      {!compact && ownersModel && !undelivered && !stateView &&!(session.idle_summary || session.subtitle) && !userMessage ? (
        <RowWithOwner session={session} line {...place} />
      ) : null}
      {/* The priority chip is extra information: it rides the bottom chip
          row, never the title line, so it never cuts the title short. */}
      {(!compact && (project || showAuthor || blockedBadge || ship)) || priorityRank ? (
      <RNView style={styles.conversationMeta}>
        {!compact && ship && <ShipTag ship={ship} />}
        {!compact && project && <ProjectTag name={project} repo={session} />}
        {!compact && showAuthor && (
          <RNText style={styles.authorText}>{session.author_name}</RNText>
        )}
        {!compact && blockedBadge && (
          <RNText style={styles.blockedBadge}>{blockedBadge.label}</RNText>
        )}
        {priorityRank && <PriorityRankTag rank={priorityRank} neutral={compact} workspaceMark={activity?.state !== 'shipping'} />}
      </RNView>
      ) : null}
      {/* The card's subagents, folded to a count per state (lib/subagentLine). */}
      {subagents && onOpenSubagent ? <SubagentLine groups={subagents} onOpen={onOpenSubagent} /> : null}
      {activity ? <ActivityLine activity={activity} now={Date.now()} repository={(session as { pr_status?: { repository?: string } }).pr_status?.repository} /> : null}
      </RNView>
      {thumbUrl && (
        <Pressable onPress={() => setThumbZoom(true)} hitSlop={6}>
          <Image source={serverImageSource(thumbUrl)} style={styles.imageThumb} resizeMode="cover" onError={() => setThumbBroken(true)} />
        </Pressable>
      )}
      </RNView>
      {thumbZoom && thumbUrl && <ImageViewer uri={thumbUrl} onClose={() => setThumbZoom(false)} />}
    </TouchableOpacity>
  );
}

// Memoized: the inbox holds every row at once, so a store write re-renders
// only the rows whose props changed, and a heartbeat alone changes none
// (lib/sessionRowEqual). The callbacks take the row's id (or the
// row) so the list passes the same functions to every row.
export const SwipeableSessionItem = memo(function SwipeableSessionItem({ session, isUnread, selected, onPress, onClose, onLongPress, roleSessions, onOpenRole, reviveAt, placedBucket, placedState, pendingSend, underParent, priorityRank, subagents, activity }: RowPlacementProps & {
  session: SessionData;
  isUnread?: boolean;
  /** The row is the conversation on screen (a conversation's inbox panel). */
  selected?: boolean;
  onPress: (conversationId: string) => void;
  onClose: (conversationId: string) => void;
  onLongPress?: (session: SessionData) => void;
  roleSessions?: number;
  /** Opens the role the row belongs to, by its short id. */
  onOpenRole?: (roleShortId: string) => void;
  /** A clock tick (the list passes the minute). Unread here: a new value
   *  re-renders the row, which reads its relative time and staleness at
   *  render. */
  clock?: number;
  /** When a revive was asked for this row (store blockedReviveRequestedAt). */
  reviveAt?: number;
  /** The inbox's Priorities view only (lib/inboxPriorities): the rank and its other workspace; null, no tag. */
  priorityRank?: PriorityRankLabel;
  /** The folded subagents line (lib/subagentLine subagentLines); a count
   *  opens its subagent through onPress. */
  subagents?: readonly SubagentStateGroup[];
  /** A Dormant-bucket row's split (lib/inboxActivity): its mark, layout and under-line. */
  activity?: RowActivity;
}) {
  const Theme = useTheme();
  const translateX = useRef(new RNAnimated.Value(0)).current;
  const didSwipe = useRef(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  // Keep the latest action callbacks reachable from the once-created responder.
  const id = session._id;
  const cb = useRef({ onClose: () => onClose(id) });
  cb.current = { onClose: () => onClose(id) };
  const press = useCallback(() => { if (!didSwipe.current) onPress(id); }, [onPress, id]);
  const longPress = useMemo(() => (onLongPress ? () => onLongPress(session) : undefined), [onLongPress, session]);
  const roleShortId = session.role?.short_id;
  const openRole = useMemo(() => (onOpenRole && roleShortId ? () => onOpenRole(roleShortId) : undefined), [onOpenRole, roleShortId]);

  const springBack = useCallback((after?: () => void) => {
    RNAnimated.spring(translateX, {
      toValue: 0,
      useNativeDriver: true,
      tension: 100,
      friction: 10,
    }).start(after ? () => after() : undefined);
  }, [translateX]);

  // Shared release logic for both gesture paths below. vx is px/s: a committed
  // drag (past the distance threshold) OR a flick (shorter drag at speed)
  // triggers the action; anything else springs back.
  const settle = useCallback((dx: number, vx: number) => {
    if (dx < -100 || (dx < -48 && vx < -800)) {
      // tactile confirm at the commit point — a destructive dismiss reads as
      // accidental without it.
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      RNAnimated.timing(translateX, {
        toValue: -400,
        duration: 200,
        useNativeDriver: true,
      }).start(() => {
        if (PERF_PROBE) probeGesture();
        cb.current.onClose();
        // A closed row usually leaves the list and unmounts. One that stays (a
        // question still open keeps it under Decisions) slides back rather than
        // leaving its swipe background in the list.
        setTimeout(() => { if (mounted.current) springBack(); }, 350);
      });
    } else {
      springBack();
    }
    requestAnimationFrame(() => { didSwipe.current = false; });
  }, [springBack, translateX]);

  // Gesture-handler pan with NATIVE arbitration. The previous JS PanResponder
  // raced the FlatList's native scroll recognizer and usually lost (the swipe
  // only triggered from a standstill, perfectly horizontal), and even when it
  // won, JS cannot cancel a native scroll — the list kept scrolling vertically
  // under the swipe. activeOffsetX/failOffsetY arbitrate on the native side:
  // 10px of horizontal travel claims the touch AND cancels the scroll
  // recognizer (scroll locks); 15px of vertical travel first fails the pan and
  // scrolling proceeds untouched. While undetermined (a stationary press)
  // gesture-handler does not consume touches, so the inner TouchableOpacity's
  // tap and long-press still fire; on activation it cancels them, so a swipe
  // cannot misfire a tap. Callbacks hop to the JS thread (runOnJS) because they
  // drive an RN Animated value — arbitration stays native regardless.
  const panGesture = useMemo(() => {
    if (!gestureHandler) return null;
    // Leftward only: a rightward drag fails here and belongs to the inbox's
    // slide-out panel (components/inbox/SlideOutDrawer). Pin lives in the
    // long-press menu.
    return gestureHandler.Gesture.Pan()
      .activeOffsetX(-10)
      .failOffsetX(10)
      .failOffsetY([-15, 15])
      .onStart(() => { didSwipe.current = true; })
      .onUpdate((e: any) => translateX.setValue(Math.min(0, e.translationX)))
      .onEnd((e: any) => settle(e.translationX, e.velocityX))
      .onFinalize((_e: any, success: boolean) => {
        // Cancelled mid-swipe (e.g. a system gesture took over) — onEnd never
        // ran. Guarded on didSwipe so the finalize that follows every failed
        // non-swipe touch (taps, scrolls) doesn't spawn no-op springs.
        if (!success && didSwipe.current) {
          springBack();
          requestAnimationFrame(() => { didSwipe.current = false; });
        }
      })
      .runOnJS(true);
  }, [settle, springBack, translateX]);

  // Fallback for binaries whose native build lacks gesture-handler (see
  // lib/gestureHandler.tsx): the old JS PanResponder. Worse arbitration, but
  // the feature stays functional. PanResponder vx is px/ms; settle takes px/s.
  const responder = useRef(
    gestureHandler ? null : PanResponder.create({
      onMoveShouldSetPanResponder: (_e, gs) =>
        Math.abs(gs.dx) > 8 && Math.abs(gs.dx) > Math.abs(gs.dy) * 1.5,
      onPanResponderGrant: () => {
        didSwipe.current = true;
      },
      onPanResponderMove: (_e, gs) => {
        translateX.setValue(Math.min(0, gs.dx));
      },
      onPanResponderRelease: (_e, gs) => settle(gs.dx, gs.vx * 1000),
      onPanResponderTerminate: () => {
        springBack();
        requestAnimationFrame(() => { didSwipe.current = false; });
      },
    })
  ).current;

  const swipeBehindOpacity = translateX.interpolate({
    inputRange: [-400, -1, 0, 1, 400],
    outputRange: [1, 1, 0, 0, 0],
  });
  const card = (
    <RNAnimated.View
      style={[styles.conversationItem, { transform: [{ translateX }] }]}
      {...(responder ? responder.panHandlers : {})}
    >
      <SessionItem session={session} selected={selected} roleSessions={roleSessions} onOpenRole={openRole} isUnread={isUnread} onPress={press} onLongPress={longPress} reviveAt={reviveAt} placedBucket={placedBucket} placedState={placedState} pendingSend={pendingSend} underParent={underParent} priorityRank={priorityRank} subagents={subagents} onOpenSubagent={onPress} activity={activity} />
      <RNView style={styles.separator} />
    </RNAnimated.View>
  );

  return (
    <RNView style={styles.swipeContainer}>
      <RNAnimated.View style={[styles.swipeBehind, { opacity: swipeBehindOpacity }]}>
        <FontAwesome name="times" size={16} color="#fff" />
        <RNText style={styles.swipeBehindText}>Close</RNText>
      </RNAnimated.View>
      {panGesture ? (
        <gestureHandler.GestureDetector gesture={panGesture}>{card}</gestureHandler.GestureDetector>
      ) : card}
    </RNView>
  );
}, sessionRowPropsEqual);

export const styles = themedStyles((Theme) => StyleSheet.create({
  swipeContainer: {
    overflow: 'hidden',
  },
  // Close is done looking at it (store closeSession: a turn in progress
  // finishes, triggers stay) — neutral slate, not destructive red.
  swipeBehind: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    right: 0,
    left: 0,
    backgroundColor: Theme.textDim,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    paddingRight: 20,
    gap: 8,
  },
  swipeBehindText: {
    color: '#fff',
    fontSize: 13,
    fontWeight: '600',
  },
  conversationItem: {
    backgroundColor: Theme.bg,
  },
  // Inset like an iOS list: the rule starts where the text does.
  separator: {
    height: StyleSheet.hairlineWidth,
    marginLeft: Spacing.lg + 14,
    backgroundColor: Theme.bgHighlight,
  },
  conversationContent: {
    paddingHorizontal: Spacing.lg,
    paddingVertical: 12,
  },
  // Thumb variant: the lines under the title + thumbnail side by side.
  bodyWithThumb: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  contentColumn: {
    flex: 1,
    minWidth: 0,
  },
  imageThumb: {
    width: 40,
    height: 40,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.border,
    backgroundColor: Theme.bgAlt,
  },
  conversationHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 3,
  },
  identityFace: { marginRight: 6 },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    marginRight: Spacing.md,
  },
  // The 10pt status mark and its gap take 14pt, the indent of every line under
  // the title (marginLeft: 14), so those lines start in the title's column.
  iconWithStatus: {
    flexDirection: 'row',
    alignItems: 'center',
    width: 10,
    marginRight: 4,
  },
  statusDot: MOBILE_SESSION_STYLE.dot,
  conversationTitle: {
    fontSize: 15,
    fontWeight: '500',
    color: Theme.text,
    flex: 1,
  },
  conversationTitleUnread: {
    fontWeight: '700',
  },
  unreadDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: Theme.cyan,
    marginRight: 5,
  },
  rightMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  statusBadge: {
    fontSize: 10,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.3,
  },
  timeText: {
    fontSize: 11,
    color: Theme.textMuted0,
    fontWeight: '400',
  },
  // msgs count is sol-orange on web's inbox cards — the one loud meta value.
  blockedBadge: {
    fontSize: 10,
    fontWeight: '600',
    color: Theme.accent,
    backgroundColor: Theme.accent + '1a',
    borderColor: Theme.accent + '4d',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 4,
    paddingHorizontal: 4,
    overflow: 'hidden',
  },
  userMessage: {
    fontSize: 13,
    color: Theme.textMuted,
    marginLeft: 14,
    marginBottom: 2,
    lineHeight: 18,
  },
  userMessageCaret: {
    color: Theme.textMuted0,
  },
  summaryText: {
    fontSize: 13,
    color: Theme.textMuted,
    marginLeft: 14,
    marginBottom: 2,
    lineHeight: 17,
  },
  // Violet like the web card: cyan is the active/selection treatment there, and
  // the handoff motif stays one color across platforms.
  assignedPingRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
    marginLeft: 14,
    marginBottom: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 8,
    backgroundColor: Theme.violet + '22',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.violet + '55',
  },
  assignedPingTitle: {
    fontSize: 12,
    fontWeight: '600',
    color: Theme.violet,
    lineHeight: 16,
  },
  assignedPingNote: {
    fontSize: 11,
    color: Theme.textMuted,
    lineHeight: 15,
  },
  assignedPingAck: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    backgroundColor: Theme.violet + '33',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.violet + '66',
  },
  assignedPingAckText: {
    fontSize: 11,
    fontWeight: '600',
    color: Theme.violet,
  },
  stateText: {
    fontSize: 13,
    color: Theme.textSecondary,
    lineHeight: 18,
    marginLeft: 14,
    marginBottom: 2,
  },
  stateTextStale: {
    color: Theme.textMuted,
  },
  conversationMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    marginLeft: 14,
    marginTop: 4,
    gap: 10,
  },
  projectTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flexShrink: 1,
  },
  projectDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  authorText: {
    fontSize: 12,
    color: Theme.cyan,
    fontWeight: '600',
  },
  agentBadge: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
  metaText: {
    fontSize: 12,
    color: Theme.textMuted,
  },
  projectText: {
    fontSize: 12,
    color: Theme.textMuted0,
    maxWidth: 160,
  },
  metaSeparator: {
    color: Theme.textMuted0,
    marginHorizontal: 4,
    fontSize: 12,
  },
}));
export { SharedBlockerCard } from './SharedBlockerCard';
