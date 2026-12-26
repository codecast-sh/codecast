// The call's board on the phone (pl-1145), opened from the call screen's
// Board button: themes as a column (the default; the zoomable canvas one
// toggle away). Got, or made if the
// call has none, through callStage.openCallBoard: looking at it pins nothing,
// so nobody else's stage moves.
import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View as RNView } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { api } from '@codecast/convex/convex/_generated/api';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { useWatchEffect } from '@codecast/web/hooks/useWatchEffect';
import { useLiveArtifact } from '@codecast/web/components/live/useLiveArtifact';
import { useScribe, type ScribeLive } from '@codecast/web/components/calls/useScribe';
import { Text } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { ArtifactView } from '@/components/artifacts/ArtifactView';
import { BoardColumn } from '@/components/calls/BoardColumn';
import { callerTells } from '@/lib/dispatchFailureNotice';
import { appAlert } from '@/lib/popups';

export default function CallBoardScreen() {
  const Theme = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { room } = useLocalSearchParams<{ room: string }>();
  const roomKey = room ?? null;
  const live = useQueryNoThrow(api.transcripts.getLive, roomKey ? { room_key: roomKey, tail: 1 } : 'skip').data as ScribeLive;
  const [docId, setDocId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [canvas, setCanvas] = useState(false);
  const scribe = useScribe(roomKey, live, appAlert);

  // Asked again when the call's record appears: opened before transcription
  // started, the board has nothing to hang on yet.
  const callId = live?.transcript_id ?? null;
  useWatchEffect(() => {
    if (!roomKey || docId) return;
    let gone = false;
    setError(null);
    useInboxStore
      .getState()
      .openCallBoard(roomKey)
      .then((r) => {
        if (r?.doc_id && !gone) setDocId(r.doc_id);
      })
      .catch((e: any) => {
        if (gone) return;
        // The page has nothing else to show, so it speaks and the root line does not.
        callerTells(e);
        setError(typeof e?.data === 'string' ? e.data : e?.message ?? 'Could not open the board');
      });
    return () => {
      gone = true;
    };
  }, [roomKey, callId]);

  return (
    <RNView style={[styles.root, { paddingTop: insets.top }]}>
      <RNView style={styles.header}>
        <Pressable onPress={() => router.back()} hitSlop={8} style={({ pressed }) => [styles.back, pressed && styles.pressed]} accessibilityRole="button" accessibilityLabel="Back to the call">
          <Ionicons name="chevron-back" size={20} color={Theme.text} />
          <Text style={styles.headerTitle}>Board</Text>
        </Pressable>
        <RNView style={styles.headerEnd}>
          <ScribeChip scribe={scribe} />
          <Pressable
            onPress={() => setCanvas((c) => !c)}
            disabled={!docId}
            style={({ pressed }) => [styles.toggle, pressed && styles.pressed]}
            accessibilityRole="button"
            accessibilityLabel={canvas ? 'Show as a column' : 'Show the canvas'}
          >
            <Ionicons name={canvas ? 'list' : 'easel-outline'} size={15} color={Theme.text} />
            <Text style={styles.toggleText}>{canvas ? 'Column' : 'Canvas'}</Text>
          </Pressable>
        </RNView>
      </RNView>
      {!docId ? (
        <RNView style={styles.cold}>
          {error ? <Text style={styles.error}>{error}</Text> : <ActivityIndicator size="small" color={Theme.textMuted} />}
        </RNView>
      ) : canvas ? (
        <RNView style={[styles.fill, { paddingBottom: insets.bottom }]}>
          <ArtifactView doc={{ _id: docId, title: 'Call board', doc_type: 'board' }} />
        </RNView>
      ) : (
        <ColumnBody docId={docId} bottom={insets.bottom} />
      )}
    </RNView>
  );
}

/** The column, with the board's live feeder mounted (ArtifactView mounts its own). */
function ColumnBody({ docId, bottom }: { docId: string; bottom: number }) {
  useLiveArtifact(docId);
  return (
    <RNView style={[styles.fill, { paddingBottom: bottom }]}>
      <BoardColumn docId={docId} />
    </RNView>
  );
}

type Scribe = ReturnType<typeof useScribe>;

/** Scribe while it is in the call; a tap offers Remove. */
function ScribeChip({ scribe }: { scribe: Scribe }) {
  if (!scribe.present) return null;
  const word = scribe.status === 'listening' ? 'listening' : 'joining';
  return (
    <Pressable
      onPress={() =>
        appAlert('Scribe', `Scribe is ${word}.`, [
          { text: 'Keep', style: 'cancel' },
          { text: 'Remove from the call', style: 'destructive', onPress: scribe.remove },
        ])
      }
      style={({ pressed }) => [styles.chip, pressed && styles.pressed]}
      accessibilityRole="button"
      accessibilityLabel={`Scribe, ${word}`}
    >
      <RNView style={styles.chipDot} />
      <Text style={styles.chipText}>Scribe · {word}</Text>
    </Pressable>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  root: { flex: 1, backgroundColor: Theme.bg },
  fill: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.sm,
    minHeight: 48,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Theme.borderLight,
  },
  back: { flexDirection: 'row', alignItems: 'center', gap: 2, minHeight: 44, paddingHorizontal: 6 },
  headerTitle: { fontSize: 16, fontWeight: '600', color: Theme.text },
  headerEnd: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  toggle: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 12, borderRadius: 10, backgroundColor: Theme.bgAlt },
  toggleText: { fontSize: 13, color: Theme.text },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 10, borderRadius: 10, backgroundColor: Theme.bgAlt },
  chipDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: Theme.violet },
  chipText: { fontSize: 12, color: Theme.violet },
  cold: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.lg },
  error: { fontSize: 14, color: Theme.textMuted, textAlign: 'center' },
  pressed: { opacity: 0.6 },
}));
