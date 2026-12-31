import { useInboxStore } from "../../store/inboxStore";

/** The burst this window painted a bubble for, by the client id it handed the
 *  host — so the bubble can be taken back if the host throws the burst away. */
let mirroredBurstId: string | null = null;

/**
 * THE BUBBLE THIS WINDOW PAINTED, against the burst the host actually landed.
 *
 * A press here paints a stub under the client id the host is told to use, and
 * the server row the host creates supersedes it through the channel sync.
 * Two things can leave the stub behind: the host threw the burst away (a
 * brushed key, a microphone that never opened) and no server row ever
 * existed; or this window is not looking at the channel, so the row has not
 * synced yet. Either way, once the host says the burst is over, a stub still
 * standing under its own id is nothing the server knows about — it is taken
 * back, and the real row arrives with the channel when it is opened. A beat
 * after the end rather than on it: the row usually lands a moment before.
 */
export function reconcileMirroredBubble(sendingId: string | null): void {
  if (sendingId) {
    mirroredBurstId = sendingId;
    return;
  }
  const ended = mirroredBurstId;
  if (!ended) return;
  mirroredBurstId = null;
  setTimeout(() => {
    const st = useInboxStore.getState() as any;
    const row = st.chatMessages?.[ended];
    if (row && row._id === ended && row.voice?.status === "live") st.dropVoiceBurstRow({ clientId: ended });
  }, 2_000);
}
