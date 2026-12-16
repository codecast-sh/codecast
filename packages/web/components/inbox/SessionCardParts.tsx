import React, { useState } from "react";
import { KEEP_DRAG_OFF_CARD } from "../../lib/keepOffCard";
import { useLabelColor } from "../../lib/labelColors";
import { Tag, UserCheck, CheckSquare, Square } from "lucide-react";
import { formatRelative, formatDateFull } from "../../lib/utils";
import { sessionCardTitle } from "../../lib/sessionCard";
import { sessionStartupState } from "../../lib/sessionLifecycle";
import { isClosedSession, isHostedAgentType } from "@codecast/shared/contracts";
import { cleanTitle } from "../../lib/conversationProcessor";
import type { InboxSession, SubagentRow } from "../../store/inboxStore";
import { SESSION_STATUS } from "../../lib/sessionStatus";
import { capSubagentRows, subagentStateGroups } from "../../lib/subagentRows";
import { SessionStatusMark } from "./SessionStatusMark";
import { AuthErrorBadge } from "../AuthErrorBadge";
import { ShortcutTooltip } from "../KeyboardShortcutsHelp";
import { SessionCloseTip } from "./SessionCloseTip";
import { requestSessionRestart } from "../../lib/sessionCommands";
import { ghostRestartContextFor } from "../../hooks/useSessionRestart";
import { animatedHideSession } from "../../store/undoActions";
import { toast } from "sonner";

// The pieces of the full inbox card (SessionCardView) that stand on their own:
// each draws from the row and the few facts handed to it, and every gesture
// leaves through a handler, the same contract as the view itself.

/** A teammate handed this session to the viewer and they have not taken it yet. */
export function AssignedPingStrip({
  session,
  now,
  onAckAssignment,
}: {
  session: InboxSession;
  now: number;
  onAckAssignment?: (id: string) => void;
}) {
  // Handoff note starts clamped; tapping the pill body reveals the full reason.
  const [pingExpanded, setPingExpanded] = useState(false);
  if (!session.assigned_ping) return null;
  return (
          /* mr-5 keeps the strip — and its "Got it" button — clear of the
             hover toolbar's column on the right, whose gradient would
             otherwise wash over the button. */
          <div data-sv-ping className="flex items-start gap-1.5 mt-1 mr-5 px-1.5 py-1 rounded-md bg-sol-violet/15 border border-sol-violet/30">
            <UserCheck className="w-3 h-3 text-sol-violet flex-shrink-0 mt-0.5" />
            {/* The note is the REASON for the handoff — clamped for the list,
                tap the body to read all of it without opening the session. */}
            <div
              className={`min-w-0 flex-1 text-meta leading-snug ${session.assigned_ping.note ? "cursor-pointer" : ""}`}
              onClick={session.assigned_ping.note ? (e) => { e.stopPropagation(); setPingExpanded((v) => !v); } : undefined}
            >
              <span className="font-semibold text-sol-violet">
                {session.assigned_ping.by_name} assigned this to you
              </span>
              <span className="text-sol-text-dim whitespace-nowrap" title={formatDateFull(session.assigned_ping.at)}>
                {" · "}{formatRelative(session.assigned_ping.at, now)}
              </span>
              {session.assigned_ping.note && (
                <div className={`text-sol-text-muted whitespace-pre-wrap break-words ${pingExpanded ? "" : "line-clamp-2"}`}>
                  “{session.assigned_ping.note}”
                </div>
              )}
            </div>
            {/* Accept right here — the handoff shouldn't require opening the
                conversation and finding the banner to retire. */}
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onAckAssignment?.(session._id); }}
              className="flex-shrink-0 px-1.5 py-0.5 rounded text-meta font-medium bg-sol-violet/20 text-sol-violet border border-sol-violet/40 hover:bg-sol-violet/30 transition-colors"
            >
              Got it
            </button>
          </div>
  );
}

/** A blank session's line until its first message: the composer's "Starting… →
 *  Ready" lifecycle (lib/sessionLifecycle). A blank session often has no daemon
 *  heartbeat until its first message, so elapsed time is the fallback rather
 *  than a spinner that never ends. */
