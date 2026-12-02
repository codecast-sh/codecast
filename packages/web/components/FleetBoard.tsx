"use client";
import { memo, Suspense, useCallback, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
  useInboxStore,
  useTrackedStore,
  sessionsWakeSig,
  pendingSendWakeSig,
  placeInboxRows,
  sessionsWithPendingSend,
  resolveShowOld,
  resolveInboxHome,
  type InboxSession,
} from "../store/inboxStore";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { rowSigExcluding } from "../store/wakeSig";
import { LivenessDot } from "./LivenessDot";
import { SessionGlyph } from "./identity";
import { identityRowOf } from "../lib/sessionIdentity";
import { sessionLivenessState } from "../lib/liveness";
import { SegmentedToggle } from "./SegmentedToggle";
import { ErrorBoundary } from "./ErrorBoundary";
import { ConversationPlaceholder } from "./ConversationPlaceholder";
import { PaneControls } from "./stage/PaneControls";
import { cleanTitle } from "../lib/conversationProcessor";
import { animatedHideSession } from "../store/undoActions";
import { getSessionRenderKey, teamInboxIdsOf } from "../store/inboxStore";
import { splitFleetBands, fleetTileMeta, fleetTileContext, fleetTileSummary, fleetProgress, type FleetBand, type FleetBands } from "./fleetBands";
import { useTitlebarHead } from "../hooks/useTitlebarHead";
import { overlayConversationId } from "../store/workspace";
import { useContextMenu, ContextMenu } from "./ui/context-menu";
import { SessionMenuItems } from "./menus/ObjectContextMenus";
import { isForeignSession } from "../lib/liveEntities";
import { useTriggerKillNotice } from "../hooks/useTriggerKillNotice";

import { useMountEffect } from "../hooks/useMountEffect";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { LivePulseDot } from "./SessionActivityLine";
import { useIsModernStyle } from "../hooks/useVisualStyle";
import { isModernStyle } from "../lib/visualStyle";
import { ModernFleetBody } from "./fleet/ModernFleetBoard";
import { hostedStopOf } from "../lib/hostedNotice";
import { dormantSplitSig, rowActivity } from "../lib/railActivity";
import { isHostedAgentType } from "@codecast/shared/contracts";
import { modernDialog, modernScrim } from "./ui/modernLook";
import { lazyNamed } from "../lib/lazyNamed";

// The drill-in shows the session page every other way of opening a session
// shows (app/inbox/QueuePageClient SessionPage: its resume ladder, the trigger
// panel, a role's page for a standing session), with the overlay's own expand
// and close in its header, as the stage pane does. Lazy: that module renders
// this board, so a static import would be a cycle.
const SessionPage = lazyNamed(() => import("../app/inbox/QueuePageClient"), "SessionPage");
// The fleet board: the inbox home surface when clientState.ui.inbox_home is
// "board" (the default). Every visible session as a dense two-line tile,
// grouped into NEEDS YOU / RUNNING / FINISHED bands — supervision by scanning,
// not reading. Clicking a tile drills in as an OVERLAY over the board (the
// workspace `secondary` slot, presentation "overlay"); close or Escape returns
// to the board. It is never a navigation — the board never unmounts.
//
// PERF CONTRACT (store/wakeSig.ts): with ~30 live sessions heartbeating every
// second, the whole `sessions` collection ref flips constantly. This component
// subscribes ONLY to sessionsWakeSig — a projection of the structural fields
// the bands branch on — so heartbeats never re-render it. Everything
// time-driven (elapsed clocks, TTL reclassification, the progress cue) rides
// useCoarseNow(15s), one shared timer. Do not add a dep on `s.sessions` or on
// a whole row here.

