import { useSyncExternalStore } from "react";
import { hasComposerSlot, subscribeComposerSlots } from "./composerSlots";
import { readAloudConversation, readAloudState, subscribeReadAloud } from "./player";

/** Whether the window draws the pill itself: a read is on and its conversation has no message box that does. */
export function useWindowPill(): boolean {
  const reading = useSyncExternalStore(subscribeReadAloud, () => readAloudState().phase !== "idle", () => false);
  const conversation = useSyncExternalStore(subscribeReadAloud, readAloudConversation, () => null);
  const slotted = useSyncExternalStore(subscribeComposerSlots, () => hasComposerSlot(readAloudConversation()), () => false);
  return reading && !(conversation && slotted);
}