export function CardStartupLine({ session, actionable = false }: { session: InboxSession; actionable?: boolean }) {
  // A hosted conversation has no machine to connect: it is getting started
  // until its first reply, in the words its status line uses.
  if (isHostedAgentType(session.agent_type)) {
    return <div className="mt-0.5 text-meta text-sol-text-dim">Getting started…</div>;
  }
  const startup = sessionStartupState({
    isConnected: session.is_connected,
    ageMs: Date.now() - (session.started_at || session.updated_at),
  });
  if (startup === "ready") {
    return (
      <div className="flex items-center gap-1.5 mt-0.5 text-meta text-sol-green/70">
        <span className="w-1.5 h-1.5 rounded-full bg-sol-green/70" />
        <span>Ready</span>
      </div>
    );
  }
  if (startup === "starting") {
    return (
      <div className="flex items-center gap-1.5 mt-0.5 text-meta text-sol-cyan/60">
        <svg className="w-3 h-3 animate-spin" fill="none" viewBox="0 0 24 24">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
        <span>Starting…</span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1.5 mt-0.5 text-meta text-sol-text-dim/60">
      <span>Waiting for connection</span>
      {actionable && <StalledStartActions sessionId={session._id} />}
    </div>
  );
}

/** What a blank session that never reached its machine offers on its row:
 *  Restart (the same kill-and-resume as the header's Restart session) or
 *  Discard (an undoable kill). Drawn by the Classic and Modern cards alike. */
export function StalledStartActions({ sessionId }: { sessionId: string }) {
  const press = (e: React.SyntheticEvent, run: () => void) => { e.stopPropagation(); run(); };
  const restart = () => requestSessionRestart(sessionId, ghostRestartContextFor(sessionId)).catch(() => toast.error("Could not restart the session"));
  const cls = "px-1 rounded text-meta font-medium text-sol-text-muted hover:text-sol-text hover:bg-sol-bg-alt border border-sol-border/40";
  return (
    <span data-stalled-actions className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
      <button type="button" className={cls} onClick={(e) => press(e, restart)}>Restart</button>
      <button type="button" className={`${cls} hover:text-sol-red`} onClick={(e) => press(e, () => animatedHideSession(sessionId, "kill"))}>Discard</button>
    </span>
  );
}

/** The open comment threads on a session. Loud only when the ball is in the
 *  viewer's court: someone ELSE (teammate or agent) spoke last in an open
 *  thread. When the viewer commented last they're waiting, not being waited
 *  on, so the chip stays but drops to the dim treatment. */
export function CommentThreadsChip({
  session,
  viewerId,
  onOpenComments,
}: {
  session: InboxSession;
  viewerId: string | null;
  onOpenComments?: (id: string) => void;
}) {
  if ((session.open_comment_threads ?? 0) <= 0) return null;
  const waitingOnViewer = !!session.last_comment_author_id
    && session.last_comment_author_id !== viewerId;
  const who = session.last_comment_author;
  return (
    <button
      type="button"
      className={`inline-flex items-center gap-0.5 px-1 py-0 rounded text-meta font-semibold border transition-colors min-w-0 overflow-hidden max-w-[9rem] ${
        waitingOnViewer
          ? "bg-sol-cyan/10 text-sol-cyan border-sol-cyan/30 hover:bg-sol-cyan/20"
          : "bg-sol-bg-alt/60 text-sol-text-dim border-sol-border/40 hover:bg-sol-bg-alt"
      }`}
      title={`${session.open_comment_threads} open comment thread${session.open_comment_threads === 1 ? "" : "s"}${
        who && session.last_comment_excerpt ? ` — ${who}: ${session.last_comment_excerpt}` : ""
      } — open with the comment rail`}
      onClick={(e) => {
        e.stopPropagation();
        onOpenComments?.(session._id);
      }}
    >
      <svg className="w-2.5 h-2.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M7.9 20A9 9 0 104 16.1L2 22z" />
      </svg>
      {session.open_comment_threads}
      {waitingOnViewer && who && (
        <span className="truncate min-w-0">· {who.split(" ")[0]}</span>
      )}
    </button>
  );
}

/** The card's one live signal at the end of its meta row: blocked, errored,
 *  unresponsive, pending, idle, restarting, or working. */
export function CardStatusSignals({
  session,
  showBlockedBadge,
  isWorking,
  isLive,
  dismissed,
  isPendingWorking,
  isRowRestarting,
}: {
  session: InboxSession;
  showBlockedBadge: boolean;
  isWorking: boolean;
  isLive: boolean;
  /** The real dismissed variant: a stashed agent still runs, so it keeps its idle dot. */
  dismissed: boolean;
  isPendingWorking: boolean;
  isRowRestarting: boolean;
}) {
  // A hosted row says its state in its section; its dot is the engine's work
  // (working or thinking), never a liveness heartbeat that outlives the
  // reply, and a send in flight is not a "pending" chip.
  const hosted = isHostedAgentType(session.agent_type);
  return (
    <>
            {showBlockedBadge && <AuthErrorBadge kind={session.pending_api_error_kind} agentType={session.agent_type} />}
            {session.session_error && session.pending_api_error_kind !== "safety" && (
              <span className="flex-shrink-0 w-1.5 h-1.5 rounded-full bg-sol-red" title={session.session_error} />
            )}
            {session.is_unresponsive && !session.session_error && (
              <span className="flex-shrink-0 w-1.5 h-1.5 rounded-full bg-sol-orange" title="Session unresponsive" />
            )}
            {session.has_pending && !session.is_unresponsive && !isPendingWorking && !isRowRestarting && (
              <span className="flex-shrink-0 w-1.5 h-1.5 rounded-full bg-sol-yellow" title="Message pending" />
            )}
            {/* Settled with content gets the gray idle dot. Keyed on !isLive (now
                staleness-aware) rather than the raw is_idle flag, so a frozen
                is_idle:false row that's really finished shows idle, not nothing. */}
            {!isWorking && !isLive && !dismissed && !showBlockedBadge && !session.session_error && !session.is_unresponsive && !session.has_pending && !isPendingWorking && !isRowRestarting && session.message_count > 0 && (
              <span data-sv-idle-dot className="flex-shrink-0 w-1.5 h-1.5 rounded-full bg-sol-text-dim/40 ring-1 ring-sol-text-dim/20" title="Idle" />
            )}
            {/* A kill+restart owns the row's signal while it runs: the re-pended
                message and the not-yet-live status are both part of the restart,
                so the pending chip and dots yield to this one. isLive flipping
                true retires it in favor of the green working dot. */}
            {isRowRestarting && (
              <span className="inline-flex flex-shrink-0 items-center gap-0.5 px-1 py-0 rounded text-meta font-semibold bg-sol-orange/10 text-sol-orange border border-sol-orange/30" title="Kill & restart in flight">
                <span className="w-1 h-1 rounded-full bg-sol-orange" />
                restarting
              </span>
            )}
            {isPendingWorking && !isRowRestarting && !hosted && (
              <span className="inline-flex flex-shrink-0 items-center gap-0.5 px-1 py-0 rounded text-meta font-semibold bg-sol-yellow/10 text-sol-yellow border border-sol-yellow/30" title="Sent — waiting to confirm delivery">
                <span className="w-1 h-1 rounded-full bg-sol-yellow" />
                pending
              </span>
            )}
            {(hosted ? isWorking || isPendingWorking : (isWorking || isLive) && !isPendingWorking) && !isRowRestarting && !showBlockedBadge && (
              // A solid dot, no ping halo: a card is one of many, and one running
              // halo per working agent makes the browser re-layer the page on
              // every frame, keystrokes included.
              <span data-sv-working-dot className="relative flex flex-shrink-0 h-2 w-2" title="Working">
                <span className="relative inline-flex rounded-full h-2 w-2 bg-sol-green" />
              </span>
            )}
    </>
  );
}

/** The links out of a card: the session that spawned this one (or that it
 *  continues, for a handoff), and the session implementing its plan. */
export function CardParentLinks({
  session,
  spawnedById,
  spawnedIsHandoff,
  spawnedByTitle,
  onOpenParent,
  onNavigateToSession,
}: {
  session: InboxSession;
  spawnedById: string | null;
  spawnedIsHandoff: boolean;
  spawnedByTitle: string | null;
  onOpenParent?: (id: string) => void;
  onNavigateToSession?: (id: string) => void;
}) {
  return (
    <>
        {spawnedById && (
          // Click-through to the session that spawned this one (its agent-team
          // lead) — same affordance shape as the implementation-session row.
          <div
            data-sv-spawned
            className="mt-1 flex items-center gap-1 text-meta text-sol-text-dim hover:text-sol-cyan cursor-pointer transition-colors"
            onClick={(e) => {
              e.stopPropagation();
              onOpenParent?.(spawnedById);
            }}
            title={spawnedIsHandoff ? "View the session this one continues" : "View the session that spawned this one"}
          >
            <svg className="w-3 h-3 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6" />
            </svg>
            <span className="flex-shrink-0">{spawnedIsHandoff ? "handed off from" : "spawned by"}</span>
            <span className="truncate underline underline-offset-2">
              {cleanTitle(spawnedByTitle || "parent session")}
            </span>
          </div>
        )}
        {session.implementation_session && (
          <div
            className="mt-1 flex items-center gap-1 text-meta text-sol-cyan hover:text-sol-cyan/80 cursor-pointer"
            onClick={(e) => {
              e.stopPropagation();
              if (onNavigateToSession) onNavigateToSession(session.implementation_session!._id);
            }}
          >
            <svg className="w-3 h-3 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7l5 5m0 0l-5 5m5-5H6" />
            </svg>
            <span className="truncate underline underline-offset-2">
              {sessionCardTitle(session.implementation_session)}
            </span>
          </div>
        )}
    </>
  );
}

const PIN_PATH = "M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76z";

function PinGlyph({ filled }: { filled: boolean }) {
  return (
    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 17v5" />
      <path d={PIN_PATH} />
    </svg>
  );
}

/** The row-action glyphs, one path each, all drawn the same way. */
function ActionGlyph({ d }: { d: string }) {
  return (
    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={d} />
    </svg>
  );
}

const CLOSE_PATH = "M6 18L18 6M6 6l12 12";
const RESTORE_PATH = "M17 17L7 7M7 7h6M7 7v6";

/** A pinned session's pin, beside its time on the meta row: it says the row
 *  is pinned and unpins on press. The hover toolbar's pin slot does the same
 *  for a pinned row, so the pin never moves under the pointer. */
export function CardPinMark({ session, onPin }: { session: InboxSession; onPin?: (id: string, e: React.MouseEvent) => void }) {
  if (!onPin || !session.is_pinned) return null;
  return (
    <ShortcutTooltip label="Unpin" action="session.pin" side="left">
      <button
        data-sv-pin
        aria-label="Unpin"
        onClick={(e) => { e.stopPropagation(); onPin(session._id, e); }}
        className="flex-shrink-0 -my-0.5 text-sol-magenta/80 transition-opacity hover:opacity-70 [&>svg]:w-3 [&>svg]:h-3"
      >
        <PinGlyph filled />
      </button>
    </ShortcutTooltip>
  );
}

/** The hover toolbar on a live card: pin, label, close. A card too short for
 *  them in one column wraps them into a second, so Close is never clipped. */
export function CardHoverToolbar({
  session,
  labels,
  fadeGround,
  onPin,
  onOpenLabels,
  onClose,
}: {
  session: InboxSession;
  /** Whether the Labels action shows. */
  labels: boolean;
  fadeGround: string | null;
  onPin?: (id: string, e: React.MouseEvent) => void;
  onOpenLabels?: (session: InboxSession) => void;
  onClose?: (id: string) => void;
}) {
  return (
        <div data-sv-fade className={`absolute top-0 bottom-0 right-0 flex flex-col flex-wrap-reverse content-start items-center justify-between py-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity pl-10 pr-2 pointer-events-none ${fadeGround ? '' : 'bg-gradient-to-r from-transparent via-[color-mix(in_srgb,var(--sol-bg-alt)_50%,transparent)] to-[color-mix(in_srgb,var(--sol-bg-alt)_85%,transparent)]'}`} style={fadeGround ? { background: `linear-gradient(to right, transparent, color-mix(in srgb, ${fadeGround} 50%, transparent), color-mix(in srgb, ${fadeGround} 85%, transparent))` } : undefined}>
          {/* Pin first, so it anchors the top of the toolbar: Pin on a free
              row, Unpin (filled) on a pinned one. */}
          {onPin && (
            <ShortcutTooltip label={session.is_pinned ? "Unpin" : "Pin"} action="session.pin" side="left">
              <button
                aria-label={session.is_pinned ? "Unpin" : "Pin"}
                onClick={(e) => { e.stopPropagation(); onPin(session._id, e); }}
                className={`p-1 rounded transition-colors pointer-events-auto ${session.is_pinned ? "text-sol-magenta hover:opacity-70" : "text-sol-text-dim hover:text-sol-magenta"}`}
              >
                <PinGlyph filled={!!session.is_pinned} />
              </button>
            </ShortcutTooltip>
          )}
          {labels && (
            <ShortcutTooltip label="Label session" action="session.moveToBucket" side="left">
              <button
                aria-label="Label session"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenLabels?.(session);
                }}
                className="p-1 rounded text-sol-text-dim hover:text-sol-blue transition-colors pointer-events-auto"
              >
                <Tag className="w-3.5 h-3.5" />
              </button>
            </ShortcutTooltip>
          )}
          {/* Close last: done looking at it. Its tooltip says what it does to this session. */}
          {onClose && (
            <ShortcutTooltip label={<SessionCloseTip session={session} />} action="session.close" side="left">
              <button
                aria-label="Close"
                onClick={(e) => { e.stopPropagation(); onClose(session._id); }}
                className="p-1 rounded text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-highlight transition-colors pointer-events-auto"
              >
                <ActionGlyph d={CLOSE_PATH} />
              </button>
            </ShortcutTooltip>
          )}
        </div>
  );
}

