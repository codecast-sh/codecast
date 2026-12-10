import { useState } from "react";
import { useEventListener } from "./useEventListener";

const CAPTURE = { capture: true };

/** Whether ⇧ is held right now, tracked only while `active` (a menu open). */
export function useShiftHeld(active: boolean): boolean {
  const [held, setHeld] = useState(false);
  // Turning off forgets the key, so the next open starts released.
  const [wasActive, setWasActive] = useState(active);
  if (wasActive !== active) {
    setWasActive(active);
    setHeld(false);
  }
  const target = active ? window : null;
  const track = (e: KeyboardEvent) => setHeld(e.shiftKey);
  useEventListener("keydown", track, target, CAPTURE);
  useEventListener("keyup", track, target, CAPTURE);
  return active && held;
}
