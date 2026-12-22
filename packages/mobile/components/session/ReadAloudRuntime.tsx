// Read aloud on the phone's conversation screen: the Stop pill while a reply
// plays, reading new replies as they arrive (Settings › Voice › Read new
// replies), and what silences the voice: leaving this screen (a pushed screen
// keeps this one mounted, so losing focus counts as leaving), a huddle, a room
// recording, the switch going off. Dictation stops it where it starts
// (lib/dictationHost).
//
// New replies: only on the focused screen. The messages as the screen finds
// them are history and never read. Nothing is read while the agent's turn is
// open (running, or waiting on the person: web lib/readAloud/turn), and then
// only the turn's last reply, once it has held still and while it is still new.
// Each reply once. A reply that arrives while the app is in the background is
// not read then unless the voice is already going; it waits, and is read when
// the app is back if it is still new.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { useConvex } from 'convex/react';
import { Feather } from '@expo/vector-icons';
import { hasSpeakableText, speakableText } from '@codecast/shared/contracts/readAloud';
import { READ_ALOUD_IDLE, createReplyWatcher, type WatchedMessage } from '@codecast/shared/contracts/readAloudPlayer';
import { isConvexId, useInboxStore } from '@codecast/web/store/inboxStore';
import { tailSig, type Row } from '@codecast/web/lib/readAloud/tailSig';
import { useReplyTurn } from '@codecast/web/hooks/useReplyTurn';
import { Text as RNText } from '@/components/Themed';
import { Theme } from '@/constants/Theme';
import { appAlert } from '@/lib/popups';
import { subscribeCall } from '@/lib/calls/callManager';
import { subscribeRecorder } from '@/lib/recorder';
import { bindReadAloudConvex, enqueueReadAloud, readAloudBusy, readAloudState, stopReadAloud, stopReadAloudFor, subscribeReadAloud } from '@/lib/readAloud/player';

/** A huddle or a room recording started or ended: the busy check is asked again. */
const subscribeMic = (cb: () => void) => {
  const a = subscribeCall(cb);
  const b = subscribeRecorder(cb);
  return () => {
    a();
    b();
  };
};
const micBusy = () => readAloudBusy() !== null;

export function ReadAloudRuntime({ conversationId }: { conversationId: string }) {
  const convex = useConvex();
  const mode = useInboxStore((s) => (s.currentUser as { read_aloud?: 'on' | 'auto' } | null | undefined)?.read_aloud ?? null);
  const focused = useIsFocused();
  // A screen under a pushed one stays mounted: it neither reads new replies nor shows the pill.
  const auto = mode === 'auto' && focused;
  const turn = useReplyTurn(conversationId);
  const sig = useInboxStore((s) => (auto ? tailSig(s.messages[conversationId] as Row[] | undefined) : 0));
  const state = useSyncExternalStore(subscribeReadAloud, readAloudState, () => READ_ALOUD_IDLE);
  const busy = useSyncExternalStore(subscribeMic, micBusy, micBusy);
  const [tick, setTick] = useState(0);
  const [watcher] = useState(() => createReplyWatcher({ speakable: hasSpeakableText }));
  const openedAt = useRef(Date.now());

  // Screens stack: each takes the client and gives it back, and it stays while any is mounted.
  useEffect(() => bindReadAloudConvex(convex), [convex]);

  // Leaving the conversation stops its voice: popping the screen, or another one coming over it.
  useEffect(() => {
    if (!focused) stopReadAloudFor(conversationId);
  }, [focused, conversationId]);
  useEffect(() => () => stopReadAloudFor(conversationId), [conversationId]);

  useEffect(() => {
    if (!mode || busy) stopReadAloud();
  }, [mode, busy]);

  useEffect(() => {
    if (focused && state.error) appAlert(state.error);
  }, [focused, state.error]);

  useEffect(() => {
    if (!auto || busy) {
      watcher.reset();
      return;
    }
    const rows = (useInboxStore.getState().messages[conversationId] ?? []) as Row[];
    const messages: WatchedMessage[] = rows.map((m) => ({ id: m._id, role: m.role, timestamp: m.timestamp, content: m.content }));
    const mayStart = AppState.currentState === 'active' || readAloudState().phase !== 'idle';
    const { read, recheckIn } = watcher.observe({ conversationId, ready: true, messages, notBefore: openedAt.current, working: turn === 'open', quiet: turn === 'live', canRead: mayStart });
    for (const id of mayStart ? read : []) {
      const row = rows.find((m) => m._id === id);
      if (row && isConvexId(id)) enqueueReadAloud({ conversationId, messageId: id, text: speakableText(row.content) });
    }
    if (recheckIn == null) return;
    const h = setTimeout(() => setTick((n) => n + 1), recheckIn + 20);
    return () => clearTimeout(h);
  }, [auto, busy, turn, conversationId, sig, tick, watcher]);

  // Back in the foreground: what waited is looked at again.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') setTick((n) => n + 1);
    });
    return () => sub.remove();
  }, []);

  if (state.phase === 'idle' || !focused) return null;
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
