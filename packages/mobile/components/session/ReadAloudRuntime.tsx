// Read aloud on the phone's conversation screen: the Stop pill while a reply
// plays (in the flow, just above the composer, so it rides up with a tall
// draft, the queue row and the keyboard), and what silences the voice: leaving this screen (a pushed screen
// keeps this one mounted, so losing focus counts as leaving), a huddle, a room
// recording, the switch going off. Dictation stops it where it starts
// (lib/dictationHost).
import { useEffect, useSyncExternalStore } from 'react';
import { ActivityIndicator, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { useConvex } from 'convex/react';
import { Feather } from '@expo/vector-icons';
import { READ_ALOUD_IDLE } from '@codecast/shared/contracts/readAloudPlayer';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { Text as RNText } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { appAlert } from '@/lib/popups';
import { subscribeCall } from '@/lib/calls/callManager';
import { subscribeRecorder } from '@/lib/recorder';
import { bindReadAloudCover } from '@/lib/readAloud/cover';
import { bindReadAloudConvex, readAloudBusy, readAloudState, stopReadAloud, stopReadAloudFor, subscribeReadAloud } from '@/lib/readAloud/player';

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
  const on = useInboxStore((s) => (s.currentUser as { read_aloud?: 'on' } | null | undefined)?.read_aloud === 'on');
  const focused = useIsFocused();
  const state = useSyncExternalStore(subscribeReadAloud, readAloudState, () => READ_ALOUD_IDLE);
  const busy = useSyncExternalStore(subscribeMic, micBusy, micBusy);
  // The styles are themed sheets and the icons read the palette live: a light or dark switch repaints both.
  const Theme = useTheme();

  // Screens stack: each takes the client and gives it back, and it stays while any is mounted.
  useEffect(() => bindReadAloudConvex(convex), [convex]);
  // What covers the screen (a drawer, a full-screen view) stops the voice through this.
  useEffect(() => bindReadAloudCover(stopReadAloud), []);

  // Leaving the conversation stops its voice: popping the screen, or another one coming over it.
  useEffect(() => {
    if (!focused) stopReadAloudFor(conversationId);
  }, [focused, conversationId]);
  useEffect(() => () => stopReadAloudFor(conversationId), [conversationId]);

  useEffect(() => {
    if (!on || busy) stopReadAloud();
  }, [on, busy]);

  useEffect(() => {
    if (focused && state.error) appAlert(state.error);
  }, [focused, state.error]);

  if (state.phase === 'idle' || !focused) return null;
  const loading = state.phase === 'loading';
  return (
    <RNView style={styles.anchor}>
      <RNView style={styles.pill} accessibilityRole="summary" accessibilityState={{ busy: loading }}>
        {loading ? <ActivityIndicator size="small" color={Theme.textMuted} /> : <Feather name="volume-2" size={14} color={Theme.textMuted} />}
        <RNText style={styles.label}>{loading ? 'Loading voice' : 'Reading aloud'}</RNText>
        <TouchableOpacity onPress={stopReadAloud} accessibilityLabel="Stop reading" hitSlop={8} style={styles.stop}>
          <RNView style={styles.stopSquare} />
        </TouchableOpacity>
      </RNView>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  anchor: { alignItems: 'center', paddingVertical: 6 },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 12, paddingRight: 4, paddingVertical: 4, borderRadius: 999, backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border },
  label: { fontSize: 13, color: Theme.text },
  stop: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  stopSquare: { width: 12, height: 12, borderRadius: 2, backgroundColor: Theme.text },
}));
