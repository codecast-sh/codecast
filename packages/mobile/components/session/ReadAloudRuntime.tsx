// Read aloud on the phone's conversation screen: the Stop pill while a reply
// plays, reading new replies as they arrive (Settings › Voice › Read new
// replies), and what silences the voice: leaving this screen, a huddle, the
// switch going off. Dictation stops it where it starts (lib/dictationHost).
//
// New replies: the messages as the screen finds them are history and never
// read, a reply is read once it has held still (it is finished), each reply
// once, and nothing new is read while the app is in the background unless the
// voice is already going.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useConvex } from 'convex/react';
import { Feather } from '@expo/vector-icons';
import { hasSpeakableText, speakableText } from '@codecast/shared/contracts/readAloud';
import { READ_ALOUD_IDLE, createReplyWatcher, type WatchedMessage } from '@codecast/shared/contracts/readAloudPlayer';
import { isConvexId, useInboxStore } from '@codecast/web/store/inboxStore';
import { tailSig, type Row } from '@codecast/web/lib/readAloud/tailSig';
import { Text as RNText } from '@/components/Themed';
import { Theme } from '@/constants/Theme';
import { appAlert } from '@/lib/popups';
import { subscribeCall } from '@/lib/calls/callManager';
import { bindReadAloudConvex, enqueueReadAloud, readAloudCallBusy, readAloudState, stopReadAloud, stopReadAloudFor, subscribeReadAloud } from '@/lib/readAloud/player';

export function ReadAloudRuntime({ conversationId }: { conversationId: string }) {
  const convex = useConvex();
  const mode = useInboxStore((s) => (s.currentUser as { read_aloud?: 'on' | 'auto' } | null | undefined)?.read_aloud ?? null);
  const auto = mode === 'auto';
  const sig = useInboxStore((s) => (auto ? tailSig(s.messages[conversationId] as Row[] | undefined) : 0));
  const state = useSyncExternalStore(subscribeReadAloud, readAloudState, () => READ_ALOUD_IDLE);
  const inCall = useSyncExternalStore(subscribeCall, readAloudCallBusy, readAloudCallBusy);
  const [tick, setTick] = useState(0);
  const [watcher] = useState(() => createReplyWatcher({ speakable: hasSpeakableText }));
  const openedAt = useRef(Date.now());

  useEffect(() => {
    bindReadAloudConvex(convex);
    return () => bindReadAloudConvex(null);
  }, [convex]);

  // Leaving the conversation stops its voice.
  useEffect(() => () => stopReadAloudFor(conversationId), [conversationId]);

  useEffect(() => {
    if (!mode || inCall) stopReadAloud();
  }, [mode, inCall]);

  useEffect(() => {
    if (state.error) appAlert(state.error);
  }, [state.error]);

  useEffect(() => {
    if (!auto || inCall) {
      watcher.reset();
      return;
    }
    const rows = (useInboxStore.getState().messages[conversationId] ?? []) as Row[];
    const messages: WatchedMessage[] = rows.map((m) => ({ id: m._id, role: m.role, timestamp: m.timestamp, content: m.content }));
    const { read, recheckIn } = watcher.observe({ conversationId, ready: true, messages, notBefore: openedAt.current });
    const mayStart = AppState.currentState === 'active' || readAloudState().phase !== 'idle';
    for (const id of mayStart ? read : []) {
      const row = rows.find((m) => m._id === id);
      if (row && isConvexId(id)) enqueueReadAloud({ conversationId, messageId: id, text: speakableText(row.content) });
    }
    if (recheckIn == null) return;
    const h = setTimeout(() => setTick((n) => n + 1), recheckIn + 20);
    return () => clearTimeout(h);
  }, [auto, inCall, conversationId, sig, tick, watcher]);

  if (state.phase === 'idle') return null;
  return (
    <RNView pointerEvents="box-none" style={styles.anchor}>
      <RNView style={styles.pill} accessibilityRole="summary">
        <Feather name="volume-2" size={14} color={Theme.textMuted} />
        <RNText style={styles.label}>{state.queued > 0 ? `Reading aloud +${state.queued}` : 'Reading aloud'}</RNText>
        <TouchableOpacity onPress={stopReadAloud} accessibilityLabel="Stop reading" hitSlop={8} style={styles.stop}>
          <Feather name="square" size={14} color={Theme.text} />
        </TouchableOpacity>
      </RNView>
    </RNView>
  );
}

const styles = StyleSheet.create({
  anchor: { position: 'absolute', left: 0, right: 0, bottom: 96, alignItems: 'center', zIndex: 60 },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 12, paddingRight: 4, paddingVertical: 4, borderRadius: 999, backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border },
  label: { fontSize: 13, color: Theme.text },
  stop: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
});
