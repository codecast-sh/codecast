// The huddle's thread on the phone, opened from the call screen's thread
// button: what people typed, what an agent answered, who came and went,
// and what people said folded into passages, in time order. The same model
// the web stage's rail and the call page draw (roomThreadModel), so the two
// never disagree about which lines belong to this huddle. The call keeps
// running underneath; back returns to it.
import { useMemo, useState } from 'react';
import { FlatList, KeyboardAvoidingView, Platform, Pressable, StyleSheet, View as RNView } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useMutation } from 'convex/react';
import { api } from '@codecast/convex/convex/_generated/api';
import { useMyUserId } from '@codecast/web/store/inboxStore';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { useWatchEffect } from '@codecast/web/hooks/useWatchEffect';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { attachmentKind } from '@codecast/web/components/chat/chatTypes';
import {
  buildPassages,
  callThreadRows,
  isEventRow,
  mergeTimeline,
  roomEventText,
  type Passage,
  type ThreadRow,
  type TimelineItem,
  type TranscriptSegment,
} from '@codecast/web/components/calls/roomThreadModel';
import { markRoomThreadSeen, setRoomThreadWatching } from '@codecast/web/lib/calls/roomThreadSeen';
import { humanizeConvexError, isCallLive } from '@codecast/shared/contracts';
import { Text } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { MessageRow, type MobileChatMessage } from '@/components/chat/MessageRow';
import { ChatComposerBar } from '@/components/chat/ChatComposerBar';
import type { ChatAttachmentArg } from '@/components/chat/chatUpload';
import { ImageViewer } from '@/components/chat/ImageViewer';
import { appAlert } from '@/lib/popups';

type LocalRow = ThreadRow & { pending?: boolean };
type CallRead = { _id: string; status: string; started_at: number; ended_at?: number | null; segments: TranscriptSegment[] } | null | undefined;

export default function CallThreadScreen() {
  const Theme = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { room } = useLocalSearchParams<{ room: string }>();
  const roomKey = room ?? null;
  const me = useMyUserId();
  const now = useCoarseNow(30_000);
  // When this screen opened: before the huddle has a record, the lines typed
  // since then are this huddle's (the web stage's join time does the same).
  const [openedAt] = useState(() => Date.now());

  const rows = useQueryNoThrow(api.callChat.list, roomKey ? { room_key: roomKey } : 'skip').data as ThreadRow[] | null | undefined;
  const live = useQueryNoThrow(api.transcripts.getLive, roomKey ? { room_key: roomKey, tail: 1 } : 'skip').data as
    | { transcript_id?: string }
    | null
    | undefined;
  const transcriptId = live?.transcript_id ?? null;
  const call = useQueryNoThrow(api.transcripts.webGetCall, transcriptId ? { transcript_id: transcriptId as any } : 'skip').data as CallRead;

  // Lines typed here show at once and retire when the server echoes them.
  const post = useMutation(api.callChat.post);
  const [pending, setPending] = useState<LocalRow[]>([]);
  const chatRows = useMemo<LocalRow[]>(() => {
    const server = rows ?? [];
    const echoed = new Set(server.filter((r) => r.mine && !r.event).map((r) => r.text));
    return [...server, ...pending.filter((p) => !echoed.has(p.text))];
  }, [rows, pending]);

  const timeline = useMemo(() => {
    const anchor = { callId: call?._id, anchorAt: call?.started_at, sinceAt: openedAt, endedAt: call?.ended_at ?? undefined };
    const visible = callThreadRows(chatRows, anchor);
    const passages = buildPassages(call?.segments ?? [], visible.filter((r) => !r.pending).map((r) => r.at));
    // Newest first: the list is inverted, so it opens at the newest line.
    return mergeTimeline(passages, visible).reverse();
  }, [chatRows, call, openedAt]);

  // Everything on screen is read: the stage's thread button stops counting.
  useWatchEffect(() => {
    if (roomKey && rows) markRoomThreadSeen(roomKey, rows, true);
  }, [roomKey, rows]);
  useWatchEffect(() => {
    if (!roomKey) return;
    setRoomThreadWatching(roomKey, true);
    return () => setRoomThreadWatching(roomKey, false);
  }, [roomKey]);

  const onSend = (content: string, attachments: ChatAttachmentArg[]) => {
    if (!roomKey) return;
    const text = content.trim();
    if (!text && attachments.length === 0) return;
    const line: LocalRow = {
      _id: `pending:${Date.now()}`,
      user_id: me ?? '',
      user_name: 'you',
      text,
      attachments: attachments.map((a) => ({ ...a })),
      at: Date.now(),
      mine: true,
      agent: null,
      pending: true,
    };
    setPending((p) => [...p, line]);
    void post({
      room_key: roomKey,
      text,
      attachments: attachments.length
        ? attachments.map((a) => ({ storage_id: a.storage_id as any, mime: a.mime, width: a.width, height: a.height }))
        : undefined,
    })
      .catch((err: unknown) => appAlert("Couldn't send", humanizeConvexError(err, 'Something went wrong')))
      .finally(() => setPending((p) => p.filter((x) => x._id !== line._id)));
  };

  const [viewerUri, setViewerUri] = useState<string | null>(null);
  const liveCall = !call || isCallLive(call);
  const newestPassage = timeline.find((t) => t.kind === 'passage') as Passage | undefined;

  const renderItem = ({ item }: { item: TimelineItem }) => {
    if (item.kind === 'passage') return <PassageBlock passage={item} following={liveCall && item === newestPassage} />;
    if (item.kind === 'event' || isEventRow(item.row)) {
      const row = item.row as any;
      const words = roomEventText(row, me && row.user_id === me ? 'You' : firstName(row.user_name));
      return words ? <Text style={styles.event}>{words}</Text> : null;
    }
    return <MessageRow message={toMessage(item.row as LocalRow)} now={now} onOpenImage={setViewerUri} inThread emphasizeAgent />;
  };

  return (
    <RNView style={[styles.root, { paddingTop: insets.top }]}>
      <RNView style={styles.header}>
        <Pressable onPress={() => router.back()} hitSlop={8} style={({ pressed }) => [styles.back, pressed && styles.pressed]} accessibilityRole="button" accessibilityLabel="Back to the call">
          <Ionicons name="chevron-back" size={20} color={Theme.text} />
          <Text style={styles.headerTitle}>Thread</Text>
        </Pressable>
      </RNView>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <FlatList
          inverted
          data={timeline}
          keyExtractor={(item) => (item.kind === 'passage' ? `p${item.index}:${item.at}` : item.row._id)}
          renderItem={renderItem}
          contentContainerStyle={timeline.length === 0 ? styles.emptyList : styles.list}
          ListEmptyComponent={
            rows === undefined ? null : (
              <RNView style={styles.emptyWrap}>
                <Text style={styles.emptyTitle}>Nothing here yet</Text>
                <Text style={styles.emptySub}>Lines typed here reach everyone in the call and any agent in the room.</Text>
              </RNView>
            )
          }
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
          keyboardShouldPersistTaps="handled"
        />
        <ChatComposerBar
          atScreenBottom
          channelId={undefined}
          placeholder="Message the room"
          mentionCandidates={[]}
          draftKey={roomKey ? `huddle:${roomKey}` : undefined}
          onSend={onSend}
        />
      </KeyboardAvoidingView>
      <ImageViewer uri={viewerUri} onClose={() => setViewerUri(null)} />
    </RNView>
  );
}

