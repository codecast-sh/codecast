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

let stopper: (() => void) | null = null;

/** The conversation screen's runtime hands over the way to stop its voice. */
export function bindReadAloudCover(stop: () => void): () => void {
  stopper = stop;
  return () => {
    if (stopper === stop) stopper = null;
  };
}

/** While `covered` is true, the voice is stopped: it stops as the cover comes up. */
export function useReadAloudCover(covered: boolean): void {
  useEffect(() => {
    if (covered) stopper?.();
  }, [covered]);
}