/** Kill and restore on a stashed, snoozed or killed card. */
export function CardRestoreCluster({
  session,
  variant,
  isStashed,
  onKill,
  onRestore,
}: {
  session: InboxSession;
  variant: string;
  isStashed: boolean;
  onKill?: (id: string) => void;
  onRestore?: (id: string) => void;
}) {
  return (
        <div className="absolute top-1.5 right-1.5 flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity z-[4]">
          {onKill && (
            <ShortcutTooltip label={isStashed || isClosedSession(session) ? "Kill" : "Remove from list"} side="left">
              <button
                aria-label={isStashed || isClosedSession(session) ? "Kill" : "Remove from list"}
                onClick={(e) => { e.stopPropagation(); onKill(session._id); }}
                className="p-1 rounded-md text-sol-text-dim hover:text-sol-red bg-sol-bg/95 shadow-sm border border-sol-border/30"
              >
                {isStashed || isClosedSession(session) ? <Square aria-hidden data-kill-glyph className="w-3.5 h-3.5" /> : <ActionGlyph d={CLOSE_PATH} />}
              </button>
            </ShortcutTooltip>
          )}
          {onRestore && (
            <ShortcutTooltip label="Restore" side="left">
              <button
                aria-label="Restore"
                onClick={(e) => { e.stopPropagation(); onRestore(session._id); }}
                className="p-1 rounded-md text-sol-text-dim hover:text-sol-cyan bg-sol-bg/95 shadow-sm border border-sol-border/30"
              >
                <ActionGlyph d={RESTORE_PATH} />
              </button>
            </ShortcutTooltip>
          )}
        </div>
  );
}

