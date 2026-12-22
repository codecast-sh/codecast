// What a Read aloud button needs: whether the person turned it on, whether
// this message is the one playing, and the press.
import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { speakableText } from "@codecast/shared/contracts/readAloud";
import { tActive } from "@codecast/shared/i18n";
import { useInboxStore } from "../../store/inboxStore";
import { readAloudState, startReadAloud, stopReadAloud, subscribeReadAloud } from "./player";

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

/** The press: stop when this message is playing, else read it from its stored words. */
export function toggleReadAloud(args: { conversationId: string; messageId: string; content: string | undefined; playing: boolean }): void {
  if (args.playing) return stopReadAloud();
  const text = speakableText(args.content);
  if (!text) return void toast.error(tActive("Nothing to read in this message"));
  const busy = startReadAloud({ conversationId: args.conversationId, messageId: args.messageId, text });
  if (busy) toast.error(tActive(busy));
}