// Four visual levels per tile, in reading order:
//   1. TITLE   — the anchor: largest, heaviest, full-contrast.
//   2. STATE   — the second beat: bold, COLORED by meaning (amber = your move,
//                red = broken, green = alive, grey = done). This is what you
//                scan a band by, so it must be the loudest thing after the title.
//   3. BODY    — the summary: normal weight, muted, readable, clamped.
//   4. FOOTER  — project · model · msgs: smallest, dimmest, uppercase tracking
//                so it reads as metadata, not content.
// A colored rail on the tile's left edge repeats the state color so a band
// reads as a color field even before you read a word.
const TONE: Record<string, { text: string; rail: string }> = {
  amber: { text: "text-sol-yellow", rail: "bg-sol-yellow" },
  red: { text: "text-sol-red", rail: "bg-sol-red" },
  green: { text: "text-sol-green", rail: "bg-sol-green" },
  dim: { text: "text-sol-text-dim", rail: "bg-sol-border" },
};

const BAND_META: Record<FleetBand, { label: string; accent: string; box: string; count: string }> = {
  needsYou: {
    label: "NEEDS YOU",
    accent: "text-sol-yellow",
    box: "border-sol-yellow/40 bg-sol-yellow/[0.05]",
    count: "bg-sol-yellow text-sol-bg",
  },
  running: {
    label: "RUNNING",
    accent: "text-sol-green",
    box: "border-sol-green/30 bg-sol-green/[0.045]",
    count: "bg-sol-green text-sol-bg",
  },
  finished: {
    label: "FINISHED",
    accent: "text-sol-text-dim",
    box: "border-transparent bg-sol-bg-alt/40",
    count: "bg-sol-border/60 text-sol-text-dim",
  },
};

/** The Board / Feed switch — writes the persisted per-user pref. */
export function InboxHomeToggle() {
  const value = useInboxStore((s) => resolveInboxHome(s.clientState.ui));
  return (
    <SegmentedToggle
      value={value}
      onChange={(k) => useInboxStore.getState().updateClientUI({ inbox_home: k as "board" | "feed" })}
      items={[
        { key: "board", label: "Board", title: "Fleet board — every session, grouped by state" },
        { key: "feed", label: "Feed", title: "Chronological activity feed" },
      ]}
    />
  );
}

// The tile takes what the clock decides (its state line, summary and progress)
// as plain values computed by its band, never the clock itself: a 15s tick then
// re-renders only the tiles whose words or bar actually moved.
const FleetTile = memo(function FleetTile({
  session,
  band,
  metaText,
  metaTone,
  summary,
  progress,
  onOpen,
  onContextMenu,
}: {
  session: InboxSession;
  band: FleetBand;
  metaText: string;
  metaTone: keyof typeof TONE;
  summary: string;
  /** The running bar's width, a whole percent. */
  progress: number;
  onOpen: (id: string) => void;
  onContextMenu?: (e: ReactMouseEvent, session: InboxSession) => void;
}) {
  const meta = { text: metaText };
  const tone = TONE[metaTone];
  const context = fleetTileContext(session);
  const title = cleanTitle(session.title ?? "") || "Untitled";
  const finished = band === "finished";
  return (
    <button
      onClick={() => onOpen(session._id)}
      onContextMenu={onContextMenu ? (e) => onContextMenu(e, session) : undefined}
      title={`${title}\n${context}\n${meta.text}${summary ? `\n${summary}` : ""}`}
      className={`group relative flex min-w-0 flex-col items-stretch overflow-hidden rounded-md border text-left transition-colors ${
        band === "needsYou"
          ? "border-sol-yellow/50 bg-sol-card shadow-sm hover:border-sol-yellow hover:shadow"
          : band === "running"
          ? "border-sol-green/35 bg-[color-mix(in_srgb,var(--sol-green)_6%,var(--sol-card))] shadow-sm hover:border-sol-green/70 hover:shadow"
          : "border-sol-border/30 bg-transparent hover:bg-sol-card hover:border-sol-border/60"
      } pl-3 pr-2.5 pt-2 pb-2.5`}
    >
      {/* State rail: the band's color, at the edge, before any text. */}
      <span className={`absolute inset-y-0 left-0 ${finished ? "w-[2px] opacity-30" : "w-[4px] opacity-100"} ${tone.rail}`} />

      {/* 1. Title — the anchor. */}
      <span className="flex items-start gap-1.5 min-w-0">
        {/* Who the session is (session-characters.md S3), then its liveness. */}
        <SessionGlyph row={identityRowOf(session as any)} size={18} className="mt-[1px] flex-shrink-0" />
        <LivenessDot state={sessionLivenessState(session)} size="xs" className="mt-[5px] flex-shrink-0" />
        <span className={`line-clamp-2 text-[13px] leading-[1.2] tracking-tight ${finished ? "font-medium text-sol-text-muted" : "font-bold text-sol-text"}`}>
          {title}
        </span>
      </span>

      {/* 2. State — bold and colored; the scan target. line-clamp sets
          display:-webkit-box, so no `block` here or the clamp stops working. */}
      <span className={`mt-1.5 leading-4 ${tone.text} ${finished ? "text-meta font-medium" : "text-meta font-bold"} ${band === "needsYou" ? "line-clamp-2" : "truncate"}`}>
        {meta.text}
      </span>

      {/* 3. Body — the summary, readable but clearly subordinate. */}
      {summary && (
        <span className={`mt-0.5 line-clamp-2 text-meta leading-[1.35] ${finished ? "text-sol-text-dim" : "text-sol-text-muted"}`}>{summary}</span>
      )}

      {/* 4. Footer — metadata, deliberately the quietest thing on the tile. */}
      {context && (
        <span className="mt-auto pt-1.5 block truncate text-mark uppercase tracking-[0.08em] text-sol-text-dim/70">
          {context}
        </span>
      )}

      {band === "running" && (
        <span className="absolute bottom-0 left-[3px] right-0 h-[2px] bg-sol-border/25">
          <span
            className="block h-full bg-sol-green/70"
            style={{ width: `${progress}%` }}
          />
        </span>
      )}
    </button>
  );
});

