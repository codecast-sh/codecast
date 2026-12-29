import type { ReactNode } from "react";
import { memo } from "react";
import { Bell, BellOff, ChevronLeft, X } from "lucide-react";
import type { ChatAttachment } from "../../store/chatSlice";
import { selectThreadMuted, useInboxStore } from "../../store/inboxStore";
import { ChatMessage } from "./ChatMessage";
import { ChatMessageList } from "./ChatMessageList";
import { ChatComposer } from "./ChatComposer";
import type { ChatMessageView } from "./chatTypes";
import { EdgeResizeHandle, useEdgeResize } from "../../hooks/useEdgeResize";
import { RoundStrip } from "./RoundStrip";
import "./chat.css";

// The thread panel: Slack's right rail.
//
// The root message is the first row of the replies list, so the whole thread
// is one scroll. Pinned above the list, a long root (an agent's report) took
// most of the panel and left the replies a small second scroll pane under it.
//
// The replies use the same virtualized list as the channel, in `inThread` mode:
// no day separators, no nested thread affordance. Opening the panel pins to
// the latest reply; a permalink (`?m=`) is the only case that lands on a
// specific row instead. Reusing the list means a reply groups, links, reacts
// and fails to send exactly the way a channel message does, because it IS the
// same component.
//
// `rootId` is the REQUESTED root, `root` the loaded view of it. They are not the
// same thing for the first seconds of every thread, and the difference is not
// cosmetic: the composer's draft key and the list's height namespace are both
// identity. Keyed off the loaded root, a reply typed while the thread was
// opening went into the CHANNEL's draft — same key, byte for byte — and was left
// behind there when the root landed and the composer remounted.
//
// The width is the reader's, not the layout's: a drag on the left edge resizes
// the panel and the choice persists per client (same pattern as the comment
// rail, components/comments/CommentDock.tsx). There is no fixed cap: a thread
// full of code or an agent's long answer is worth most of the screen. The one
// bound is the transcript beside it, which keeps a readable column
// (MIN_TRANSCRIPT_W) however far the panel is dragged, measured against the
// shell at drag time rather than a saved number that may not fit this window.
//
// On a narrow surface the panel is the whole surface instead (chat.css, the
// ch-shell 860px query): a side panel there left neither column readable. The
// header then offers a back button to the channel in place of the close X.
// The width rides a CSS variable so that query can override it.

const MIN_W = 300;
const MIN_TRANSCRIPT_W = 360;
const DEFAULT_W = 384;
const WIDTH_KEY = "ch-thread-width";

// As wide as the shell allows while the transcript keeps its column.
const maxWidth = (handle: HTMLElement) =>
  (handle.parentElement?.parentElement?.clientWidth ?? Infinity) - MIN_TRANSCRIPT_W;

