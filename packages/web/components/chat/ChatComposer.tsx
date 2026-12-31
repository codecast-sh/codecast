import { memo, useCallback, useRef, useState } from "react";
import { Bot, Headphones, MoreHorizontal } from "lucide-react";
import { SlackLogo } from "../SlackLogo";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { WalkiePttButton } from "../calls/WalkiePtt";
import { MessageInput } from "../MessageInput";
import { ComposerAttachButton } from "./ComposerAttachButton";
import { KeyCap, MenuKeyCaps } from "../KeyboardShortcutsHelp";
import { useTypingMembers, useTypingReporter } from "../../hooks/useChatTyping";
import { TypingIndicator } from "./TypingIndicator";
import { slackComposerDelivery } from "../../lib/slackDelivery";
import { useSlackConnect } from "../../hooks/useSlackConnect";
import { useInboxStore, useTrackedStore } from "../../store/inboxStore";
import { useChannelSlackLink } from "../../hooks/useChannelSlackLink";
import { useSlackConnected } from "../../hooks/useSlackConnected";
import { SlackSyncDialog } from "./SlackSyncDialog";
import { SlackConnectedNotice, SlackConnectPrompt } from "./SlackConnectPrompt";
import type { ChatAttachment } from "../../store/chatSlice";
import { chatDraftKey } from "../../lib/chatDraftKey";
import { sentChatMessageId } from "../../store/chatSlice";
import { isConvexId } from "../../lib/entityLinks";
import { HandToAgentReview } from "./HandToAgent";
import { MAX_CHAT_CONTENT } from "@codecast/convex/convex/chatText";
import "./chat.css";

// The chat composer.
//
// It is the app's own MessageInput in `bareComposer` mode — the exact reuse the
// comment composer already makes (components/comments/CommentComposer.tsx). That
// one component carries mention autocomplete, image paste and drag-drop,
// auto-grow, the draft that survives a reload, and a submit path that clears the
// box synchronously so Enter never feels laggy. Reimplementing any of that here
// would give chat a second, worse text box that drifts from the one people
// already know.
//
// Images ride the same machinery: paste/drop/pick lands in MessageInput's
// thumbnail strip and its upload pipeline, and the gate hands them over as chat
// attachments. A send with uploads still in flight goes into the conversation
// at once with their blob previews; the store delivers it the moment they
// settle (sendChatMessage).
//
// The draft key is the composer's identity (lib/chatDraftKey).
//
// Typing presence starts and ends here too. The reporter listens to the input
// events that BUBBLE out of MessageInput's textarea — no prop threaded through
// the shared component — and the matching indicator sits in the foot row, so
// both halves of the feature live at the one point that knows the scope
// (channel vs thread).

