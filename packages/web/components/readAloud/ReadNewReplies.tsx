// Reads the open conversation's new replies aloud, when the person turned that
// on (Settings › Voice › Read new replies). Mounted by ReadAloudRuntime only
// while that is so and a conversation is open, on screen and in front, so it
// costs nothing otherwise. Which reply may be read now is the shared rule
// (hooks/useReadNewReplies); this window adds whether it is shown, and the
// right to read a reply that another window showing the same conversation
// would read too (a Web Lock per reply).
import { useRef, useSyncExternalStore } from "react";
import { subscribeDictationRunning } from "@codecast/shared/contracts/dictation";
import { isConvexId } from "../../store/inboxStore";
import { subscribeWalkie } from "../../lib/calls/walkie";
import { useReadNewReplies, type NewReply } from "../../hooks/useReadNewReplies";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { claimReply, voiceHeldElsewhere } from "../../lib/readAloud/crossWindow";
import { pageMayStartSound } from "../../lib/readAloud/pageSound";
import { readAloudBusy, readAloudState, startAutoReadAloud, stopUnheardAutoRead, subscribeReadAloud } from "../../lib/readAloud/player";
import { storedDrift } from "../../lib/readAloud/useReadAloud";

/** A huddle, a recording, a voice message or dictation started or ended: the busy check is asked again. */
const subscribeMicrophone = (cb: () => void) => {
  const a = subscribeWalkie(cb);
  const b = subscribeDictationRunning(cb);
  return () => {
    a();
    b();
  };
};
const subscribeVisibility = (cb: () => void) => {
  document.addEventListener("visibilitychange", cb);
  return () => document.removeEventListener("visibilitychange", cb);
};

/** The reply goes to the voice, once, if this window wins the right to it while it is still `wanted`: the right can take a while to be granted. */
function readReply(conversationId: string, reply: NewReply, wanted: () => boolean): void {
  // Asked before the voice service is: a clip the browser will not play is paid for all the same.
  if (!isConvexId(reply.messageId) || !pageMayStartSound()) return;
  void claimReply(reply.messageId).then((release) => {
    if (!release) return;
    if (!wanted()) return release();
    const { idNow, drift } = storedDrift(conversationId, reply.messageId, reply.content);
    // The right to the reply goes back when this window ends up not reading it, so another may.
    if (!startAutoReadAloud({ conversationId, idNow, messageId: reply.messageId, text: reply.text, drift })) release();
  });
}

export function ReadNewReplies({ conversationId }: { conversationId: string }) {
  const visible = useSyncExternalStore(subscribeVisibility, () => document.visibilityState === "visible", () => false);
  const microphone = useSyncExternalStore(subscribeMicrophone, () => readAloudBusy() !== null, () => false);
  const playing = useSyncExternalStore(subscribeReadAloud, () => readAloudState().phase !== "idle", () => false);
  // Which stay in front this is. It ends when the window is hidden, the switch goes off or the conversation is left (the last
  // two unmount this), and what it asked for ends with it: a right granted later is given back, a read not yet heard stops.
  const stay = useRef(0);
  useWatchEffect(() => {
    if (!visible) stopUnheardAutoRead();
    return () => void stay.current++;
  }, [visible]);
  useReadNewReplies(conversationId, { visible, microphone, playing, otherWindow: voiceHeldElsewhere }, (reply) => {
    const asked = stay.current;
    readReply(conversationId, reply, () => asked === stay.current && document.visibilityState === "visible");
  });
  return null;
}
