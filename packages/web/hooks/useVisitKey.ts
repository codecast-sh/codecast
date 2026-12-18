import { useState } from "react";
import { nextVisitState, type VisitState } from "../lib/stoppedHere";

/** A number that moves each time `visible` comes back true after having been
 *  false: the screen returning from a hidden tab, a blurred screen, a
 *  backgrounded app. Feeds `useStoppedHere`, which reads again on a new key.
 *  Relative imports only: the phone uses this too. */
export function useVisitKey(visible: boolean): number {
  const [state, setState] = useState<VisitState>({ away: false, key: 0 });
  const next = nextVisitState(state, visible);
  if (next !== state) setState(next);
  return next.key;
}