/** What people said between typed lines: who spoke and a preview, opened
 *  to every turn by a tap. The newest passage of a live call stays open and
 *  follows the words, as the captions do on the stage. */
function PassageBlock({ passage, following }: { passage: Passage; following: boolean }) {
  const [open, setOpen] = useState(false);
  const full = open || following;
  const names = passage.speakers.map((s) => firstName(s.name)).join(', ');
  return (
    <Pressable
      onPress={() => setOpen((o) => !o)}
      disabled={following}
      style={({ pressed }) => [styles.passage, pressed && styles.pressed]}
      accessibilityRole="button"
      accessibilityLabel={full ? `Said by ${names}` : `Said by ${names}: ${passage.preview}. Show every word`}
    >
      <Text style={styles.passageHead} numberOfLines={1}>
        {names} · {passage.wordCount} word{passage.wordCount === 1 ? '' : 's'}
      </Text>
      {full ? (
        passage.turns.map((t) => (
          <Text key={t.index} style={styles.passageText}>
            {passage.speakers.length > 1 && <Text style={styles.passageWho}>{firstName(t.speaker_name)} </Text>}
            {t.segments.map((s) => s.text.trim()).filter(Boolean).join(' ')}
          </Text>
        ))
      ) : (
        <Text style={styles.passageText} numberOfLines={2}>
          {passage.preview}
        </Text>
      )}
    </Pressable>
  );
}

/** A thread row as the phone's chat row: an agent's line wears its
 *  session, a person's line their avatar. */
function toMessage(row: LocalRow): MobileChatMessage {
  const agent = row.agent;
  const attachments = (row.attachments ?? [])
    .filter((a) => a.storage_id)
    .map((a: any) => ({ storage_id: a.storage_id, name: a.name, preview_url: a.preview_url, kind: attachmentKind(a) }));
  return {
    id: row._id,
    author: agent
      ? {
          id: agent.conversation_id,
          name: agent.name ?? agent.title,
          isAgent: true,
          session: { id: agent.conversation_id, agentType: agent.agent_type },
        }
      : { id: row.user_id, name: row.user_name, avatarUrl: row.user_image },
    content: row.text,
    createdAt: row.at,
    pending: row.pending,
    attachments: attachments.length ? attachments : undefined,
  };
}

function firstName(name: string | undefined): string {
  return (name ?? '').trim().split(/\s+/)[0] || 'Someone';
}

const styles = themedStyles((Theme) => ({
  root: { flex: 1, backgroundColor: Theme.bg },
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: Spacing.sm, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.border },
  back: { flexDirection: 'row', alignItems: 'center', gap: 2, minHeight: 44, paddingRight: 8 },
  headerTitle: { fontSize: 15, fontWeight: '600', color: Theme.text },
  pressed: { opacity: 0.6 },
  list: { paddingVertical: Spacing.sm },
  emptyList: { flexGrow: 1, justifyContent: 'center' },
  emptyWrap: { alignItems: 'center', paddingHorizontal: Spacing.xl, gap: 6 },
  emptyTitle: { fontSize: 14, color: Theme.text },
  emptySub: { fontSize: 12, color: Theme.textMuted, textAlign: 'center' },
  event: { fontSize: 11.5, color: Theme.textDim, paddingHorizontal: Spacing.lg, paddingVertical: 4 },
  passage: {
    marginHorizontal: Spacing.md,
    marginVertical: 4,
    paddingLeft: 10,
    paddingVertical: 4,
    borderLeftWidth: 2,
    borderLeftColor: Theme.border,
    gap: 3,
  },
  passageHead: { fontSize: 11, color: Theme.textDim },
  passageWho: { color: Theme.textMuted, fontWeight: '600' },
  passageText: { fontSize: 13, lineHeight: 19, color: Theme.textMuted },
}));
