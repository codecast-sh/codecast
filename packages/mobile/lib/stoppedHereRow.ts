// Where the phone's transcript list draws the "you stopped here" line. The list
// is inverted (index 0 is the newest row) and a row folded into a group above
// it, or one that never shows, renders nothing, so a line over it would point at
// an empty tail: it sits on the first row from the stop that does draw, as the
// web transcript places it (firstDrawnIndex).
import { firstDrawnIndex } from '@codecast/web/lib/stoppedHere';

/** The list index (newest first) of the row the line sits above, or -1.
 *  `stoppedAt` is the oldest-first index of the first row after the stop
 *  (stoppedHereIndex) and `draws` says whether the row at a list index renders. */
export function stoppedListIndex(stoppedAt: number, length: number, draws: (listIndex: number) => unknown): number {
  const at = firstDrawnIndex(stoppedAt, length, (i) => draws(length - 1 - i));
  return at < 0 ? -1 : length - 1 - at;
}
