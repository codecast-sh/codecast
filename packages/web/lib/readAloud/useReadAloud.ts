// What a Read aloud button needs: whether the person turned it on, whether
// this message is the one playing, and the press.
import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { speakableText } from "@codecast/shared/contracts/readAloud";
import { readAloudWatch } from "@codecast/shared/contracts/readAloudPlayer";
import { tActive } from "@codecast/shared/i18n";
import { useInboxStore } from "../../store/inboxStore";
import { pressedIn } from "./place";
import { readAloudState, startReadAloud, stopReadAloud, stopReadAloudUnlessFor, subscribeReadAloud } from "./player";
import { viewedConversationIds } from "./viewing";
import { isNarrowStage } from "../../hooks/useNarrowStage";

/** The person's switch in Settings › Voice. */
export function useReadAloudOn(): boolean {
  return useInboxStore((s) => (s.currentUser as { read_aloud?: "on" } | null | undefined)?.read_aloud === "on");
}

/** Read new replies (Settings › Voice, beside Read aloud, which it rests on). */
export function useReadAloudRepliesOn(): boolean {
  return useInboxStore((s) => {
    const me = s.currentUser as { read_aloud?: string; read_aloud_replies?: string } | null | undefined;
    return me?.read_aloud === "on" && me.read_aloud_replies === "on";
  });
}

/**
 * How the stored message differs from the words a read began with, for the
 * message as the store holds it now: a reply still being written grows, and a
 * read says when it ended before the end. A fork is read under its temporary
 * id until the server answers, and the store moves everything of it to the real one then.
 */
export function storedDrift(conversationId: string, messageId: string, content: string | undefined) {
  const idNow = () => useInboxStore.getState().getConvexId(conversationId) ?? conversationId;
  const drift = readAloudWatch(content, () => {
    const row = (useInboxStore.getState().messages[idNow()] as ReadonlyArray<{ _id: string; content?: string }> | undefined)?.find((m) => m._id === messageId);
    return row ? (row.content ?? "") : undefined;
  });
  return { idNow, drift };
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
 * `from` is the element pressed (none when the press is in a menu drawn
 * elsewhere): the read belongs to the transcript it sits in until that is
 * closed or hidden.
 */
export function toggleReadAloud(args: { conversationId: string; messageId: string; content: string | undefined; playing: boolean; from?: Element | null }): void {
  if (args.playing) return stopReadAloud();
  const text = speakableText(args.content);
  if (!text) return void toast.error(tActive("Nothing to read in this message"));
  const { conversationId, messageId, content } = args;
  const { idNow, drift } = storedDrift(conversationId, messageId, content);
  const busy = startReadAloud({ conversationId, idNow, messageId, text, drift, owner: pressedIn(args.from, messageId) });
  if (busy) toast.error(tActive(busy));
}

/** A button went away: a read pressed in its place stops unless its conversation is still shown. */
export function recheckReadAloudPlace(): void {
  queueMicrotask(() => stopReadAloudUnlessFor(viewedConversationIds(useInboxStore.getState(), isNarrowStage())));
}