export const ChatComposer = memo(function ChatComposer({
  channelId,
  threadRootId,
  teamId,
  placeholder,
  channelName,
  onSend,
  autoFocus,
  compact,
  dropFilesRef,
  walkieRoomKey,
  walkieRing,
}: {
  channelId: string;
  threadRootId?: string;
  /** The channel's team. The composer's conversationId is a draft key, not a
   *  session, so without this the mention scope silently falls to PERSONAL and
   *  every team task/doc/plan vanishes from the @ popup. */
  teamId?: string;
  placeholder: string;
  /** Names the "Also send to #channel" checkbox — offered only in a thread
   *  (Slack's broadcast). Absent = no checkbox. */
  channelName?: string;
  onSend: (content: string, attachments?: ChatAttachment[], opts?: { broadcast?: boolean; syncLocalOnly?: boolean }) => string | void;
  autoFocus?: boolean;
  /** The thread panel is narrower and sits under its own scroll region. */
  compact?: boolean;
  /** Handed to the page so the whole transcript is a drop target: files dropped
   *  anywhere on the channel land in this composer's thumbnail strip. */
  dropFilesRef?: React.MutableRefObject<((files: File[]) => void) | null>;
  /** The DM's call room, which turns the foot row's mic into push-to-talk.
   *  Absent in a channel and in a thread: v1 walkie is a DM conversation, and
   *  a burst spoken into a thread would land where nobody is listening. */
  walkieRoomKey?: string;
  /** Who a ring under the key rings — the DM's people. Absent: no ring. */
  walkieRing?: string[];
}) {
  const draftKey = chatDraftKey(channelId, threadRootId);
  // The channel is already open, so keying the mic needs no lookup — but the
  // walkie asks at press time, the same way the hover card does.
  const resolveChannelId = useCallback(() => channelId, [channelId]);
  // A burst is a line in the conversation, and a thread is somewhere else.
  const offerWalkie = !!walkieRoomKey && !threadRootId;
  const typing = useTypingReporter(channelId, threadRootId);
  const typists = useTypingMembers(channelId, threadRootId);
  const ownDropRef = useRef<((files: File[]) => void) | null>(null);
  const dropRef = dropFilesRef ?? ownDropRef;
  // Slack's "also send to #channel". Per-send, not sticky: it resets after each
  // send, because broadcasting is a choice about ONE message, not a mode.
  const [broadcast, setBroadcast] = useState(false);
  const offerBroadcast = !!threadRootId && !!channelName;
  // Per line, like broadcast: the mirror is the channel's rule, and this is
  // one person deciding that ONE line stays home. Resets after the send.
  const [localOnly, setLocalOnly] = useState(false);
  const [handTo, setHandTo] = useState(false);
  const [handing, setHanding] = useState<{ clientId: string; message: Promise<string>; content: string } | null>(null);
  const threadHeld = useInboxStore((st) => {
    const root = threadRootId ? (st.chatMessages[threadRootId] as { bound_session_id?: string; origin?: string; origin_session_id?: string } | undefined) : undefined;
    const bound = root?.bound_session_id;
    return !!root && ((!!bound && (isConvexId(bound) || !!(st.sessions as Record<string, unknown>)[bound])) || (root.origin === "agent" && !!root.origin_session_id));
  });
  const offerHand = !threadHeld;
  const slackLink = useChannelSlackLink(channelId);
  const s = useTrackedStore([(state) => state.currentUser?._id]);
  const slack = slackComposerDelivery(slackLink, s.currentUser?._id, !!threadRootId);
  const offerSlack = !!slack;
  const canSendSlack = slack?.auth === "ready";
  const onlyHere = localOnly || (offerSlack && !canSendSlack);
  const slackConnect = useSlackConnect(slackLink?.team_id, `/chat/${channelId}${threadRootId ? `?m=${threadRootId}` : ""}`);
  const [mirrorFor, setMirrorFor] = useState<string | null>(null);
  const isDm = useInboxStore((st) => st.chatChannels[channelId]?.kind === "dm");
  const slackConnected = useSlackConnected(channelId, draftKey, slack?.auth);
  // A DM Slack will not take replies in (Slackbot's) has nobody on this side
  // to talk to either, so the room only reads.
  if (slackLink?.kind === "dm" && slackLink.slack_read_only) {
    return (
      <div className={`ch-guest-post${compact ? " ch-guest-post-compact" : ""}`}>
        <SlackLogo className="w-3.5 h-3.5" muted />
        <span className="ch-guest-post-text">Read only: Slack does not accept replies here</span>
      </div>
    );
  }
  return (
    <>
    <div
      className="ch-composer"
      style={compact ? { margin: "0 12px 12px" } : undefined}
      onInput={typing.onTyping}
    >
      {slackConnected.connected && (!slack || canSendSlack) && (
        <SlackConnectedNotice
          room={isDm || slackLink?.kind === "dm" ? (canSendSlack ? "dm" : "local-dm") : slackLink ? "mirrored" : "unmirrored"}
          onSetUpMirror={() => setMirrorFor(channelId)}
          onDismiss={slackConnected.dismiss}
        />
      )}
      {slack && <SlackConnectPrompt auth={slack.auth} connected={slackConnected.connected} busy={slackConnect.busy} started={slackConnect.started} error={slackConnect.error} onConnect={slackConnect.connect} />}
      <MessageInput
        // Remount on a channel or thread switch so the box never carries the
        // previous room's draft into the new one.
        key={draftKey}
        conversationId={draftKey}
        bareComposer
        chatMentionMode
        mentionTeamId={teamId}
        composerPlaceholder={placeholder}
        autoFocusInput={autoFocus}
        maxLength={MAX_CHAT_CONTENT}
        onDropFiles={dropRef}
        onGateSend={async (text: string, images) => {
          typing.stop();
          const content = text.trim();
          const attachments: ChatAttachment[] = (images ?? []).map((img) =>
            img.storageId
              ? { storage_id: img.storageId, mime: img.mime }
              : { storage_id: "", mime: img.mime, preview_url: img.previewUrl },
          );
          if (!content && attachments.length === 0) return;
          const sendOpts: { broadcast?: boolean; syncLocalOnly?: boolean } = {};
          if (offerBroadcast && broadcast) sendOpts.broadcast = true;
          if (offerSlack && onlyHere) sendOpts.syncLocalOnly = true;
          const clientId = onSend(
            content,
            attachments.length ? attachments : undefined,
            Object.keys(sendOpts).length > 0 ? sendOpts : undefined,
          );
          if (handTo && offerHand && clientId) {
            const message = sentChatMessageId(clientId);
            message.catch(() => {});
            setHanding({ clientId, message, content });
          }
          slackConnected.dismiss();
          setBroadcast(false);
          setLocalOnly(false);
          setHandTo(false);
        }}
        composerFoot={<>
          <ComposerAttachButton dropRef={dropRef} />
          {offerWalkie && (
            <span className="walkie-seat">
              <WalkiePttButton
                roomKey={walkieRoomKey}
                resolveChannelId={resolveChannelId}
                size="sm"
                icon={Headphones}
                title="Talk to them — click again to stop"
                ring={walkieRing ? { toUserIds: walkieRing } : undefined}
              />
            </span>
          )}
          <TypingIndicator members={typists} />
          <Popover>
            <PopoverTrigger asChild>
              <button type="button" className="ch-composer-options" aria-label="Message options" title="Message options">
                {offerSlack && <SlackLogo className="w-3 h-3" muted={!canSendSlack || localOnly} />}
                {onlyHere && <span>Only in Codecast</span>}
                {broadcast && <span>Also in #{channelName}</span>}
                {handTo && offerHand && <span className="ch-composer-hand"><Bot className="w-3 h-3" />Agent</span>}
                <MoreHorizontal className="w-4 h-4" />
              </button>
            </PopoverTrigger>
            <PopoverContent side="top" align="end" sideOffset={8} className="ch-composer-menu" aria-label="Message options">
              {(offerHand || offerSlack || offerBroadcast) && <div className="ch-composer-delivery">
                <span className="ch-composer-menu-heading">This message</span>
                {offerSlack && (
                  <label className="ch-composer-choice">
                    <input type="checkbox" checked={canSendSlack && !localOnly} disabled={!canSendSlack} onChange={(e) => setLocalOnly(!e.target.checked)} />
                    <SlackLogo className="w-3.5 h-3.5" muted={!canSendSlack || localOnly} />
                    <span>Also send to {slack?.destination}</span>
                  </label>
                )}
                {offerBroadcast && (
                  <label className="ch-composer-choice">
                    <input type="checkbox" checked={broadcast} onChange={(e) => setBroadcast(e.target.checked)} />
                    <span>Also send to #{channelName}</span>
                  </label>
                )}
                {offerHand && <label className="ch-composer-choice" data-hand-choice>
                  <input type="checkbox" checked={handTo} onChange={(e) => setHandTo(e.target.checked)} />
                  <Bot className="w-3.5 h-3.5" />
                  <span>Hand to agent</span>
                </label>}
              </div>}
              <div className="ch-composer-shortcuts">
                <span className="ch-composer-menu-heading">Keyboard shortcuts</span>
                <div><span>Send message</span><span><KeyCap size="xs">Enter</KeyCap></span></div>
                <div><span>New line</span><span><KeyCap size="xs">Shift</KeyCap><KeyCap size="xs">Enter</KeyCap></span></div>
                <div><span>Mention someone</span><span><KeyCap size="xs">@</KeyCap></span></div>
                {offerWalkie && <div><span>Toggle voice</span><MenuKeyCaps action="chat.pushToTalk" className="inline-flex items-center gap-[2px]" /></div>}
              </div>
            </PopoverContent>
          </Popover>
        </>}
      />
    </div>
    {/* Dialogs sit beside the composer: React events bubble through a portal,
        so typing in one inside it would report this person as typing here. */}
    {mirrorFor === channelId && <SlackSyncDialog channelId={channelId} onClose={() => { setMirrorFor(null); slackConnected.dismiss(); }} />}
    {handing && (
      <HandToAgentReview
        channelId={channelId}
        rootKey={threadRootId ?? handing.clientId}
        message={handing.message}
        preview={threadRootId ? handing.content : undefined}
        onClose={() => setHanding(null)}
      />
    )}
    </>
  );
});
