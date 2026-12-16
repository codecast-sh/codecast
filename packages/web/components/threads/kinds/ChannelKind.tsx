import { useCallback, useState } from "react";
import { Bot, Hash, Lock } from "lucide-react";
import { useInboxStore } from "../../../store/inboxStore";
import type { ChatAttachment, ChatRailChannel } from "../../../store/chatSlice";
import { useChannelMessages, useChannelMessagesSync, useReadWhileSeen } from "../../../hooks/useChatSync";
import { channelDisplayName } from "../../../lib/chatViews";
import type { ThreadCardModel } from "../../../lib/threadCards";
import { ChatComposer } from "../../chat/ChatComposer";
import { ChatTimelineRows, ThreadUnavailableNote } from "./ChatThreadKind";
import { useThreadsPage } from "../threadsContext";
import { EarlierButton } from "../readerFold";
import { useReaderFold } from "../../../hooks/useReaderFold";

// The channel kind: a room's new lines, Slack's All Unread group. The head
// names the room; the body is the lines that landed since the reader last
// read it, one earlier line for context, the rest behind "show earlier". It
// carries no composer until the reader asks to reply (the `r` key), so a
// skim down the page stays a skim. The channel page's read law applies: the
// room is marked read while the reader is present with the group on screen.

function channelOf(card: ThreadCardModel): ChatRailChannel {
  return card.source as ChatRailChannel;
}

export function ChannelGlyph({ card }: { card: ThreadCardModel }) {
  const c = channelOf(card);
  if (c.isPrivate) return <Lock className="w-3 h-3" />;
  if (c.kind === "agents") return <Bot className="w-3 h-3" />;
  return <Hash className="w-3 h-3" />;
}

export function ChannelLabel({ card }: { card: ThreadCardModel }) {
  const { members } = useThreadsPage();
  return <>{channelDisplayName(channelOf(card), members)}</>;
}

export function ChannelExpanded({
  card,
  seen,
  frozenReadAt,
  focusComposer,
}: {
  card: ThreadCardModel;
  present: boolean;
  seen: boolean;
  frozenReadAt: number;
  focusComposer: boolean;
}) {
  const channel = channelOf(card);
  const channelId = channel.id;
  const { members } = useThreadsPage();
  const feed = useChannelMessagesSync(channelId);
  const messages = useChannelMessages(channelId);
  const newestId = messages.length ? messages[messages.length - 1].id : undefined;
  const fold = useReaderFold(messages, (m) => m.createdAt, frozenReadAt);

  useReadWhileSeen(channelId, seen, feed, `${newestId}|${channel.unreadCount}`);

  // The composer appears on the first reply request and stays for the visit.
  const [replying, setReplying] = useState(false);
  if (focusComposer && !replying) setReplying(true);

  const send = useCallback(
    (content: string, attachments?: ChatAttachment[]) => useInboxStore.getState().sendChatMessage(channelId, content, { attachments }),
    [channelId],
  );

  if (feed.unavailable) return <ThreadUnavailableNote />;

  return (
    <div className="th-card-open">
      <EarlierButton count={fold.hidden} noun="message" onClick={fold.showAll} />
      <ChatTimelineRows messages={fold.visible} channelId={channelId} frozenReadAt={frozenReadAt} />
      {replying && (
        <ChatComposer
          channelId={channelId}
          teamId={channel.teamId}
          placeholder={`Message #${channelDisplayName(channel, members)}`}
          onSend={send}
          compact
          autoFocus={focusComposer}
        />
      )}
    </div>
  );
}
