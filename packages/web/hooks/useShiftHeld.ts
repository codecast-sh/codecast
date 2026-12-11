import { useState } from "react";
import { useEventListener } from "./useEventListener";
import { keyBelongsElsewhere } from "../shortcuts/keyOwnership";

const CAPTURE = { capture: true };

/** Whether ⇧ is held right now, tracked only while `active` (a menu open).
 *  ⇧ in a text field is typing, not holding (keyBelongsElsewhere); a key released while the window
 *  is in the background never arrives, so losing focus or visibility releases it. */
export function useShiftHeld(active: boolean): boolean {
  const [held, setHeld] = useState(false);
  // Turning off forgets the key, so the next open starts released.
  const [wasActive, setWasActive] = useState(active);
  if (wasActive !== active) {
    setWasActive(active);
    setHeld(false);
  }
  const target = active ? window : null;
  const track = (e: KeyboardEvent) => setHeld(e.shiftKey && !keyBelongsElsewhere(e.target));
  const release = () => setHeld(false);
  useEventListener("keydown", track, target, CAPTURE);
  useEventListener("keyup", track, target, CAPTURE);
  useEventListener("blur", release, target);
  useEventListener("visibilitychange", release, active ? document : null);
  return active && held;
}
