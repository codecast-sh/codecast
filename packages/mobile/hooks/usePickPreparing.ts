import { useRef, useState } from 'react';

/** How long the system picker takes to slide over the composer. */
export const PICKER_COVERS_MS = 700;

/**
 * Whether a pick is still being readied. The system picker closes on the pick,
 * and only then does the phone fetch each photo (often from iCloud) and convert
 * it, which can take many seconds with nothing to show. `preparing` is on for
 * that time, so the composer can hold the place with a tile. It turns on once
 * the picker covers the composer, so opening the picker never shows the tile.
 */
export function usePickPreparing() {
  const [preparing, setPreparing] = useState(false);
  const latest = useRef(0);

  /** The pick's result, or null when `cancelPreparing` ran first. */
  const whilePreparing = async <T,>(pick: Promise<T>): Promise<T | null> => {
    const mine = ++latest.current;
    const current = () => latest.current === mine;
    const covered = setTimeout(() => { if (current()) setPreparing(true); }, PICKER_COVERS_MS);
    try {
      const picked = await pick;
      return current() ? picked : null;
    } finally {
      clearTimeout(covered);
      if (current()) setPreparing(false);
    }
  };

  const cancelPreparing = () => {
    latest.current++;
    setPreparing(false);
  };

  return { preparing, whilePreparing, cancelPreparing };
}
