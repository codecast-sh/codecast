// Read aloud on the phone's conversation screen: the Stop pill while a reply
// plays, and what silences the voice: leaving this screen (a pushed screen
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
import { Theme } from '@/constants/Theme';
import { appAlert } from '@/lib/popups';
import { subscribeCall } from '@/lib/calls/callManager';
import { subscribeRecorder } from '@/lib/recorder';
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

  // Screens stack: each takes the client and gives it back, and it stays while any is mounted.
  useEffect(() => bindReadAloudConvex(convex), [convex]);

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
    <RNView pointerEvents="box-none" style={styles.anchor}>
      <RNView style={styles.pill} accessibilityRole="summary" accessibilityState={{ busy: loading }}>
        {loading ? <ActivityIndicator size="small" color={Theme.textMuted} /> : <Feather name="volume-2" size={14} color={Theme.textMuted} />}
        <RNText style={styles.label}>{loading ? 'Loading voice' : 'Reading aloud'}</RNText>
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
