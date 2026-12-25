import { useSyncExternalStore } from "react";
import { pillSlot, subscribePillSlot } from "./composerSlots";
import { readAloudState, subscribeReadAloud } from "./player";

/** Whether the window draws the pill itself: a read is on and no message box on screen does. */
export function useWindowPill(): boolean {
  const reading = useSyncExternalStore(subscribeReadAloud, () => readAloudState().phase !== "idle", () => false);
  const slotted = useSyncExternalStore(subscribePillSlot, () => pillSlot() !== null, () => false);
  return reading && !slotted;
}
