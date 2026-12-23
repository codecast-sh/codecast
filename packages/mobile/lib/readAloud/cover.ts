// What covers the conversation screen takes its voice with it. The Stop pill
// sits in the screen's flow, so a drawer that slides the screen aside, a
// full-screen modal, the message navigator or the image viewer hides it, and
// a voice nobody can stop is worse than a voice that ended. A short sheet
// (the reply's own menu, the session actions) leaves the pill in reach and
// does not use this.
//
// The screen's runtime binds the stopper while it is mounted, so the covers
// (an image viewer, a drawer) pull in nothing of the player.
import { useEffect } from 'react';

/** One for each conversation screen that is mounted, the newest last: screens stack, and the one under it is bound again when the top one goes. */
const stoppers: Array<{ stop: () => void }> = [];

/** The conversation screen's runtime hands over the way to stop its voice. */
export function bindReadAloudCover(stop: () => void): () => void {
  const bound = { stop };
  stoppers.push(bound);
  return () => {
    const at = stoppers.indexOf(bound);
    if (at >= 0) stoppers.splice(at, 1);
  };
}

/** While `covered` is true, the voice is stopped: it stops as the cover comes up. */
export function useReadAloudCover(covered: boolean): void {
  useEffect(() => {
    if (covered) stoppers[stoppers.length - 1]?.stop();
  }, [covered]);
}
