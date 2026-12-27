"use client";

import { memo, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { useDerivedSize } from "../../hooks/useDerivedSize";
import { useHeaderPlacement } from "../../hooks/useDrawnInSplit";
import { EdgeResizeHandle, useEdgeResize } from "../../hooks/useEdgeResize";
import { useT } from "../../hooks/useI18n";
import { useOverviewEnabled } from "../../hooks/useOverviewEnabled";
import { useOverviewFirstLook } from "../../hooks/useOverviewFirstLook";
import { useSessionNarrative } from "../../hooks/useSessionNarrative";
import { useSessionWaiting } from "../../hooks/useSessionWaiting";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { teamMembersOf } from "../../lib/activeTeam";
import { newAsksSince, overviewView, type NewAsk } from "../../lib/overviewView";
import { resolveOverviewOpen } from "../../lib/uiPrefDefaults";
import { selectCommentRailOpen, useInboxStore } from "../../store/inboxStore";
import { OVERVIEW_DEFAULT_W, OVERVIEW_MAX_W, OVERVIEW_MIN_W, overviewDockWidth, overviewPlace, overviewRoom, toggleOverview, useOverviewRailStore } from "../../store/overviewRailStore";
import { WaitingRow } from "../conversation/WaitingRow";
import { OverviewPanel } from "./OverviewPanel";

// The session overview, docked at the conversation's right edge like the
// comments (comments/CommentDock), which take the edge while they are open. It
// makes its own room by handing its width to the conversation. Where that would
// leave the conversation too narrow to read well it stays away until asked for,
// and in a pane that cannot hold both it then lies over the transcript.

const WIDTH_KEY = "cc-overview-width";
const SLIDE_MS = 240;
/** Below this the overview covers the pane whole: a strip of transcript beside it reads as a mistake. */
const NARROW_PANE = OVERVIEW_MIN_W + 200;

/** What people wrote since the overview, as one string: a streaming reply on the same list wakes nothing. */
function useNewAsks(conversationId: string, after: number | undefined): NewAsk[] {
  const sig = useInboxStore((s) => {
    const asks = newAsksSince(s.messages[conversationId] as any, after);
    return asks.length ? JSON.stringify(asks) : "";
  });
  return sig ? JSON.parse(sig) : [];
}

function Contents({ conversationId, onJump }: { conversationId: string; onJump: (messageId: string, at: number) => void }) {
  const asked = useOverviewRailStore((s) => s.peek === conversationId);
  const row = useSessionNarrative(conversationId, true, asked);
  const newAsks = useNewAsks(conversationId, row?.covered_at);
  const waiting = useSessionWaiting(conversationId);
  const { workState } = useHeaderPlacement(conversationId);
  const first = useOverviewFirstLook(conversationId, !row?.narrative, workState);
  const meId = useInboxStore((s) => s.currentUser?._id?.toString());
  const ownerId = useInboxStore((s) => (s.sessions[conversationId] as any)?.user_id?.toString() ?? (s.conversations[conversationId] as any)?.user_id?.toString());
  const members = useInboxStore(teamMembersOf);
  const nameOf = (id: string) => { const m = members?.find((u: any) => String(u._id) === id); return m?.name?.split(" ")[0] ?? m?.github_username; };
  return (
    <OverviewPanel
      view={overviewView({ row, workState, newAsks, waiting: waiting.length })}
      first={first}
      coveredAt={row?.covered_at}
      updating={row?.status === "pending"}
      who={{ meId, ownerId, nameOf }}
      onJump={onJump}
      waiting={waiting.length ? waiting.map((item) => <WaitingRow key={item.key} item={item} />) : null}
    />
  );
}

function Rail({ conversationId, onJumpToMessage, onWidth }: { conversationId: string; onJumpToMessage: (messageId: string, at?: number) => void; onWidth: (w: number) => void }) {
  const t = useT();
  const open = useInboxStore((s) => resolveOverviewOpen(s.clientState.ui));
  const commentsOpen = useInboxStore(selectCommentRailOpen);
  const empty = useInboxStore((s) => (s.sessions[conversationId] as any)?.message_count === 0);
  const peeking = useOverviewRailStore((s) => s.peek === conversationId);
  const squeeze = useOverviewRailStore((s) => s.squeeze);
  const setShown = useOverviewRailStore((s) => s.setShown);
  const frame = useRef<HTMLDivElement>(null);
  const paneWidth = useDerivedSize(frame, (w) => Math.round(w / 20) * 20, () => 0, true);
  const { width, onResizeDown } = useEdgeResize({ storageKey: WIDTH_KEY, min: OVERVIEW_MIN_W, max: () => overviewDockWidth(paneWidth, OVERVIEW_MAX_W), fallback: OVERVIEW_DEFAULT_W });
  const dockWidth = overviewDockWidth(paneWidth, width);
  const room = overviewRoom(paneWidth);
  const place = empty || !paneWidth ? "hidden" : overviewPlace({ open, peeking, squeeze, room, commentsOpen });
  const shown = place !== "hidden";

  // The words stay through the slide out, then go, so a closed rail reads and asks for nothing.
  const [mounted, setMounted] = useState<string | null>(null);
  useWatchEffect(() => {
    if (shown) return setMounted(conversationId);
    const timer = setTimeout(() => setMounted(null), SLIDE_MS);
    return () => clearTimeout(timer);
  }, [shown, conversationId]);
  // Before paint, so the conversation is never drawn at full width under an overview that is already there.
  useLayoutEffect(() => {
    onWidth(place === "docked" ? dockWidth : 0);
    return () => onWidth(0);
  }, [place, dockWidth]);
  useWatchEffect(() => {
    setShown(conversationId, { place, room });
    return () => setShown(conversationId, null);
  }, [conversationId, place, room]);

  const jump = (messageId: string, at: number) => {
    // Over the transcript it would cover the very message it opens.
    if (place === "over") toggleOverview();
    onJumpToMessage(messageId, at);
  };
  return (
    <>
      <div ref={frame} aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-0" />
      {/* Drawn once the pane is measured, and anew for each session: it appears where it belongs, and slides only when opened or closed. */}
      {paneWidth > 0 && <aside key={conversationId} className={`cc-railx cc-overview${shown ? "" : " cc-railx--closed"}`} style={{ width: dockWidth || (paneWidth < NARROW_PANE ? "100%" : width) }} aria-hidden={!shown} aria-label={t("Overview")} data-overview={place}>
        {(shown || mounted === conversationId) && (
          <>
            {place === "docked" && <EdgeResizeHandle onResizeDown={onResizeDown} />}
            <header className="cc-railx-head">
              <span className="cc-railx-title">{t("Overview")}</span>
              <span className="cc-panel__actions">
                <button type="button" onClick={toggleOverview} className="cc-panel__btn is-close" title={t("Hide overview")} aria-label={t("Hide overview")}>
                  <X className="w-3.5 h-3.5" />
                </button>
              </span>
            </header>
            <Contents conversationId={conversationId} onJump={jump} />
          </>
        )}
      </aside>}
    </>
  );
}

export const OverviewDock = memo(function OverviewDock(props: { conversationId: string; onJumpToMessage: (messageId: string, at?: number) => void; onWidth: (w: number) => void }) {
  if (!useOverviewEnabled(props.conversationId)) return null;
  // Not keyed by session: an open overview keeps its room in the conversation across a switch.
  return <Rail {...props} />;
});
