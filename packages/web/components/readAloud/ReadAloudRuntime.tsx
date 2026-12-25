// Read aloud's window-level half: the Stop control while anything plays, and
// what silences the voice: the switch going off, a huddle, leaving the
// dashboard (this unmounts, and its Stop control with it), and leaving the
// place it was asked in: the conversations on screen (every pane a split tab
// draws), or, for a press in another surface (a task page's thread, a peek, a
// map card), that surface while it is attached and shown. Background tabs stay
// mounted, so their buttons say nothing.
// Dictation stops it where it starts (lib/dictation/host).
import { useSyncExternalStore } from "react";
import { useConvex } from "convex/react";
import { toast } from "sonner";
import { READ_ALOUD_IDLE } from "@codecast/shared/contracts/readAloudPlayer";
import { tActive } from "@codecast/shared/i18n";
import { useInboxStore } from "../../store/inboxStore";
import { subscribeWalkie } from "../../lib/calls/walkie";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useNarrowStage } from "../../hooks/useNarrowStage";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { bindReadAloudConvex, readAloudBusy, readAloudState, stopReadAloud, stopReadAloudUnlessFor, subscribeReadAloud } from "../../lib/readAloud/player";
import { useReadAloudOn } from "../../lib/readAloud/useReadAloud";
import { subscribeTranscripts } from "../../lib/readAloud/transcripts";
import { useWindowPill } from "../../lib/readAloud/useWindowPill";
import { viewedConversationIds } from "../../lib/readAloud/viewing";
import { recheckPillSlot } from "../../lib/readAloud/composerSlots";
import { ReadAloudPill } from "./ReadAloudPill";

/** How often a read pressed outside the open conversations looks at whether its place is still shown. */
const PLACE_CHECK_MS = 1000;

export function ReadAloudRuntime() {
  const convex = useConvex();
  const on = useReadAloudOn();
  const activeTabId = useInboxStore((s) => s.activeTabId);
  // A digest, not the list: the store hands a new array on every read.
  const narrow = useNarrowStage();
  const viewedKey = useInboxStore((s) => viewedConversationIds(s, narrow).join(","));
  // A huddle (this window's or the voice host's), a recording, dictation, a voice message.
  useInboxStore((s) => s.call.phase); // this window's own call moves the store, not the walkie
  const busy = useSyncExternalStore(subscribeWalkie, readAloudBusy, () => null);
  const state = useSyncExternalStore(subscribeReadAloud, readAloudState, () => READ_ALOUD_IDLE);
  const windowPill = useWindowPill();

  useWatchEffect(() => {
    bindReadAloudConvex(convex);
    return () => bindReadAloudConvex(null);
  }, [convex]);

  // Nothing left on the page could stop it.
  useMountEffect(() => stopReadAloud);

  useWatchEffect(() => {
    if (!on || busy) stopReadAloud();
  }, [on, busy]);

  // The voice goes with the conversation it was reading for.
  useWatchEffect(() => {
    if (state.phase === "idle") return;
    // A place that is hidden or closed changes no store field of ours: look again now and then.
    const look = () => {
      // As the store has it at that moment: a transcript can say its new id before this effect runs again with it.
      stopReadAloudUnlessFor(viewedConversationIds(useInboxStore.getState(), narrow));
      recheckPillSlot();
    };
    look();
    const h = setInterval(look, PLACE_CHECK_MS);
    // A transcript that swaps the conversation it draws (the inbox keeps its element) says so as it happens.
    const seen = subscribeTranscripts(look);
    return () => {
      clearInterval(h);
      seen();
    };
  }, [viewedKey, narrow, activeTabId, state.messageId, state.phase]);

  useWatchEffect(() => {
    if (state.error) toast.error(tActive(state.error));
  }, [state.error]);

  // Above the message box of the conversation being read, when one is on screen (composerSlots); else here.
  return windowPill ? <ReadAloudPill className="fixed bottom-4 right-4 z-50" /> : null;
}