export const ChatThreadPanel = memo(function ChatThreadPanel({
  channelName,
  agentCount = 0,
  channelId,
  rootId,
  root,
  replies,
  viewerId,
  knownHandles,
  selfHandles,
  handleNames,
  teamId,
  composer,
  now,
  targetMessageId,
  loading,
  onClose,
  onSend,
  onReact,
  onEdit,
  onDelete,
  onRetrySend,
  onRetryAgent,
  canReportRead,
  onReachedBottom,
}: {
  channelName: string;
  /** Roles and sessions in the room: two or more take turns on a reply. */
  agentCount?: number;
  channelId: string;
  rootId: string;
  root: ChatMessageView | null;
  replies: ChatMessageView[];
  viewerId: string;
  knownHandles?: Set<string>;
  selfHandles?: Set<string>;
  handleNames?: Map<string, string>;
  /** The channel's team — scopes the composer's @ popup to the room's team. */
  teamId?: string;
  /** Replaces the reply composer: a visitor who cannot post sees a sign-in
   *  prompt where the box would be. */
  composer?: ReactNode;
  now: number;
  /** A permalink to a REPLY: the panel is the only place that message exists, so
   *  the link lands nowhere unless the panel scrolls to it. */
  targetMessageId?: string;
  /** The thread's page has not landed: `replies` is only what was cached. */
  loading?: boolean;
  onClose: () => void;
  onSend: (content: string, attachments?: ChatAttachment[], opts?: { broadcast?: boolean }) => string | void;
  onReact?: (messageId: string, emoji: string) => void;
  onEdit?: (messageId: string, content: string) => void;
  onDelete?: (messageId: string) => void;
  onRetrySend?: (messageId: string) => void;
  onRetryAgent?: (messageId: string) => void;
  /** The reader is actually looking: a hidden tab must not clear the header count. */
  canReportRead?: boolean;
  /** The newest reply is on screen. */
  onReachedBottom?: (shown: ChatMessageView[]) => void;
}) {
  const { width, onResizeDown } = useEdgeResize({ storageKey: WIDTH_KEY, min: MIN_W, fallback: DEFAULT_W, max: maxWidth });

  return (
    <aside
      className="ch-thread"
      aria-label="Thread"
      style={{ "--ch-thread-w": `${width}px` } as React.CSSProperties}
    >
      <EdgeResizeHandle onResizeDown={onResizeDown} />
      <div className="ch-thread-head">
        <button type="button" className="ch-thread-back" title={`Back to #${channelName}`} onClick={onClose}>
          <ChevronLeft className="w-4 h-4" />
        </button>
        <div className="ch-thread-heading">
          <div className="ch-thread-title">Thread</div>
          {/* The count lives on the divider under the root, where it separates
              subject from answers. Saying it twice, 150px apart, told the reader
              the same number in one glance. */}
          <div className="ch-thread-sub">#{channelName}</div>
        </div>
        {viewerId && <ThreadMuteButton channelId={channelId} rootId={rootId} />}
        <button type="button" className="ch-tool ch-thread-close" title="Close thread" onClick={onClose}>
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <ChatMessageList
        messages={replies}
        viewerId={viewerId}
        channelId={`thread:${rootId}`}
        permalinkChannelId={channelId}
        knownHandles={knownHandles}
        selfHandles={selfHandles}
        handleNames={handleNames}
        now={now}
        inThread
        targetMessageId={targetMessageId}
        loading={loading}
        canReportRead={canReportRead}
        onReachedBottom={onReachedBottom}
        header={root && (
          <>
            <div className="ch-thread-root">
              <ChatMessage
                message={root}
                channelId={channelId}
                knownHandles={knownHandles}
                selfHandles={selfHandles}
                now={now}
                mine={root.author.id === viewerId}
                inThread
                onReact={onReact}
                onEdit={onEdit}
                onDelete={onDelete}
                onRetrySend={onRetrySend}
                onRetryAgent={onRetryAgent}
              />
            </div>
            <RoundStrip rootId={rootId} round={root.round} />
            {replies.length > 0 && (
              <div className="ch-thread-replies-label">
                {replies.length} {replies.length === 1 ? "reply" : "replies"}
              </div>
            )}
          </>
        )}
        onReact={onReact}
        onEdit={onEdit}
        onDelete={onDelete}
        onRetrySend={onRetrySend}
        onRetryAgent={onRetryAgent}
      />

      {composer ?? <ChatComposer
        channelId={channelId}
        threadRootId={rootId}
        teamId={teamId}
        // Where the reply goes, said where the person is about to type: the
        // room's agents in turn (chatRounds), or the session that started
        // the thread (chat.ts maybeRelayToOriginSession).
        placeholder={agentCount >= 2
          ? "Reply… the room's agents answer one at a time"
          : root?.author.session ? `Reply to ${root.author.name} — delivered into its session` : "Reply…"}
        channelName={channelName}
        onSend={onSend}
        compact
      />}
    </aside>
  );
});

// Silences this thread's reply notifications for the viewer. Mentions still
// reach them, and the unread badge stays.
function ThreadMuteButton({ channelId, rootId }: { channelId: string; rootId: string }) {
  const muted = useInboxStore((s) => selectThreadMuted(s, channelId, rootId));
  const setMuted = useInboxStore((s) => s.setChatThreadMuted);
  return (
    <button
      type="button"
      className={`ch-tool ch-thread-mute${muted ? " ch-thread-mute-on" : ""}`}
      title={muted ? "Replies muted. Turn notifications back on" : "Mute notifications for replies"}
      aria-pressed={muted}
      onClick={() => setMuted(channelId, rootId, !muted)}
    >
      {muted ? <BellOff className="w-3.5 h-3.5" /> : <Bell className="w-3.5 h-3.5" />}
    </button>
  );
}
