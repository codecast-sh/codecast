// What a Read aloud button needs: whether the person turned it on, whether
// this message is the one playing, and the press.
import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { speakableText } from "@codecast/shared/contracts/readAloud";
import { tActive } from "@codecast/shared/i18n";
import { useInboxStore } from "../../store/inboxStore";
import { messageElement } from "./place";
import { readAloudState, startReadAloud, stopReadAloud, stopReadAloudUnlessFor, subscribeReadAloud } from "./player";
import { viewedConversationIds } from "./viewing";

/** The person's switch: null off, "on" the action, "auto" also new replies. */
export function useReadAloudMode(): "on" | "auto" | null {
  return useInboxStore((s) => ((s.currentUser as { read_aloud?: "on" | "auto" } | null | undefined)?.read_aloud ?? null));
}

/** True while this message is the one being read (loading or playing). */
export function useReadingThis(messageId: string): boolean {
  return useSyncExternalStore(
    subscribeReadAloud,
    () => readAloudState().messageId === messageId && readAloudState().phase !== "idle",
    () => false,
  );
}

/**
 * The press: stop when this message is playing, else read it from its stored words.
 * `from` is the element pressed (the message itself, when the press is in a menu
 * drawn elsewhere): the read belongs to that place until it is closed or hidden.
 */
export function toggleReadAloud(args: { conversationId: string; messageId: string; content: string | undefined; playing: boolean; from?: Element | null }): void {
  if (args.playing) return stopReadAloud();
  const text = speakableText(args.content);
  if (!text) return void toast.error(tActive("Nothing to read in this message"));
  const busy = startReadAloud({ conversationId: args.conversationId, messageId: args.messageId, text, owner: args.from?.closest("[data-cc-message]") ?? messageElement(args.messageId) });
  if (busy) toast.error(tActive(busy));
}

/** A button went away: a read pressed in its place stops unless its conversation is still shown. */
export function recheckReadAloudPlace(): void {
  queueMicrotask(() => stopReadAloudUnlessFor(viewedConversationIds(useInboxStore.getState())));
}
