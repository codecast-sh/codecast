import type { ReactNode } from "react";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, Loader2 } from "lucide-react";
import { useBottomAnchoredList, prefersReducedMotion } from "../../hooks/useBottomAnchoredList";
import { lineGroupKey, buildChatTimeline, type TimelineRow } from "../../lib/chatTimeline";
import { isModernStyle } from "../../lib/visualStyle";
import { ChatMessage, ChatDayDivider, ChatNewDivider } from "./ChatMessage";
import type { ChatMessageView } from "./chatTypes";
import { isWritingAnswer } from "../../lib/chatViews";
import { shouldHoldChatLanding } from "./chatLanding";
import { useChatSelection } from "../../hooks/useChatSelection";
import "./chat.css";

import { useWatchEffect } from "../../hooks/useWatchEffect";
// The channel transcript.
//
// Presentational: it takes messages and handlers, never the store, so it renders
// identically from a fixture and from live data — which is how the whole surface
// gets screenshot-verified before any wiring exists.
//
// These behaviours are product decisions rather than mechanics:
//
//  1. A room OPENS AT THE BOTTOM, against the newest messages. The unread
//     rule still draws so you can find where you stopped, but it is not a
//     landing. Opening on the rule made a busy room feel like you had missed
//     the conversation happening now.
//  2. The rule SURVIVES until you leave the channel. If it vanished the moment
//     you glanced at the room, re-entering mid read would erase your place.
//     So the rule is computed from a lastReadAt frozen at entry, not from the
//     live read mark that your own reading is busy advancing.
//  3. A permalink (`?m=<id>`) into HISTORY is the exception: that row is the
//     place someone sent you. A notification names the line that just arrived,
//     which is already on the tail — centering it puts the newest line in the
//     middle of the viewport, then the pin walks it down. The tail still opens
//     at the bottom; the named row flashes if it is on screen.

type Row = TimelineRow<{
  id: string;
  authorId: string;
  createdAt: number;
  pendingAgent?: boolean;
  deleted?: boolean;
  view: ChatMessageView;
}>;

// `header` rides the list as its first virtual row, so it scrolls with the
// messages instead of standing in a second scroll region above them.
type ListRow = Row | { kind: "header"; key: string };

// Rough first guesses, refined by the height cache after one measured pass. Too
// small is better than too large: the list corrects downward without the content
// appearing to jump away from the reader.
const estimateRow = (row: ListRow | undefined): number => {
  if (!row) return 40;
  if (row.kind === "header") return 160;
  if (row.kind === "day") return 38;
  if (row.kind === "new") return 24;
  const m = row.message.view;
  if (m.deletedAt) return 26;
  if (m.agentStatus === "thinking" || m.agentStatus === "error") return 30;
  // A voice bubble is one padded line around its transcript, plus the control
  // and clock that sit on the same line as the words.
  if (m.voice) {
    const spoken = Math.max(1, Math.ceil(m.content.length / (isModernStyle() ? 100 : 80)));
    return (row.grouped ? 8 : 26) + spoken * 20;
  }
  // Characters per line of the message column: 92 in the mono face, about 20%
  // more in Modern's sans; erring high keeps the guess small.
  const lines = Math.max(1, Math.ceil(m.content.length / (isModernStyle() ? 115 : 92)));
  // A huddle digest carries its own header plus the transcript disclosure line.
  if (m.call) return 26 + lines * 21 + 22 + (m.reactions?.length ? 24 : 0) + (m.replyCount ? 26 : 0);
  return (row.grouped ? 4 : 22) + lines * 21 + (m.reactions?.length ? 24 : 0) + (m.replyCount ? 26 : 0);
};

/** How long a scroll to a linked message gets to settle on measured rows. */
const TARGET_SETTLE_MS = 500;

/** How long the list must stay at the newest message for it to count as read. A
 *  jump there lands on estimated heights, and the rows then measure taller. */
const READ_SETTLE_MS = 250;

