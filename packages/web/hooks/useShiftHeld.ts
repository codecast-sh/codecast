import { useEffect, useState } from "react";

/** Whether ⇧ is held right now, tracked only while `active` (a menu open). */
export function useShiftHeld(active: boolean): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!active) {
      setHeld(false);
      return;
    }
    const track = (e: KeyboardEvent) => setHeld(e.shiftKey);
    window.addEventListener("keydown", track, true);
    window.addEventListener("keyup", track, true);
    return () => {
      window.removeEventListener("keydown", track, true);
      window.removeEventListener("keyup", track, true);
    };
  }, [active]);
  return held;
}
