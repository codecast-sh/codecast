// Reads the open conversation's new replies aloud on the phone, when the person
// turned that on (Settings › Voice › Read new replies). The conversation
// screen's runtime mounts it only while that is so and the screen is in front,
// so it costs nothing otherwise. Which reply may be read now is the shared rule
// (@codecast/web hooks/useReadNewReplies); this adds whether the app is in
// front with nothing drawn over the screen, and whether a microphone is open.
import { useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { subscribeDictationRunning } from '@codecast/shared/contracts/dictation';
import { isConvexId } from '@codecast/web/store/inboxStore';
import { useReadNewReplies } from '@codecast/web/hooks/useReadNewReplies';
import { subscribeCall } from '@/lib/calls/callManager';
import { subscribeRecorder } from '@/lib/recorder';
import { readAloudCovered, subscribeReadAloudCover } from '@/lib/readAloud/cover';
import { readAloudBusy, readAloudState, startAutoReadAloud, subscribeReadAloud } from '@/lib/readAloud/player';

/** A huddle, a room recording or dictation started or ended. */
const subscribeMic = (cb: () => void) => {
  const a = subscribeCall(cb);
  const b = subscribeRecorder(cb);
  const c = subscribeDictationRunning(cb);
  return () => {
    a();
    b();
    c();
  };
};
const subscribeApp = (cb: () => void) => {
  const sub = AppState.addEventListener('change', cb);
  return () => sub.remove();
};

export function ReadNewReplies({ conversationId }: { conversationId: string }) {
  const front = useSyncExternalStore(subscribeApp, () => AppState.currentState === 'active', () => false);
  const covered = useSyncExternalStore(subscribeReadAloudCover, readAloudCovered, readAloudCovered);
  const microphone = useSyncExternalStore(subscribeMic, () => readAloudBusy() !== null, () => false);
  const playing = useSyncExternalStore(subscribeReadAloud, () => readAloudState().phase !== 'idle', () => false);
  useReadNewReplies(conversationId, { visible: front && !covered, microphone, playing }, (reply) => {
    if (isConvexId(reply.messageId)) startAutoReadAloud({ conversationId, messageId: reply.messageId, text: reply.text });
  });
  return null;
}