// FINISHED is the band nobody scans; past this many tiles it waits for a press.
const FINISHED_TILE_CAP = 24;

function BandSection({
  band,
  rows,
  now,
  onOpen,
  onTileContextMenu,
}: {
  band: FleetBand;
  rows: InboxSession[];
  now: number;
  onOpen: (id: string) => void;
  onTileContextMenu?: (e: ReactMouseEvent, session: InboxSession) => void;
}) {
  const m = BAND_META[band];
  const [showAll, setShowAll] = useState(false);
  if (rows.length === 0 && band !== "needsYou") return null;
  const capped = band === "finished" && !showAll && rows.length > FINISHED_TILE_CAP;
  const shown = capped ? rows.slice(0, FINISHED_TILE_CAP) : rows;
  // A band holding one session reads as that session's surface, so a press
  // anywhere on it (beside the tile, its label, its count) opens it (ct-104785).
  // A press on the tile itself is the tile's own and opens it once.
  const lone = rows.length === 1 ? rows[0] : null;
  const onBandClick = lone
    ? (e: ReactMouseEvent<HTMLElement>) => {
        if ((e.target as Element).closest("button")) return;
        onOpen(lone._id);
      }
    : undefined;
  return (
    <section
      onClick={onBandClick}
      className={`rounded-lg border px-2.5 pb-2.5 pt-2 ${m.box}${lone ? " cursor-pointer" : ""}`}
    >
      <h3 className={`mb-2 flex items-center gap-2 px-0.5 text-meta font-bold tracking-[0.18em] ${m.accent}`}>
        {m.label}
        <span className={`rounded-full px-1.5 py-px text-meta font-bold tabular-nums tracking-normal ${m.count}`}>
          {rows.length}
        </span>
      </h3>
      {rows.length === 0 ? (
        <div className="px-1 pb-1 text-meta text-sol-text-dim">nothing needs you right now</div>
      ) : (
        <div className="grid items-stretch gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))" }}>
          {shown.map((s) => {
            const meta = fleetTileMeta(s, band, now);
            return (
              <FleetTile
                key={s._id}
                session={s}
                band={band}
                metaText={meta.text}
                metaTone={meta.tone}
                // The blocker line already carries the substance on a needs-you
                // tile; the summary only earns its rows where the state line is generic.
                summary={band === "needsYou" ? "" : fleetTileSummary(s, now)}
                progress={band === "running" ? Math.round(fleetProgress(s, now) * 100) : 0}
                onOpen={onOpen}
                onContextMenu={onTileContextMenu}
              />
            );
          })}
        </div>
      )}
      {capped && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="mt-2 px-1 text-meta font-medium text-sol-text-dim hover:text-sol-text modern:h-6 modern:rounded-control modern:px-2 modern:hover:bg-sol-text/[0.06]"
        >
          Show all {rows.length}
        </button>
      )}
    </section>
  );
}

