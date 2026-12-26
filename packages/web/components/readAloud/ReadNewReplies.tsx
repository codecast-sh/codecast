// Reads the open conversation's new replies aloud, when the person turned that
// on (Settings › Voice › Read new replies). Mounted by ReadAloudRuntime only
// while that is so and a conversation is open, on screen and in front, so it
// costs nothing otherwise. Which reply may be read now is the shared rule
// (hooks/useReadNewReplies); this window adds whether it is shown, and the
// right to read a reply that another window showing the same conversation
// would read too (a Web Lock per reply).
import { useSyncExternalStore } from "react";
import { subscribeDictationRunning } from "@codecast/shared/contracts/dictation";
import { isConvexId } from "../../store/inboxStore";
import { subscribeWalkie } from "../../lib/calls/walkie";
import { useReadNewReplies, type NewReply } from "../../hooks/useReadNewReplies";
import { claimReply, voiceHeldElsewhere } from "../../lib/readAloud/crossWindow";
import { pageMayStartSound } from "../../lib/readAloud/pageSound";
import { readAloudBusy, readAloudState, startAutoReadAloud, subscribeReadAloud } from "../../lib/readAloud/player";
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

/** The reply goes to the voice, once, if this window wins the right to it. */
function readReply(conversationId: string, reply: NewReply): void {
  // Asked before the voice service is: a clip the browser will not play is paid for all the same.
  if (!isConvexId(reply.messageId) || !pageMayStartSound()) return;
  void claimReply(reply.messageId).then((release) => {
    if (!release) return;
    const { idNow, drift } = storedDrift(conversationId, reply.messageId, reply.content);
    // The right to the reply goes back when this window ends up not reading it, so another may.
    if (!startAutoReadAloud({ conversationId, idNow, messageId: reply.messageId, text: reply.text, drift })) release();
  });
}

export function ReadNewReplies({ conversationId }: { conversationId: string }) {
  const visible = useSyncExternalStore(subscribeVisibility, () => document.visibilityState === "visible", () => false);
  const microphone = useSyncExternalStore(subscribeMicrophone, () => readAloudBusy() !== null, () => false);
  const playing = useSyncExternalStore(subscribeReadAloud, () => readAloudState().phase !== "idle", () => false);
  useReadNewReplies(conversationId, { visible, microphone, playing, otherWindow: voiceHeldElsewhere }, (reply) => readReply(conversationId, reply));
  return null;
}
