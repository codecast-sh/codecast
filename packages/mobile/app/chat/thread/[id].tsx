import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useActiveTeamFeature } from '@/lib/teamFeatures';
import { StyleSheet, FlatList, TouchableOpacity, View as RNView, Platform, AppState } from 'react-native';
import { KeyboardAvoidingView } from '@/components/KeyboardAvoidingView';
import { Text as RNText } from '@/components/Themed';
import * as Haptics from 'expo-haptics';
import { copyToClipboard } from '@/lib/clipboard';
import { setChatFocus, clearChatFocus } from '@/lib/chatFocus';
import { createThreadReader, threadLinkStep } from '@/lib/threadReading';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter, Stack, useFocusEffect } from 'expo-router';
import { useMutation } from 'convex/react';
import { api } from '@codecast/convex/convex/_generated/api';
import { useInboxStore, selectChannelReadMarker, selectThreadMuted } from '@codecast/web/store/inboxStore';
import { useThreadMessages, useThreadSync } from '@codecast/web/hooks/useChatSync';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { Theme, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { lineGroupKey, buildChatTimeline, memberHandle, dmOtherIds } from '@codecast/shared/chat';
import { channelDisplayName, threadViewMarker } from '@codecast/web/lib/chatViews';
import { MessageRow, fromChatView, type MobileChatMessage } from '@/components/chat/MessageRow';
import { type MentionCandidate } from '@/components/chat/MentionStrip';
import { useSessionIdentityLookup } from '@/components/identity';
import { ChatComposerBar } from '@/components/chat/ChatComposerBar';
import { MAX_CHAT_CONTENT } from '@codecast/convex/convex/chatText';
import { MessageActionsSheet, type MessageAction } from '@/components/chat/MessageActionsSheet';
import { ImageViewer } from '@/components/chat/ImageViewer';
import { TypingRow } from '@/components/chat/TypingRow';
import type { ChatAttachmentArg } from '@/components/chat/chatUpload';
import { appAlert } from '@/lib/popups';
import { teamMembersOf } from '@codecast/web/lib/activeTeam';

// One thread: the root as the subject, the replies under it, and a composer
// that says out loud when a plain reply will reach the anchor. That hint comes
// from the SERVER (getThread.anchor.armed, computed by the same rule the send
// path applies) — the one place it can never disagree with what sending does.
//
// Reads are honest here too: the CHANNEL's mark advances to the newest reply,
// but only while this screen is focused and the app is foregrounded.

export default function ChatThreadScreen() {
  const Theme = useTheme();
  const { id, channel: channelParam, m: targetParam } = useLocalSearchParams<{ id: string; channel?: string; m?: string }>();
  const rootId = id as string;
  const router = useRouter();

  // LOCAL FIRST, like the channel screen: the root and its replies read from
  // the store (a reply the channel page or a push prefetch already holds
  // paints at once); useThreadSync only feeds it.
  const currentUser = useInboxStore((s) => s.currentUser) as any;
  const viewerId = currentUser?._id ? String(currentUser._id) : '';

  const chatOn = useActiveTeamFeature("chat");
  const thread = useThreadSync(chatOn === false ? undefined : rootId);
  const { root, replies } = useThreadMessages(rootId);
  const rootRow = useInboxStore((s) => s.chatMessages[rootId]) as any;
  const channelId = (rootRow?.channel_id ?? channelParam) as string | undefined;
  const channel = useInboxStore((s) => (channelId ? s.chatChannels[channelId] : undefined)) as any;
  const teamMembers = useInboxStore(teamMembersOf) as any[];
  const muted = useInboxStore((s) => (channelId ? selectThreadMuted(s, channelId, rootId) : false));
  const memberById = useMemo(() => {
    const map = new Map<string, any>();
    for (const m of teamMembers ?? []) if (m) map.set(String(m._id), m);
    return map;
  }, [teamMembers]);

  // Completion candidates carry the SAME handles the server resolves
  // (memberHandle) — a handle the strip offers is a handle a send will honour.
  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    const out: MentionCandidate[] = [];
    for (const m of teamMembers ?? []) {
      if (!m) continue;
      const handle = memberHandle(m as any);
      if (!handle) continue;
      out.push({
        id: String(m._id),
        handle,
        name: m.name || handle,
        avatarUrl: (m as any).github_avatar_url || (m as any).image || undefined,
        isAgent: (m as any).is_bot,
      });
    }
    return out;
  }, [teamMembers]);

  // The gate for rendered mentions: exactly the handles the strip offers and
  // the server resolves. One vocabulary end to end.
  const knownHandles = useMemo(
    () => new Set(mentionCandidates.map((c) => c.handle.toLowerCase())),
    [mentionCandidates],
  );

  const [sheetTarget, setSheetTarget] = useState<MobileChatMessage | null>(null);
  const [editing, setEditing] = useState<{ messageId: string; content: string } | null>(null);
  const [viewerUri, setViewerUri] = useState<string | null>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);

  const stopAnchor = useMutation(api.chat.stopAnchorReply);
  const setFollow = useMutation(api.chat.setAnchorFollow);

  const [now, setNow] = useState(() => Date.now());
  const anyThinking = replies.some((m) => m.agentStatus === 'thinking' || m.agentStatus === 'streaming');
  useEffect(() => {
    if (!anyThinking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [anyThinking]);

  // ── Honest reading ────────────────────────────────────────────────────────
  // Reading a thread advances the CHANNEL's read mark to the newest row —
  // without this, a channel whose latest activity lives in threads would badge
  // forever, because the channel view alone can never reach those rows. But
  // only while the person is actually looking (focused + foregrounded).
  const focusedRef = useRef(false);
  const appActiveRef = useRef(AppState.currentState === 'active');
  const newestReplyId = replies.at(-1)?.id;
  const markIfPresent = useCallback(() => {
    if (!focusedRef.current || !appActiveRef.current || !channelId) return;
    const state = useInboxStore.getState();
    const marker = selectChannelReadMarker(state as any, channelId);
    if (marker) state.markChannelRead(channelId, marker._id);
  }, [channelId]);
  useFocusEffect(
    useCallback(() => {
      focusedRef.current = true;
      if (channelId) setChatFocus({ channelId: String(channelId), threadRootId: String(rootId) });
      markIfPresent();
      return () => {
        focusedRef.current = false;
        clearChatFocus();
      };
    }, [markIfPresent, channelId, rootId]),
  );
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      appActiveRef.current = s === 'active';
      if (s === 'active') markIfPresent();
    });
    return () => sub.remove();
  }, [markIfPresent]);
  useEffect(() => { markIfPresent(); }, [newestReplyId, markIfPresent]);

  // Replies paint in this tick through the store's send action. `broadcast`
  // also posts the reply into the channel (the composer's per-message choice).
  const onSend = useCallback((content: string, attachments: ChatAttachmentArg[], opts?: { broadcast?: boolean }) => {
    if (!channelId) return;
    useInboxStore.getState().sendChatMessage(channelId, content, {
      threadRootId: rootId,
      attachments: attachments.length ? (attachments as any) : undefined,
      broadcast: opts?.broadcast || undefined,
    });
  }, [channelId, rootId]);

  const onRetrySend = useCallback((rowId: string) => {
    useInboxStore.getState().retryChatSend(rowId);
  }, []);

  const onSubmitEdit = useCallback((messageId: string, content: string) => {
    useInboxStore.getState().editChatMessage(messageId, content);
  }, []);

  const toggleReaction = useCallback((messageId: string, emoji: string) => {
    useInboxStore.getState().toggleChatReaction(messageId, emoji);
  }, []);

  const identityFor = useSessionIdentityLookup();
  const chatMessages = useInboxStore.getState().chatMessages;
  const rootView = useMemo(
    () => (root ? fromChatView(root, chatMessages[root.id], identityFor) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [root, identityFor],
  );

  const rows = useMemo(() => {
    if (!root) return [];
    // Day separators add noise, not orientation, in a short dense thread.
    return buildChatTimeline(
      replies.map((v) => fromChatView(v, chatMessages[v.id], identityFor)).map((m) => ({
        id: m.id,
        authorId: m.author.id,
        groupKey: lineGroupKey(m.author, m.contextSession?.id),
        createdAt: m.createdAt,
        pendingAgent: m.agentStatus === 'thinking' || m.agentStatus === 'streaming',
        deleted: !!m.deletedAt,
        standalone: !!m.call,
        view: m,
      })),
      { now, viewerId, withoutDays: true },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, replies, identityFor, now, viewerId]);

  const inverted = useMemo(() => [...rows].reverse(), [rows]);

  // ── Deep-link target (?m=<replyId>) ───────────────────────────────────────
  // A push about a thread reply lands here; the reply flashes so the eye finds
  // it. The thread page is the whole thread, so no paging hunt is needed.
  const listRef = useRef<FlatList>(null);
  const target = typeof targetParam === 'string' ? targetParam : undefined;
  const targetRowIndex = target ? inverted.findIndex((it: any) => it.kind === 'message' && it.message?.id === target) : -1;
  const [placedTarget, setPlacedTarget] = useState<string | undefined>(undefined);
  const jumpedToRef = useRef<{ target: string; index: number } | null>(null);
  const linkDone = !!target && placedTarget === target;
  useEffect(() => {
    if (!target || linkDone || !root) return;
    const jumpedTo = jumpedToRef.current?.target === target ? jumpedToRef.current.index : undefined;
    const step = threadLinkStep(targetRowIndex, thread.loading, jumpedTo);
    if (targetRowIndex >= 0) {
      jumpedToRef.current = { target, index: targetRowIndex };
      if (jumpedTo === undefined) {
        setHighlightId(target);
        setTimeout(() => setHighlightId(null), 3200);
      }
    }
    if (step.jump) {
      setTimeout(() => listRef.current?.scrollToIndex({ index: targetRowIndex, viewPosition: 0.5, animated: true }), 250);
    }
    if (!step.done) return;
    // Once the jump has had its time, where the list sits decides what was read.
    const settle = setTimeout(() => setPlacedTarget(target), 1200);
    return () => clearTimeout(settle);
  }, [target, linkDone, root?.id, targetRowIndex, thread.loading]);

  // How far this person read the THREAD (lib/threadReading).
  const readerRef = useRef<ReturnType<typeof createThreadReader> | null>(null);
  const rootIdRef = useRef(rootId);
  rootIdRef.current = rootId;
  readerRef.current ??= createThreadReader((messageId) => useInboxStore.getState().markChatThreadViewed(rootIdRef.current, messageId));
  const updateReader = readerRef.current;
  const viewMarker = root && viewerId ? threadViewMarker(rootId, replies) : undefined;
  const placed = !target || linkDone;
  useEffect(() => { updateReader({ placed, marker: viewMarker }); }, [updateReader, placed, viewMarker]);
  useFocusEffect(useCallback(() => {
    updateReader({ focused: true });
    return () => updateReader({ focused: false });
  }, [updateReader]));
  useEffect(() => {
    updateReader({ active: AppState.currentState === 'active' });
    const sub = AppState.addEventListener('change', (s) => updateReader({ active: s === 'active' }));
    return () => sub.remove();
  }, [updateReader]);
  const onListScroll = useCallback((e: { nativeEvent: { contentOffset: { y: number } } }) => {
    updateReader({ offset: e.nativeEvent.contentOffset.y });
  }, [updateReader]);

  // ── Long-press sheet ──────────────────────────────────────────────────────
  const onLongPress = useCallback((message: MobileChatMessage) => {
    if (message.pending || message.failed || message.deletedAt) return;
    if (Platform.OS === 'ios') void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setSheetTarget(message);
  }, []);

  const onSheetAction = useCallback((action: MessageAction) => {
    const message = sheetTarget;
    if (!message) return;
    if (action.kind === 'react') {
      toggleReaction(message.id, action.emoji);
    } else if (action.kind === 'copy') {
      copyToClipboard(message.content);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } else if (action.kind === 'edit') {
      setEditing({ messageId: message.id, content: message.content });
    } else if (action.kind === 'delete') {
      appAlert('Delete message?', 'It will show as deleted for everyone.', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: () => useInboxStore.getState().deleteChatMessage(message.id) },
      ]);
    }
  }, [sheetTarget, toggleReaction]);

  const nameOf = useCallback((uid: string) => {
    const m = memberById.get(uid);
    return m?.name?.split(/\s+/)[0] || m?.github_username || '';
  }, [memberById]);

  const armed = thread.anchor?.armed ?? false;
  const isDm = channel?.kind === 'dm';
  const roomLabel = !channel ? '' : isDm
    ? channelDisplayName({ name: channel.name ?? '', kind: 'dm', dmMemberIds: dmOtherIds(channel.dm_key, viewerId) }, teamMembers)
    : channel.name ? `#${channel.name}` : '';
  // The rollup the channel page carried says how many replies exist; until
  // the thread page lands, the gap is said rather than drawn as an empty room.
  const expectedReplies = useInboxStore((s: any) => s.chatThreadSummaries?.[rootId]?.reply_count ?? 0) as number;
  const replyCount = Math.max(replies.length, expectedReplies);
  const repliesComing = thread.loading && replies.length < expectedReplies;
  const anchorName = thread.anchor?.name ?? 'Workspace agent';

  return (
    <SafeAreaView style={styles.container} edges={['top']}>
      <Stack.Screen options={{ headerShown: false }} />
      <RNView style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={8} style={styles.back} accessibilityLabel="Back">
          <FontAwesome name="chevron-left" size={18} color={Theme.text} />
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.headMain}
          disabled={!channelId}
          activeOpacity={0.6}
          onPress={() => channelId && router.push({ pathname: '/chat/[id]', params: { id: String(channelId) } } as never)}
          accessibilityRole="link"
          accessibilityLabel={roomLabel ? `Thread in ${roomLabel}. Open the channel` : 'Thread'}
        >
          <RNText style={styles.title}>Thread</RNText>
          {!!roomLabel && (
            <RNText style={styles.subtitle} numberOfLines={1}>{roomLabel}</RNText>
          )}
        </TouchableOpacity>
        {armed && (
          <TouchableOpacity
            onPress={() => void setFollow({ root_id: rootId as any, follow: false })}
            hitSlop={8}
            style={styles.armedPill}
          >
            <FontAwesome name="microchip" size={9} color={Theme.violet} />
            <RNText style={styles.armedText}>{anchorName} · on</RNText>
          </TouchableOpacity>
        )}
        {!!channelId && !!currentUser && (
          <TouchableOpacity
            onPress={() => useInboxStore.getState().setChatThreadMuted(channelId, rootId, !muted)}
            hitSlop={10}
            accessibilityRole="switch"
            accessibilityState={{ checked: muted }}
            accessibilityLabel="Mute notifications for replies"
          >
            <FontAwesome name={muted ? 'bell-slash' : 'bell-o'} size={15} color={muted ? Theme.orange : Theme.textMuted} />
          </TouchableOpacity>
        )}
      </RNView>

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <FlatList
          ref={listRef}
          inverted
          data={inverted}
          keyExtractor={(item) => item.key}
          // A row not drawn yet has no offset: go near it, then to it.
          onScrollToIndexFailed={({ index, averageItemLength }) => {
            listRef.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
            setTimeout(() => listRef.current?.scrollToIndex({ index, viewPosition: 0.5, animated: false }), 100);
          }}
          onScroll={onListScroll}
          scrollEventThrottle={100}
          // As the channel: a tap on the transcript puts the keyboard away, a
          // tap on a link, reaction or image acts first time.
          keyboardShouldPersistTaps="handled"
          renderItem={({ item }) => {
            if (item.kind !== 'message') return null;
            const view = (item.message as any).view as MobileChatMessage;
            return (
              <RNView style={view.id === highlightId ? styles.highlight : undefined}>
                <MessageRow
                  message={view}
                  grouped={item.grouped}
                  now={now}
                  inThread
                  knownMentionHandles={knownHandles}
                  onLongPress={onLongPress}
                  onToggleReaction={toggleReaction}
                  onStopAgent={(mid) => void stopAnchor({ message_id: mid as any })}
                  onRetrySend={onRetrySend}
                  onOpenImage={setViewerUri}
                />
              </RNView>
            );
          }}
          // The root renders at the top of the inverted list — the subject line
          // the replies hang from.
          ListFooterComponent={
            <RNView style={styles.rootWrap}>
              {rootView ? (
                <MessageRow
                  message={rootView}
                  now={now}
                  inThread
                  knownMentionHandles={knownHandles}
                  onLongPress={onLongPress}
                  onToggleReaction={toggleReaction}
                  onOpenImage={setViewerUri}
                />
              ) : (
                <RNText style={styles.placeholder}>{thread.loading ? 'Loading the thread…' : 'This message is not available.'}</RNText>
              )}
              <RNView style={styles.replyRule}>
                <RNText style={styles.replyRuleText}>
                  {replyCount === 0 ? 'No replies yet' : `${replyCount} ${replyCount === 1 ? 'reply' : 'replies'}`}
                </RNText>
                <RNView style={styles.replyRuleLine} />
              </RNView>
            </RNView>
          }
          // Short threads read from the top: the root first, replies under it,
          // and the space left over below them (flex-end is the top here,
          // because the list is inverted).
          contentContainerStyle={styles.listContent}
          ListHeaderComponent={
            repliesComing ? <RNText style={styles.placeholder}>Loading replies…</RNText> : null
          }
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        />

        <TypingRow
          channelId={channelId ? String(channelId) : undefined}
          threadRootId={String(rootId)}
          viewerId={viewerId}
          nameOf={nameOf}
        />
        <ChatComposerBar
          atScreenBottom
          channelId={channelId ? String(channelId) : undefined}
          threadRootId={String(rootId)}
          // The server refuses a longer reply or edit (chat.ts).
          maxLength={MAX_CHAT_CONTENT}
          placeholder={armed ? `Reply — ${anchorName} will answer` : 'Reply…'}
          broadcastTo={channel?.name && !isDm ? `#${channel.name}` : undefined}
          placeholderTint={armed ? Theme.violet + 'AA' : undefined}
          mentionCandidates={mentionCandidates}
          editing={editing}
          onCancelEdit={() => setEditing(null)}
          onSubmitEdit={onSubmitEdit}
          onSend={onSend}
        />
      </KeyboardAvoidingView>

      <MessageActionsSheet
        message={sheetTarget}
        own={sheetTarget?.author.id === viewerId}
        canReply={false}
        onAction={onSheetAction}
        onClose={() => setSheetTarget(null)}
      />
      <ImageViewer uri={viewerUri} onClose={() => setViewerUri(null)} />
    </SafeAreaView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: Theme.bg },
  flex: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingLeft: 4,
    paddingRight: Spacing.md,
    minHeight: 56,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Theme.border + '80',
  },
  back: { width: 36, height: 44, alignItems: 'center', justifyContent: 'center' },
  headMain: { flex: 1, minWidth: 0 },
  title: { fontSize: 15.5, fontWeight: '700', color: Theme.text },
  subtitle: { fontSize: 12, color: Theme.textMuted },
  armedPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderColor: Theme.violet + '55',
    borderRadius: 10,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  armedText: { fontSize: 11, fontWeight: '600', color: Theme.violet },
  // No counter-flip: on this RN (0.81 / Fabric) an inverted list does NOT
  // transform header/footer components — flipping here rendered the root
  // upside down (caught in the simulator, 2026-08-15).
  rootWrap: { paddingTop: 4 },
  listContent: { flexGrow: 1, justifyContent: 'flex-end', paddingBottom: 12 },
  replyRule: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 14,
    marginBottom: 2,
    paddingHorizontal: Spacing.md,
  },
  replyRuleText: { fontSize: 12, fontWeight: '700', color: Theme.textMuted },
  replyRuleLine: { flex: 1, height: 1, backgroundColor: Theme.border },
  placeholder: { fontSize: 13, color: Theme.textMuted0, paddingHorizontal: Spacing.md, paddingVertical: 14 },
  highlight: { backgroundColor: Theme.accent + '1E' },
}));
