// Read aloud on the phone's conversation screen: the Stop pill while a reply
// plays (in the flow, just above the composer, so it rides up with a tall
// draft, the queue row and the keyboard), and what silences the voice: leaving this screen (a pushed screen
// keeps this one mounted, so losing focus counts as leaving), a huddle, a room
// recording, the switch going off. Dictation stops it where it starts
// (lib/dictationHost).
//
// New replies (Settings › Voice › Read new replies): ReadNewReplies is mounted
// only while that switch is on and this screen is in front. A read of one ends
// with the switch, like any other read.
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { ActivityIndicator, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useIsFocused, useNavigation } from '@react-navigation/native';
import { useConvex } from 'convex/react';
import { Feather } from '@expo/vector-icons';
import { READ_ALOUD_IDLE } from '@codecast/shared/contracts/readAloudPlayer';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { appAlert } from '@/lib/popups';
import { subscribeCall } from '@/lib/calls/callManager';
import { subscribeRecorder } from '@/lib/recorder';
import { bindReadAloudCover } from '@/lib/readAloud/cover';
import { PILL_BUTTON, PILL_MARGIN, PILL_PADDING, setPillShowing } from '@/lib/readAloud/composerRoom';
import { ReadNewReplies } from './ReadNewReplies';
import { bindReadAloudConvex, handReadAloudOver, readAloudBusy, readAloudIsAuto, readAloudState, stopReadAloud, stopReadAloudFor, subscribeReadAloud } from '@/lib/readAloud/player';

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

/** The voice of a conversation this screen shows: held under its id, or under the real one a fork's temporary id has become. */
function stopForScreen(conversationId: string) {
  stopReadAloudFor(conversationId);
  const real = useInboxStore.getState().resolveLiveSessionId(conversationId);
  if (real !== conversationId) stopReadAloudFor(real);
}

export function ReadAloudRuntime({ conversationId }: { conversationId: string }) {
  const convex = useConvex();
  const on = useInboxStore((s) => (s.currentUser as { read_aloud?: 'on' } | null | undefined)?.read_aloud === 'on');
  const replies = useInboxStore((s) => {
    const me = s.currentUser as { read_aloud?: string; read_aloud_replies?: string } | null | undefined;
    return me?.read_aloud === 'on' && me.read_aloud_replies === 'on';
  });
  const focused = useIsFocused();
  const navigation = useNavigation();
  const state = useSyncExternalStore(subscribeReadAloud, readAloudState, () => READ_ALOUD_IDLE);
  const busy = useSyncExternalStore(subscribeMic, micBusy, micBusy);
  // The styles are themed sheets and the icons read the palette live: a light or dark switch repaints both.
  const Theme = useTheme();

  // Screens stack: each takes the client and gives it back, and it stays while any is mounted.
  useEffect(() => bindReadAloudConvex(convex), [convex]);
  // What covers the screen (a drawer, a full-screen view) stops the voice through this.
  useEffect(() => bindReadAloudCover(stopReadAloud), []);

  // Leaving the conversation stops its voice: popping the screen, or another one coming over it. A fork's read is held
  // under the real id once the server has answered, while this screen still carries the temporary one: both are stopped.
  useEffect(() => {
    if (!focused) stopForScreen(conversationId);
  }, [focused, conversationId]);
  // The screen is keyed by its id, so a fork's temporary id becoming the real one unmounts it and mounts the next
  // under the real id. That is the same conversation: the read goes on, now for the real id. Any other way out
  // (a pick of another session, leaving) stops it. The `focused` this render saw is no use here: a screen that is
  // popped still has it true when it unmounts, so the navigation is asked, and it knows the screen is gone.
  // The navigation object is kept in a ref: a new one must not run this cleanup, which stops the voice.
  const nav = useRef(navigation);
  nav.current = navigation;
  useEffect(() => () => {
    const real = useInboxStore.getState().resolveLiveSessionId(conversationId);
    if (nav.current.isFocused() && real !== conversationId) handReadAloudOver(conversationId, real);
    else stopForScreen(conversationId);
  }, [conversationId]);

  useEffect(() => {
    if (!on || busy) stopReadAloud();
  }, [on, busy]);
  // Read new replies turned off: a reply being read that way ends with it.
  useEffect(() => {
    if (!replies && readAloudIsAuto()) stopReadAloud();
  }, [replies]);

  useEffect(() => {
    if (focused && state.error) appAlert(state.error);
  }, [focused, state.error]);

  const showing = state.phase !== 'idle' && focused;
  // The composer caps its box by the room the pill takes (lib/readAloud/composerRoom).
  useEffect(() => {
    setPillShowing(showing);
    return () => setPillShowing(false);
  }, [showing]);

  const loading = state.phase === 'loading';
  // The watcher keeps its place whether or not the pill shows: moving it would mount it again, and what it has seen would be history.
  return (
    <>
      {replies && focused ? <ReadNewReplies key={conversationId} conversationId={conversationId} /> : null}
      {showing ? (
        <RNView style={styles.anchor}>
          <RNView style={styles.pill} accessibilityRole="summary" accessibilityState={{ busy: loading }}>
            {loading ? <ActivityIndicator size="small" color={Theme.textMuted} /> : <Feather name="volume-2" size={14} color={Theme.textMuted} />}
            <RNText style={styles.label} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>{loading ? 'Loading voice' : 'Reading aloud'}</RNText>
            <TouchableOpacity onPress={stopReadAloud} accessibilityLabel="Stop reading" hitSlop={8} style={styles.stop}>
              <RNView style={styles.stopSquare} />
            </TouchableOpacity>
          </RNView>
        </RNView>
      ) : null}
    </>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  anchor: { alignItems: 'center', paddingVertical: PILL_MARGIN, paddingHorizontal: PILL_MARGIN },
  // The label gives way (it shrinks and cuts) so the Stop button, which never shrinks, stays on screen at the largest text size.
  pill: { flexDirection: 'row', alignItems: 'center', gap: 8, maxWidth: '100%', paddingLeft: 12, paddingRight: PILL_PADDING, paddingVertical: PILL_PADDING, borderRadius: 999, backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border },
  label: { fontSize: 13, color: Theme.text, flexShrink: 1 },
  stop: { width: PILL_BUTTON, height: PILL_BUTTON, borderRadius: PILL_BUTTON / 2, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  stopSquare: { width: 12, height: 12, borderRadius: 2, backgroundColor: Theme.text },
}));
