// Read aloud's window-level half: the Stop control while anything plays, and
// what silences the voice: the switch going off, a huddle, and leaving the
// place it was asked in: the conversations on screen (every pane of a split
// tab), or, for a press in another surface (a task page's thread, a peek, a
// map card), that surface while it is attached and shown. Background tabs stay
// mounted, so their buttons say nothing.
// Dictation stops it where it starts (lib/dictation/host).
import { useSyncExternalStore } from "react";
import { useConvex } from "convex/react";
import { Square, Volume2 } from "lucide-react";
import { toast } from "sonner";
import { READ_ALOUD_IDLE } from "@codecast/shared/contracts/readAloudPlayer";
import { tActive } from "@codecast/shared/i18n";
import { useInboxStore } from "../../store/inboxStore";
import { subscribeWalkie } from "../../lib/calls/walkie";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { bindReadAloudConvex, readAloudBusy, readAloudState, stopReadAloud, stopReadAloudUnlessFor, subscribeReadAloud } from "../../lib/readAloud/player";
import { useReadAloudOn } from "../../lib/readAloud/useReadAloud";
import { viewedConversationIds } from "../../lib/readAloud/viewing";

/** How often a read pressed outside the open conversations looks at whether its place is still shown. */
const PLACE_CHECK_MS = 1000;

export function ReadAloudRuntime() {
  const convex = useConvex();
  const t = useT();
  const on = useReadAloudOn();
  const activeTabId = useInboxStore((s) => s.activeTabId);
  // A digest, not the list: the store hands a new array on every read.
  const viewedKey = useInboxStore((s) => viewedConversationIds(s).join(","));
  // A huddle (this window's or the voice host's), a recording, dictation, a voice message.
  useInboxStore((s) => s.call.phase); // this window's own call moves the store, not the walkie
  const busy = useSyncExternalStore(subscribeWalkie, readAloudBusy, () => null);
  const state = useSyncExternalStore(subscribeReadAloud, readAloudState, () => READ_ALOUD_IDLE);

  useWatchEffect(() => {
    bindReadAloudConvex(convex);
    return () => bindReadAloudConvex(null);
  }, [convex]);

  useWatchEffect(() => {
    if (!on || busy) stopReadAloud();
  }, [on, busy]);

  // The voice goes with the conversation it was reading for.
  useWatchEffect(() => {
    const shown = viewedKey ? viewedKey.split(",") : [];
    stopReadAloudUnlessFor(shown);
    if (state.phase === "idle") return;
    // A place that is hidden or closed changes no store field of ours: look again now and then.
    const h = setInterval(() => stopReadAloudUnlessFor(shown), PLACE_CHECK_MS);
    return () => clearInterval(h);
  }, [viewedKey, activeTabId, state.messageId, state.phase]);

  useWatchEffect(() => {
    if (state.error) toast.error(tActive(state.error));
  }, [state.error]);

  if (state.phase === "idle") return null;
  return (
    <div
      role="status"
      className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-full border border-sol-border bg-sol-bg py-1 pl-3 pr-1 text-meta text-sol-text shadow-md"
    >
      <Volume2 className="h-3.5 w-3.5 text-sol-text-dim" aria-hidden />
      <span>{t("Reading aloud")}</span>
      <button type="button" onClick={stopReadAloud} aria-label={t("Stop reading")} title={t("Stop reading")} className="rounded-full p-1.5 text-sol-text-dim transition-colors hover:bg-sol-bg-alt hover:text-sol-text">
        <Square className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