/**
 * The drill-in overlay: the conversation in the workspace `secondary` slot
 * with presentation "overlay". Rendered INSIDE the board's stage container so
 * the board stays mounted (and visible at the edges) underneath — a visit,
 * not a home. Esc / ✕ / backdrop click all return to the board.
 */
// The row fields a heartbeat moves and the drill-in never reads.
const DRILL_IN_LIVENESS_FIELDS = new Set(["updated_at", "last_heartbeat", "last_metrics_at", "last_active_at", "last_message_at"]);

function FleetDrillIn() {
  const s = useTrackedStore([
    (st) => overlayConversationId(st.workspace),
    // Only this row, and only its fields that are not liveness: the whole map
    // would re-render the overlay on every other session's heartbeat, and the
    // whole row on every beat of this one (same rule as the stage's SessionPane).
    (st) => {
      const id = overlayConversationId(st.workspace);
      return id ? rowSigExcluding(st.sessions[id], DRILL_IN_LIVENESS_FIELDS) : null;
    },
  ]);
  const id = overlayConversationId(s.workspace);
  const session = id ? (s.sessions[id] ?? null) : null;

  const handleClose = useCallback(() => {
    // remember:false — the board owns this slot; closing is bookkeeping, and a
    // sticky dismissal would block the next tile's auto rules for no reason.
    useInboxStore.getState().wsHide("secondary", { remember: false });
  }, []);

  const handleExpand = useCallback(() => {
    if (!id) return;
    // ⤢ leaves the board on purpose: the conversation takes the stage.
    const store = useInboxStore.getState();
    store.wsHide("secondary", { remember: false });
    store.navigateToSession(id);
    store.setShowMySessions(false);
  }, [id]);

  // Stable, so the memoized session page holds across the overlay's renders.
  const headerEnd = useMemo(() => <PaneControls onExpand={handleExpand} onClose={handleClose} />, [handleExpand, handleClose]);

  const handleSendAndDismiss = useCallback(() => {
    if (!id) return;
    animatedHideSession(id, "stash");
    useInboxStore.getState().wsHide("secondary", { remember: false });
  }, [id]);

  const open = !!id && !!session;

  useWatchEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const t = e.target;
      // Escape inside an input means "leave the field", not "leave the visit".
      if (t instanceof HTMLElement && t.closest("input, textarea, [contenteditable='true'], [contenteditable=true]")) return;
      // Capture phase + stopPropagation: the key must not also drive whatever
      // sits under the overlay. The global shortcut registry (also capture,
      // registered at boot, so it runs first) keeps its one Escape claim —
      // clearing a message selection — and declines otherwise, which is the
      // right order: first Esc clears the selection, the next one closes.
      e.preventDefault();
      e.stopPropagation();
      handleClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, handleClose]);

  // The board OWNS this slot, so leaving the board takes the visit with it.
  // Without this, navigating to another surface mid-drill-in stranded the
  // overlay pane in the store: nothing rendered it, yet overlayConversationId
  // kept answering — and the triage chords (stash/defer/kill) target exactly
  // that id, so a destructive key could hit an invisible session.
  useMountEffect(() => {
    return () => {
      const st = useInboxStore.getState();
      if (st.workspace.secondary.presentation === "overlay" && st.workspace.secondary.pane?.kind === "conversation") {
        st.wsHide("secondary", { remember: false });
      }
    };
  });

  // A drilled-in row that vanished (killed, pruned) closes itself.
  if (!open || !id || !session) return null;

  return (
    // Deliberately NOT aria-modal: hasOpenModal() keys on that attribute, and
    // it would stand down the global shortcut dispatcher (the triage chords —
    // stash/defer/dormant/kill — target exactly this drilled-in session via
    // focusedActionSessionId) AND the hosted ConversationView's own key
    // handlers and composer autofocus. The drill-in is the conversation
    // surface itself, presented as an overlay — not a dialog that owns the
    // keyboard against it. Escape/backdrop dismissal is handled above.
    <div className="absolute inset-0 z-30 flex" role="dialog" aria-modal="false">
      <div className={`absolute inset-0 bg-sol-bg/80 ${modernScrim}`} onClick={handleClose} />
      <div className={`relative m-auto flex h-[94%] w-[min(1100px,96%)] flex-col overflow-hidden rounded-lg border border-sol-border bg-sol-bg shadow-2xl ${modernDialog({ scroll: false })}`}>
        <ErrorBoundary name="FleetDrillIn" level="panel">
          <Suspense fallback={<ConversationPlaceholder id={id} />}>
            <SessionPage
              key={getSessionRenderKey(session) || id}
              sessionId={id}
              isIdle={session.is_idle}
              onSendAndAdvance={handleClose}
              onSendAndDismiss={handleSendAndDismiss}
              lastUserMessage={session.last_user_message}
              sessionError={session.session_error}
              headerEnd={headerEnd}
            />
          </Suspense>
        </ErrorBoundary>
      </div>
    </div>
  );
}

