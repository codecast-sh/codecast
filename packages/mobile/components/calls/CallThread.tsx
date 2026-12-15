// The huddle's thread: what people typed, what an agent answered, who came
// and went, and what people said folded into passages, in time order. The
// same model the web stage's rail and the call page draw (roomThreadModel),
// so the two never disagree about which lines belong to this huddle. Drawn
// inside the call screen as a sheet under the faces (app/call.tsx), and on
// its own screen (app/call-thread.tsx).
import { useMemo, useState } from 'react';
import { FlatList, Platform, Pressable, View as RNView } from 'react-native';
import { useMutation } from 'convex/react';
import { api } from '@codecast/convex/convex/_generated/api';
import { useMyUserId } from '@codecast/web/store/inboxStore';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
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
import { humanizeConvexError } from '@codecast/shared/contracts';
import { Text } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles } from '@/constants/Theme';
import { MessageRow, type MobileChatMessage } from '@/components/chat/MessageRow';
import { ChatComposerBar } from '@/components/chat/ChatComposerBar';
import type { ChatAttachmentArg } from '@/components/chat/chatUpload';
import { ImageViewer } from '@/components/chat/ImageViewer';
import { appAlert } from '@/lib/popups';

type LocalRow = ThreadRow & { pending?: boolean };
type CallRead = { _id: string; status: string; started_at: number; ended_at?: number | null; segments: TranscriptSegment[] } | null | undefined;

export function CallThread({
  roomKey,
  rows,
  atScreenBottom = true,
}: {
  roomKey: string;
  /** The thread's rows, read by the caller (useCallThreadUnread), which also
   *  marks them seen. */
  rows: ThreadRow[] | null | undefined;
  atScreenBottom?: boolean;
}) {
  const me = useMyUserId();
  const now = useCoarseNow(30_000);
  // When this opened: before the huddle has a record, the lines typed since
  // then are this huddle's (the web stage's join time does the same).
  const [openedAt] = useState(() => Date.now());

  const live = useQueryNoThrow(api.transcripts.getLive, { room_key: roomKey, tail: 1 }).data as { transcript_id?: string } | null | undefined;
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

  const onSend = (content: string, attachments: ChatAttachmentArg[]) => {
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
  const liveCall = !call || call.status === 'live';
  const newestPassage = timeline.find((t) => t.kind === 'passage') as Passage | undefined;

  const renderItem = ({ item }: { item: TimelineItem }) => {
    if (item.kind === 'passage') return <PassageBlock passage={item} following={liveCall && item === newestPassage} />;
    if (item.kind === 'event' || isEventRow(item.row)) {
      const row = item.row as any;
      const words = roomEventText(row, me && row.user_id === me ? 'You' : firstName(row.user_name));
      return words ? (
        <Text style={styles.event} maxFontSizeMultiplier={CHROME_FONT_CAP}>
          {words}
        </Text>
      ) : null;
    }
    return <MessageRow message={toMessage(item.row as LocalRow)} now={now} onOpenImage={setViewerUri} inThread />;
  };

  return (
    <RNView style={styles.flex}>
      <FlatList
        inverted
        data={timeline}
        keyExtractor={(item) => (item.kind === 'passage' ? `p${item.index}:${item.at}` : item.row._id)}
        renderItem={renderItem}
        contentContainerStyle={timeline.length === 0 ? styles.emptyList : styles.list}
        ListEmptyComponent={
          rows === undefined ? null : (
            // Inverted, so the empty state is drawn upside down unless turned back.
            <RNView style={[styles.emptyWrap, styles.uninvert]}>
              <Text style={styles.emptyTitle}>Nothing here yet</Text>
              <Text style={styles.emptySub}>Lines typed here reach everyone in the call and any agent in the room.</Text>
            </RNView>
          )
        }
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        keyboardShouldPersistTaps="handled"
      />
      <ChatComposerBar
        atScreenBottom={atScreenBottom}
        channelId={undefined}
        placeholder="Message the room"
        mentionCandidates={[]}
        draftKey={`huddle:${roomKey}`}
        onSend={onSend}
      />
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
      style={({ pressed }) => [styles.passage, following && styles.passageLive, pressed && styles.pressed]}
      accessibilityRole="button"
      accessibilityLabel={full ? `Said by ${names}` : `Said by ${names}: ${passage.preview}. Show every word`}
    >
      <Text style={styles.passageHead} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>
        {names} · {passage.wordCount} word{passage.wordCount === 1 ? '' : 's'}
        {following ? ' · live' : ''}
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
  flex: { flex: 1 },
  pressed: { opacity: 0.6 },
  list: { paddingVertical: Spacing.sm },
  emptyList: { flexGrow: 1, justifyContent: 'center' },
  emptyWrap: { alignItems: 'center', paddingHorizontal: Spacing.xl, gap: 6 },
  uninvert: { transform: [{ scaleY: -1 }] },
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
  passageLive: { borderLeftColor: Theme.green },
  passageHead: { fontSize: 11, color: Theme.textDim },
  passageWho: { color: Theme.textMuted, fontWeight: '600' },
  passageText: { fontSize: 13, lineHeight: 19, color: Theme.textMuted },
}));
