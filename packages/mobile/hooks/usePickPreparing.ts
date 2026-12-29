import { useRef, useState } from 'react';

/** How long the system picker takes to slide over the composer. */
export const PICKER_COVERS_MS = 700;

/**
 * The picks still being readied. The system picker closes on the pick, and
 * only then does the phone fetch each photo (often from iCloud) and convert
 * it, which can take many seconds with nothing to show. Each pick is in
 * `preparing` for that time, so the composer can hold its place with a tile.
 * It joins once the picker covers the composer, so opening the picker never
 * shows the tile. Picks can overlap: each stands on its own.
 */
export function usePickPreparing() {
  const [preparing, setPreparing] = useState<number[]>([]);
  const next = useRef(0);
  const cancelled = useRef(new Set<number>());

  const drop = (id: number) => setPreparing((ids) => ids.filter((i) => i !== id));

  /** The pick's result, or null when its own tile was removed first. */
  const whilePreparing = async <T,>(pick: Promise<T>): Promise<T | null> => {
    const id = next.current++;
    const covered = setTimeout(() => setPreparing((ids) => [...ids, id]), PICKER_COVERS_MS);
    try {
      const picked = await pick;
      return cancelled.current.has(id) ? null : picked;
    } finally {
      clearTimeout(covered);
      cancelled.current.delete(id);
      drop(id);
    }
  };

  const cancelPreparing = (id: number) => {
    cancelled.current.add(id);
    drop(id);
  };

  return { preparing, whilePreparing, cancelPreparing };
}