export type ChatMessageListProps = {
  messages: ChatMessageView[];
  /** Frozen at channel entry. See the note above about why this must not be the
   *  live read mark. */
  lastReadAt?: number;
  viewerId: string;
  /** Namespaces the height cache and re-runs the initial landing. Not a real
   *  channel id in the thread panel, which namespaces by its root. */
  channelId: string;
  /** The REAL channel, for the permalink each message's timestamp carries. */
  permalinkChannelId?: string;
  knownHandles?: Set<string>;
  selfHandles?: Set<string>;
  handleNames?: Map<string, string>;
  now: number;
  hasMoreAbove?: boolean;
  isLoadingOlder?: boolean;
  onLoadOlder?: () => void;
  /** Fires when the newest message is on screen, so the caller can advance the
   *  read mark. Hands over the messages that were showing. */
  onReachedBottom?: (shown: ChatMessageView[]) => void;
  /** Is the reader actually looking at this list — tab visible, window focused?
   *  The report is WITHHELD rather than consumed while this is false, so it
   *  fires the moment they come back. Latching it under an unfocused window is
   *  how a message read on return stays bold until something newer arrives. */
  canReportRead?: boolean;
  onOpenThread?: (messageId: string) => void;
  onReact?: (messageId: string, emoji: string) => void;
  onEdit?: (messageId: string, content: string) => void;
  onDelete?: (messageId: string) => void;
  onRetryAgent?: (messageId: string) => void;
  onRetrySend?: (messageId: string) => void;
  /** The channel mirrors to Slack: rows show their Slack standing and offer
   *  "Share to Slack" for a line that stayed local. */
  slackOutbound?: boolean;
  onShareToSlack?: (messageId: string) => void;
  /** Suppresses day separators and the thread affordance. */
  inThread?: boolean;
  /** A permalink landing (/chat/<channel>?m=<id>): scroll that row into view and
   *  flash it once. This is the only case that does not pin to the bottom. */
  targetMessageId?: string;
  /** The page that should hold the target is not in `messages` yet. The target
   *  can be cached alone, so until this clears the rest arriving is the page
   *  landing, not news, and what sits at the tail was not read. */
  loading?: boolean;
  /** Rendered above the first message, inside the scroll region. */
  header?: ReactNode;
  /** The session this list sits beside: lines written from it need not say so. */
  hereSessionId?: string;
};

