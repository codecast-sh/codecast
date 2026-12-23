// The Reading aloud pill: what is happening (loading the voice, or reading),
// and Stop. One look for both places it is drawn: above a message box
// (ReadAloudComposerSlot, in the box's flow) and, for a conversation with no
// message box, as the window's own (ReadAloudRuntime).
import { Loader2, Square, Volume2 } from "lucide-react";
import { useSyncExternalStore } from "react";
import { READ_ALOUD_IDLE } from "@codecast/shared/contracts/readAloudPlayer";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { hasComposerSlot, mountComposerSlot, subscribeComposerSlots } from "../../lib/readAloud/composerSlots";
import { readAloudConversation, readAloudState, stopReadAloud, subscribeReadAloud } from "../../lib/readAloud/player";

/** The pill itself. `loading`: nothing is sounding yet (the service is slow, or the next part is awaited). */
export function ReadAloudPill({ className = "" }: { className?: string }) {
  const t = useT();
  const state = useSyncExternalStore(subscribeReadAloud, readAloudState, () => READ_ALOUD_IDLE);
  if (state.phase === "idle") return null;
  const loading = state.phase === "loading";
  const label = loading ? t("Loading voice") : t("Reading aloud");
  return (
    <div
      role="status"
      aria-busy={loading}
      data-cc-read-aloud={state.phase}
      className={`flex w-fit items-center gap-2 rounded-full border border-sol-border bg-sol-bg py-1 pl-3 pr-1 text-meta text-sol-text shadow-md ${className}`}
    >
      {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin text-sol-text-dim motion-reduce:animate-none" aria-hidden /> : <Volume2 className="h-3.5 w-3.5 text-sol-text-dim" aria-hidden />}
      <span>{label}</span>
      <button type="button" onClick={stopReadAloud} aria-label={t("Stop reading")} title={t("Stop reading")} className="rounded-full p-1.5 text-sol-text-dim transition-colors hover:bg-sol-bg-alt hover:text-sol-text">
        <Square className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/**
 * Drawn at the top of a message box: the pill for a read of this conversation,
 * in the box's flow. Its presence tells the window not to draw its own.
 */
export function ReadAloudComposerSlot({ conversationId, className = "" }: { conversationId: string; className?: string }) {
  // A new session's box stays mounted when its row gets its real id, so the slot follows the id.
  useWatchEffect(() => mountComposerSlot(conversationId), [conversationId]);
  const here = useSyncExternalStore(subscribeReadAloud, () => readAloudState().phase !== "idle" && readAloudConversation() === conversationId, () => false);
  if (!here) return null;
  return (
    <div className={`flex justify-end ${className}`}>
      <ReadAloudPill />
    </div>
  );
}

/** Whether the window draws the pill itself: a read is on and its conversation has no message box that does. */
export function useWindowPill(): boolean {
  const reading = useSyncExternalStore(subscribeReadAloud, () => readAloudState().phase !== "idle", () => false);
  const conversation = useSyncExternalStore(subscribeReadAloud, readAloudConversation, () => null);
  const slotted = useSyncExternalStore(subscribeComposerSlots, () => hasComposerSlot(readAloudConversation()), () => false);
  return reading && !(conversation && slotted);
}