const FORK_HUES = [30, 60, 120, 180, 200, 220, 260, 45, 90, 160, 240, 280];

function getForkColor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = ((h << 5) - h + id.charCodeAt(i)) | 0;
  const hue = FORK_HUES[((h % FORK_HUES.length) + FORK_HUES.length) % FORK_HUES.length];
  return `hsl(${hue}, 65%, 55%)`;
}

export function ForkCorner({ colorKey }: { colorKey: string }) {
  const color = getForkColor(colorKey);
  return (
    <div
      className="absolute top-0 left-0 w-0 h-0"
      style={{
        borderTop: `10px solid ${color}`,
        borderRight: "10px solid transparent",
      }}
    />
  );
}

// Unread, said once. Weight carries it (the title goes bright and medium) and
// this dot marks the leading edge, the same two signals the chat rail uses —
// never a count, which turns a busy afternoon into a number that never reaches
// zero.
export function UnreadDot() {
  return (
    <span
      className="flex-shrink-0 w-1.5 h-1.5 rounded-full bg-sol-cyan"
      title="Unread: this moved since you last looked at it"
      aria-label="Unread"
    />
  );
}

/** The card's tick while a selection is live: every card shows its box, so
 *  the mode is visible, and the box itself toggles the card. */

export function SelectTick({ sessionId, isSelected, selecting, onToggle }: { sessionId: string; isSelected: boolean; selecting: boolean; onToggle?: (id: string) => void }) {
  if (!selecting) return null;
  const Icon = isSelected ? CheckSquare : Square;
  return (
    <button
      type="button"
      data-sv-check
      aria-label={isSelected ? "Remove from selection" : "Add to selection"}
      aria-pressed={isSelected}
      onClick={(e) => { e.stopPropagation(); onToggle?.(sessionId); }}
      className={`absolute right-1 top-1 z-10 rounded bg-sol-bg-alt/80 p-0.5 ${isSelected ? "text-sol-text" : "text-sol-text-dim/60 hover:text-sol-text"}`}
    >
      <Icon className="h-4 w-4" />
    </button>
  );
}