export const ChatMessageList = memo(function ChatMessageList({
  messages,
  lastReadAt,
  viewerId,
  channelId,
  permalinkChannelId,
  knownHandles,
  selfHandles,
  handleNames,
  now,
  hasMoreAbove,
  isLoadingOlder,
  onLoadOlder,
  onReachedBottom,
  canReportRead = true,
  onOpenThread,
  onReact,
  onEdit,
  onDelete,
  onRetryAgent,
  onRetrySend,
  slackOutbound,
  onShareToSlack,
  inThread,
  targetMessageId,
  loading,
  header,
  hereSessionId,
}: ChatMessageListProps) {
  const hasHeader = header != null && header !== false;
  const rows = useMemo<ListRow[]>(
    () => {
      const timeline = buildChatTimeline(
        messages.map((m) => ({
          id: m.id,
          authorId: m.author.id,
          groupKey: lineGroupKey(m.author, m.contextSessionId),
          createdAt: m.createdAt,
          pendingAgent: m.agentStatus === "thinking" || m.agentStatus === "streaming",
          deleted: !!m.deletedAt,
          standalone: !!m.call,
          view: m,
        })),
        { now, lastReadAt, viewerId, withoutDays: inThread },
      ) as Row[];
      return hasHeader ? [{ kind: "header", key: "header" }, ...timeline] : timeline;
    },
    [messages, lastReadAt, viewerId, now, inThread, hasHeader],
  );

  const targetIndex = useMemo(
    () =>
      targetMessageId
        ? rows.findIndex((r) => r.kind === "message" && r.message.id === targetMessageId)
        : -1,
    [rows, targetMessageId],
  );
  const holdTarget = shouldHoldChatLanding(targetIndex, rows.length);

  const list = useBottomAnchoredList({
    count: rows.length,
    getItemKey: (i) => rows[i]?.key ?? String(i),
    estimateSize: (i) => estimateRow(rows[i]),
    cacheNamespace: `chat:${channelId}`,
    // A message that changes grouping renders at a different height, so it must
    // not read the height cached under its other shape.
    rowVariantKey: (i) => {
      const r = rows[i];
      if (!r || r.kind !== "message") return "x";
      // The voice status belongs here too: a burst that flips live -> done
      // swaps a pulsing line for a play button and a clock, and reading the
      // height cached under its other shape makes the transcript jump as it
      // lands.
      return `${r.grouped ? "g" : "l"}${r.message.view.agentStatus ?? ""}${r.message.view.deletedAt ? "d" : ""}${r.message.view.voice?.status ?? ""}`;
    },
    paddingStart: 12,
    paddingEnd: 8,
    // Always the tail. A permalink into history holds the pin until that row
    // is on screen. A notification names the newest line, which is already
    // here — holding it was the mid-page-then-scroll jump.
    resetKey: channelId,
    holdLanding: holdTarget,
    hasMoreAbove,
    isLoadingOlder,
    onLoadOlder,
  });

  const { atBottom, measureAtBottom, nearBottom, userScrolled, lastVisibleIndex } = list;

  // A linked message is being placed until its page is in and the scroll to it
  // has had time to settle on measured rows. Until then where the list sits is
  // not where the reader is: nothing counts as read, and nothing scrolls away.
  const targetKey = targetMessageId ? `${channelId}|${targetMessageId}` : null;
  const [placedKey, setPlacedKey] = useState<string | null>(null);
  const placing = targetKey !== null && placedKey !== targetKey;
  useWatchEffect(() => {
    if (!placing || loading) return;
    const timer = setTimeout(() => setPlacedKey(targetKey), TARGET_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [placing, loading, targetKey, targetIndex >= 0]);

  // Report "the newest message is on screen" once per arrival at the bottom,
  // never on every scroll tick — the caller turns this into a read mark write.
  //
  // In an effect, not in the render body. The callback dispatches a store write,
  // and doing that during render makes React flush inside its own lifecycle.
  const reportedRef = useRef<string | null>(null);
  // An answer that finishes in place is new text under the same row, so the
  // number still being written is part of what was reported. The list too: two
  // threads with no replies end on the same row.
  const newestKey = rows.length
    ? `${channelId}|${rows[rows.length - 1].key}|${messages.filter(isWritingAnswer).length}`
    : "";
  // Read when the timer fires: a caller's new callback must not restart it.
  const reachedRef = useRef(onReachedBottom);
  reachedRef.current = onReachedBottom;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  useWatchEffect(() => {
    if (placing) return;
    if (!atBottom || !measureAtBottom()) {
      if (reportedRef.current !== null) reportedRef.current = null;
      return;
    }
    // Not looking: leave the arrival UNREPORTED. Marking the key consumed here
    // is what made a message that landed while the reader was in another app
    // stay unread after they came back to it.
    if (!canReportRead) return;
    if (!newestKey || reportedRef.current === newestKey) return;
    const timer = setTimeout(() => {
      if (!measureAtBottom()) return;
      reportedRef.current = newestKey;
      reachedRef.current?.(messagesRef.current);
    }, READ_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [atBottom, measureAtBottom, placing, canReportRead, newestKey]);

  // How many messages sit below the fold. This is the number on the pill, and it
  // is what makes "jump to latest" a decision rather than a leap of faith.
  const belowCount = useMemo(() => {
    if (atBottom || lastVisibleIndex < 0) return 0;
    let n = 0;
    for (let i = lastVisibleIndex + 1; i < rows.length; i++) {
      const r = rows[i];
      if (r.kind === "message" && !r.message.view.deletedAt) n++;
    }
    return n;
  }, [atBottom, lastVisibleIndex, rows]);

  const jump = useCallback(() => {
    list.scrollToBottom({ smooth: !prefersReducedMotion() });
  }, [list]);

  // Your own send always lands you at the bottom. The virtualizer's native
  // follow only acts within scrollEndThreshold of the end, and a burst of sends
  // compounds estimate error until the believed offset drifts out of that band
  // — parked a little above the bottom, your message under the composer, and no
  // pill because nothing was deliberately scrolled. Sending IS intent to be at
  // the bottom, so snap, and let scrollToBottom's retry ladder absorb the late
  // measurements. Keyed on the pending tail: only a stub this tab just wrote is
  // ever pending, so an echo rekey or someone else's message can't re-trigger.
  const tail = rows.length ? rows[rows.length - 1] : undefined;
  const ownSendKey =
    tail && tail.kind === "message" && tail.message.view.pending
      && tail.message.view.author.id === viewerId
      ? tail.key
      : null;
  // Entering a channel is a landing, not a send — a pending tail that is
  // merely already there must not snap as if this tab had just written it.
  const ownSendScrolledRef = useRef(ownSendKey);
  const ownSendChannelRef = useRef(channelId);
  if (ownSendChannelRef.current !== channelId) {
    ownSendChannelRef.current = channelId;
    ownSendScrolledRef.current = ownSendKey;
  }
  const { scrollToBottom } = list;
  useLayoutEffect(() => {
    if (!ownSendKey || ownSendScrolledRef.current === ownSendKey) return;
    ownSendScrolledRef.current = ownSendKey;
    scrollToBottom();
  }, [ownSendKey, scrollToBottom]);

  const previousMessagesRef = useRef({ channelId, messages });
  useLayoutEffect(() => {
    const previous = previousMessagesRef.current;
    previousMessagesRef.current = { channelId, messages };
    if (previous.channelId !== channelId || previous.messages.length === 0) return;
    const previousTail = previous.messages[previous.messages.length - 1];
    const previousIds = new Set(previous.messages.map((message) => message.id));
    const arrived = messages.some((message) =>
      message.author.id !== viewerId
      && !message.deletedAt
      && message.createdAt >= previousTail.createdAt
      && !previousIds.has(message.id),
    );
    if (arrived && !placing) scrollToBottom();
  }, [channelId, messages, viewerId, placing, scrollToBottom]);

  // Land on a permalinked message. Two steps, because the row may be virtualized
  // out of the DOM: scroll the virtualizer to its index first, then flash the
  // element once it has actually mounted. A target on the tail is not centered
  // (that was the mid-page-then-scroll jump); the list goes to the bottom.
  //
  // Layout, not after paint: a history jump must not flash the tail first.
  // The dependency list is deliberately narrow — the target id and whether it is
  // in the list at all. `rows` is a fresh array on every render and the list
  // handle is a fresh object, so depending on either re-runs this effect
  // continuously; the cleanup would then cancel the 60ms timer before it ever
  // fired and the flash would never appear. (It didn't, until this.)
  const targetFound = targetIndex >= 0;
  const targetIndexRef = useRef(targetIndex);
  targetIndexRef.current = targetIndex;
  const rowCountRef = useRef(rows.length);
  rowCountRef.current = rows.length;
  const listRef = useRef(list);
  listRef.current = list;
  // Placed when it is first held, and again once its page is in if that moved it.
  const placedAtRef = useRef<{ key: string; at: string } | null>(null);
  useLayoutEffect(() => {
    if (!targetKey || !targetFound) return;
    const at = `${targetIndexRef.current}/${rowCountRef.current}`;
    if (placedAtRef.current?.key === targetKey && (!placing || placedAtRef.current.at === at)) return;
    placedAtRef.current = { key: targetKey, at };
    // Found only after the list gave up waiting for it: this is its landing.
    if (!placing) setPlacedKey(null);
    if (holdTarget) {
      listRef.current.scrollToIndex(targetIndexRef.current, { align: "center" });
    } else if (!listRef.current.measureAtBottom()) {
      // The pin resets only on a channel change: a notification for the room
      // already open, read from higher up, would otherwise flash off screen.
      listRef.current.scrollToBottom();
    }
  }, [targetKey, targetFound, holdTarget, placing, loading]);

  // Fired once per target: re-flashing would make the message strobe while it is
  // being read.
  const flashedRef = useRef<string | null>(null);
  useWatchEffect(() => {
    if (!targetMessageId || !targetFound || flashedRef.current === targetMessageId) return;
    flashedRef.current = targetMessageId;
    const timer = setTimeout(() => {
      const el = document.getElementById(`chatmsg-${targetMessageId}`);
      if (!el) return;
      el.classList.add("ch-msg-flash");
      setTimeout(() => el.classList.remove("ch-msg-flash"), 1600);
    }, 60);
    return () => clearTimeout(timer);
  }, [targetMessageId, targetFound]);

  const items = list.virtualizer.getVirtualItems();
  const selectionButton = useChatSelection(list.containerRef, messages, permalinkChannelId);

  return (
    <div className="ch-list-wrap">
      <div className="ch-list" ref={list.containerRef}>
        <div className="ch-list-fill">
        {isLoadingOlder && (
          <div className="ch-loading-older" role="status">
            <Loader2 className="w-3 h-3 animate-spin" />
            <span>Loading earlier messages</span>
          </div>
        )}
        <div className="ch-list-sizer" style={{ height: list.totalSize }}>
          {items.map((item) => {
            const row = rows[item.index];
            if (!row) return null;
            // React 19 refuses a key arriving through a spread, so it is lifted
            // out and passed as its own attribute.
            // The virtualizer types its key as `Key`, which includes bigint; the
            // hook's rowProps takes string | number. Our getItemKey only ever
            // returns a string, so the narrowing is honest.
            const { key, ...rowProps } = list.rowProps({
              index: item.index,
              key: item.key as string | number,
              start: item.start,
            });
            return (
              <div key={key} {...rowProps}>
                {row.kind === "header" ? (
                  header
                ) : row.kind === "day" ? (
                  <ChatDayDivider label={row.label} />
                ) : row.kind === "new" ? (
                  <ChatNewDivider />
                ) : (
                  <ChatMessage
                    message={row.message.view}
                    grouped={row.grouped}
                    channelId={permalinkChannelId}
                    knownHandles={knownHandles}
                    selfHandles={selfHandles}
                    handleNames={handleNames}
                    now={now}
                    mine={row.message.view.author.id === viewerId}
                    inThread={inThread}
                    onOpenThread={onOpenThread}
                    onReact={onReact}
                    onEdit={onEdit}
                    onDelete={onDelete}
                    onRetryAgent={onRetryAgent}
                    onRetrySend={onRetrySend}
                    slackOutbound={slackOutbound}
                    onShareToSlack={onShareToSlack}
                    contextSessionId={
                      row.message.view.contextSessionId !== hereSessionId ? row.message.view.contextSessionId : undefined
                    }
                  />
                )}
              </div>
            );
          })}
        </div>
        </div>
      </div>

      {selectionButton}

      {/* Only while the reader has deliberately scrolled away. Showing it at rest
          would put a button over the newest message for no reason. */}
      {userScrolled && !nearBottom && (
        <button type="button" className="ch-jump" onClick={jump}>
          <ArrowDown className="w-3 h-3" />
          {belowCount > 0 ? (
            <span>
              {belowCount} new {belowCount === 1 ? "message" : "messages"}
            </span>
          ) : (
            <span>Jump to latest</span>
          )}
        </button>
      )}
    </div>
  );
});