export function FleetBoard() {
  const s = useTrackedStore([
    (st) => sessionsWakeSig(st.sessions),
    (st) => st.sessionsWithQueuedMessages,
    (st) => st.pendingMessages,
    (st) => resolveShowOld(st.clientState.ui),
    (st) => st.clientState.ui?.inbox_scope ?? "mine",
    (st) => st.currentUser?._id?.toString?.() ?? null,
    (st) => teamInboxIdsOf(st),
    (st) => st.currentSessionId,
    (st) => st.pendingSessionCreates,
    (st) => st.blockedReviveRequestedAt,
  ]);
  const titlebarRef = useTitlebarHead<HTMLDivElement>();
  // Time-driven freshness (elapsed clocks, liveness TTL, blocked-state aging)
  // gets its own low-frequency ticker; the data subscription above only wakes
  // on structural change. 15s is well under every TTL in play.
  const coarseNow = useCoarseNow(15_000);

  const showOld = resolveShowOld(s.clientState.ui);
  const inboxScope = s.clientState.ui?.inbox_scope ?? "mine";
  const meId = s.currentUser?._id?.toString?.() ?? null;
  const focusedId = s.currentSessionId;

  // THE placement chokepoint (placeInboxRows, sync-convergence C5): scope →
  // shared working-set selection → fold → placed sections — the same set the
  // panel renders, one call for the whole board.
  const categorized = useMemo(
    () => placeInboxRows(s, { focusedId, now: coarseNow }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionsWakeSig(s.sessions), inboxScope, meId, teamInboxIdsOf(s), showOld, focusedId, s.sessionsWithQueuedMessages, pendingSendWakeSig(s.pendingMessages), s.pendingSessionCreates, s.blockedReviveRequestedAt, coarseNow],
  );
  const pendingSendIds = useMemo(() => sessionsWithPendingSend(s.pendingMessages, coarseNow), [s.pendingMessages, coarseNow]);
  const bands: FleetBands = useMemo(
    () => splitFleetBands(categorized, { queued: s.sessionsWithQueuedMessages, pendingSendIds, now: coarseNow }),
    [categorized, s.sessionsWithQueuedMessages, pendingSendIds, coarseNow],
  );

  const handleOpen = useCallback((id: string) => {
    const store = useInboxStore.getState();
    // Modern opens a tile where a session opens from everywhere else (the
    // rail, the palette, a link): the inbox's own session page, with its
    // header's way back to this board and the triage keys on it. Classic
    // and Minimal keep the board under it: the same session page, in the
    // drill-in overlay (FleetDrillIn).
    if (isModernStyle()) {
      store.navigateToSession(id);
      if (store.showMySessions) store.setShowMySessions(false);
      return;
    }
    store.wsShow("secondary", { kind: "conversation", ref: id }, { presentation: "overlay" });
  }, []);

  // Right-click triage on a tile: the same shared session menu every list row
  // renders (pin/label/stash/defer/dormant/kill), so the board is a first-class
  // triage surface, not just a launcher.
  const tileMenu = useContextMenu<{ session: InboxSession; isForeign: boolean }>();
  const openTileMenu = tileMenu.open;
  const handleTileContextMenu = useCallback(
    (e: ReactMouseEvent, session: InboxSession) => {
      const meId = useInboxStore.getState().currentUser?._id?.toString?.();
      openTileMenu(e, { session, isForeign: isForeignSession(session, undefined, meId) });
    },
    [openTileMenu],
  );
  const { killWithNotice } = useTriggerKillNotice();
  // Modern bands the rail's own sections in the status vocabulary
  // (fleet/ModernFleetBoard); Classic and Minimal keep the bands above.
  const modern = useIsModernStyle();
  // What splits the Dormant band into Working, Shipping and Sleeping
  // (lib/railActivity), as one signature over just those rows: the board
  // wakes when a tile's split moves, never on a run or deploy that leaves it.
  const splitSig = useInboxStore((st) => (modern ? dormantSplitSig(st, categorized.dormant, coarseNow) : ""));
  const modernOpts = useMemo(() => ({
    queued: s.sessionsWithQueuedMessages,
    pendingSendIds,
    reviveAt: s.blockedReviveRequestedAt,
    now: coarseNow,
    stopped: (row: InboxSession) => (isHostedAgentType(row.agent_type) ? hostedStopOf(row, useInboxStore.getState().messages[row._id]) : null),
    activityOf: (row: InboxSession) => rowActivity(useInboxStore.getState(), row, coarseNow).state,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- splitSig is the split's dep
  }), [s.sessionsWithQueuedMessages, pendingSendIds, s.blockedReviveRequestedAt, coarseNow, splitSig]);

  const total = bands.needsYou.length + bands.running.length + bands.finished.length;

  return (
    <div className="relative h-full">
      <div className="h-full overflow-y-auto" data-main-scroll>
        <div className="mx-auto max-w-6xl px-4 pb-8 pt-4 sm:px-6">
          <div ref={titlebarRef} className="mb-3 flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-baseline gap-3">
              <h2 className="flex items-center gap-1.5 text-meta font-semibold tracking-[0.2em] text-sol-text">
                <LivePulseDot still className="h-1.5 w-1.5" />
                FLEET
              </h2>
              {!modern && <span className="truncate text-meta tracking-[0.1em] text-sol-text-dim">
                {bands.running.length} RUNNING · {bands.needsYou.length} NEED YOU · {bands.finished.length} FINISHED
              </span>}
            </div>
            <InboxHomeToggle />
          </div>
          {modern ? (
            <ModernFleetBody placed={categorized} opts={modernOpts} onOpen={handleOpen} onTileContextMenu={handleTileContextMenu} />
          ) : total === 0 ? (
            <div className="rounded-lg border border-sol-border/30 px-4 py-10 text-center text-sm text-sol-text-dim">
              No sessions yet — start one from the CLI or the composer.
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <BandSection band="needsYou" rows={bands.needsYou} now={coarseNow} onOpen={handleOpen} onTileContextMenu={handleTileContextMenu} />
              <BandSection band="running" rows={bands.running} now={coarseNow} onOpen={handleOpen} onTileContextMenu={handleTileContextMenu} />
              <BandSection band="finished" rows={bands.finished} now={coarseNow} onOpen={handleOpen} onTileContextMenu={handleTileContextMenu} />
            </div>
          )}
        </div>
      </div>
      <ContextMenu state={tileMenu}>
        {({ session, isForeign }) => (
          <SessionMenuItems
            session={session}
            isForeign={isForeign}
            onOpen={() => handleOpen(session._id)}
            onKill={() => killWithNotice(session._id)}
          />
        )}
      </ContextMenu>
      <FleetDrillIn />
    </div>
  );
}