/** The project a session runs in, as its card shows it: the project's dot and
 *  name in its color, or a label as a path under its project (a faded prefix,
 *  then the label in its own color). Hover names the directory. Nothing for a
 *  session with neither. With a handler, a name is a button that filters the
 *  list to it, by the chip row's own gestures. */
export function SessionProjectChip({ project, label, directory, className = "", onFilterProject, onFilterLabel }: {
  /** getProjectName's answer; "unknown" when the session has no directory. */
  project: string;
  label?: string | null;
  directory?: string | null;
  className?: string;
  onFilterProject?: (e: React.MouseEvent) => void;
  onFilterLabel?: (e: React.MouseEvent) => void;
}) {
  const getLabelColor = useLabelColor();
  if (project === "unknown" && !label) return null;
  const known = project !== "unknown";
  const dot = known && <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${getLabelColor(project).dot}`} />;
  const nested = !!label && known && label.toLowerCase() !== project.toLowerCase();
  // One name, or two under a path: each is its own target when it can filter.
  const part = (name: string, cls: string, children: React.ReactNode, onFilter?: (e: React.MouseEvent) => void) =>
    onFilter ? (
      <button
        type="button"
        data-sv-filter={name}
        className={`${cls} group/part -m-0.5 p-0.5 rounded-sm cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,currentColor_14%,transparent)]`}
        onClick={(e) => { e.stopPropagation(); onFilter(e); }}
      >
        {children}
      </button>
    ) : (
      <span className={cls}>{children}</span>
    );
  return (
    <span
      className={`flex items-center min-w-0 text-meta font-medium ${getLabelColor(label ?? project).text}${className ? ` ${className}` : ""}`}
      title={`${project} · ${directory || "no directory"}`}
    >
      {nested ? (
        <>
          {/* The faded prefix gives its width up first; the label then
              truncates rather than spilling over its neighbours. */}
          {part(project, `flex items-center gap-1 min-w-0 shrink-[100] font-normal ${getLabelColor(project).text}`, <>{dot}<span className="truncate opacity-60 transition-opacity group-hover/part:opacity-100">{project}/</span></>, onFilterProject)}
          {part(label!, "min-w-0 max-w-[10rem] truncate", label, onFilterLabel)}
        </>
      ) : (
        part(label ?? project, "flex items-center gap-1 min-w-0", <>{dot}<span className="truncate">{label ?? project}</span></>, label ? onFilterLabel : onFilterProject)
      )}
    </span>
  );
}

/** Under a card whose agent spawned workers (cast spawn, workflow subs), in
 *  Full rows: how many there are, and how many wait on the person (those keep
 *  cards of their own elsewhere in the list). Folded and Compact rows name them
 *  among the card's subagents instead. Quiet ink; only "needs you" takes the
 *  accent, and it opens the first worker waiting. */
export function CardWorkersLine({
  count,
  needsYou,
  onOpen,
}: {
  count: number;
  needsYou: InboxSession[];
  onOpen: (session: InboxSession, e?: React.MouseEvent) => void;
}) {
  if (count <= 0) return null;
  const first = needsYou[0];
  return (
    <div data-sv-workers={count} className="pl-[26px] pr-2 pb-1 text-[12px] leading-tight text-sol-text-muted tabular-nums">
      <span title={`${count} ${count === 1 ? "session" : "sessions"} this agent spawned`}>
        {count} {count === 1 ? "worker" : "workers"}
      </span>
      {first && (
        <>
          <span aria-hidden> · </span>
          <button
            type="button"
            data-sv-workers-needs-you={needsYou.length}
            onClick={(e) => { e.stopPropagation(); onOpen(first, e); }}
            className="text-sol-cyan hover:underline underline-offset-2"
            title={needsYou.length === 1 ? "Open the worker waiting on you" : `Open the first of ${needsYou.length} workers waiting on you`}
          >
            {needsYou.length} {needsYou.length === 1 ? "needs" : "need"} you
          </button>
        </>
      )}
    </div>
  );
}

/** Under a card, one short row per subagent (its state's mark, its title),
 *  marks under the card's own status mark and titles on its title's edge.
 *  The mark says the state; the word is in the tooltip. A row opens that
 *  subagent; the open one is highlighted. Past the cap, the rest fold into
 *  one line of a mark and a count per state, each opening the newest of
 *  those in that state. */
export function CardSubagentRows({ rows, activeSessionId, onOpen }: {
  rows: readonly SubagentRow[];
  activeSessionId: string | null | undefined;
  onOpen: (session: InboxSession, e?: React.MouseEvent) => void;
}) {
  if (rows.length === 0) return null;
  const { shown, rest } = capSubagentRows(rows, activeSessionId);
  return (
    <div data-card-bar data-sv-subagent-rows={rows.length} className="py-[2px]">
      {shown.map(({ session, status }) => {
        const meta = SESSION_STATUS[status];
        const active = String(session._id) === activeSessionId;
        return (
          <button key={session._id} type="button" data-sv-subagent-row={session._id} data-active={active || undefined}
            {...KEEP_DRAG_OFF_CARD}
            onClick={(e) => { e.stopPropagation(); onOpen(session, e); }}
            aria-label={`${cleanTitle(sessionCardTitle(session))}, ${meta.word}`}
            className={`flex w-full min-h-[24px] items-center gap-2 pl-2 pr-3 text-left text-meta leading-tight hover:bg-sol-text/[0.04] [@media(pointer:coarse)]:min-h-11 ${active ? "bg-sol-text/[0.06]" : ""}`}>
            <span className="flex w-5 shrink-0 justify-center"><SessionStatusMark status={status} size={9} /></span>
            <span className="min-w-0 truncate text-sol-text-secondary">{cleanTitle(sessionCardTitle(session))}</span>
          </button>
        );
      })}
      {rest.length > 0 && (
        <div data-sv-subagent-overflow={rest.length} className="flex w-full min-h-[24px] items-center gap-2 pl-2 pr-3 text-meta leading-tight tabular-nums text-sol-text-muted">
          <span aria-hidden className="flex w-5 shrink-0 justify-center">+</span>
          <span className="flex items-center gap-1">
            {subagentStateGroups(rest).map((g) => {
              const words = `${g.count} more ${g.count === 1 ? "subagent" : "subagents"} ${SESSION_STATUS[g.status].word.toLowerCase()}`;
              return (
                <button key={g.status} type="button" data-sv-subagents-state={g.status} title={`${words}; open the newest`} aria-label={words}
                  {...KEEP_DRAG_OFF_CARD}
                  onClick={(e) => { e.stopPropagation(); onOpen(g.newest, e); }}
                  className="inline-flex items-center gap-1 rounded px-1 hover:bg-sol-text/[0.04] hover:text-sol-text [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-3">
                  <SessionStatusMark status={g.status} size={9} />{g.count}
                </button>
              );
            })}
          </span>
        </div>
      )}
    </div>
  );
}
