import { useEffect, useRef, useState } from 'react';
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent, ScrollView } from 'react-native';
import { clampScroll, hasMoreBelow, keepPlaceAnchor, type RowBox } from '@/lib/modelSheetLayout';

/** A move that waits for the layout its press causes: `row` is the one whose new place it needs (none: only the list's new height). */
interface Move {
  run: () => void;
  row: string | null;
  rowSeen: boolean;
  contentSeen: boolean;
}

// Keeps a person's place in the sheet's list when its rows change height, and
// brings a part that opened under the edge into view. The rows report where they
// are; a move asked for at a press waits for the layout that press causes, then
// scrolls once, from the numbers of that one layout. It runs inside the report
// that completes them, so the list is not drawn once with the new rows in the old place.
export function useSheetScroll() {
  const ref = useRef<ScrollView>(null);
  const rows = useRef(new Map<string, RowBox>());
  const at = useRef({ offset: 0, viewport: 0, content: 0 });
  const waiting = useRef<Move | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Whether rows lie under the list's lower edge: the sheet draws a fade there.
  const [moreBelow, setMoreBelow] = useState(false);

  const forget = () => {
    waiting.current = null;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => forget, []);

  const look = () => setMoreBelow(hasMoreBelow(at.current.offset, at.current.content, at.current.viewport));
  const go = () => {
    const move = waiting.current;
    forget();
    move?.run();
  };
  // The views a commit moved report in the same go, in no promised order. The move runs in the report
  // that completes what it needs. A report that never comes (a height that did not change sends none)
  // leaves it to the next turn, with whatever has been reported by then.
  const settled = () => {
    const move = waiting.current;
    if (!move) return;
    if (move.contentSeen && (!move.row || move.rowSeen)) go();
    else if (!timer.current) timer.current = setTimeout(go, 0);
  };
  const scrollTo = (y: number, animated: boolean) => {
    // iOS takes an offset past the end as it is and shows the gap.
    const to = clampScroll(y, at.current.content, at.current.viewport);
    at.current.offset = to;
    ref.current?.scrollTo({ y: to, animated });
    look();
  };

  return {
    /** Call as the rows are about to change height; `keys` are the rows drawn both before and after, top to bottom. */
    keepPlace: (keys: string[]) => {
      forget();
      const offset = clampScroll(at.current.offset, at.current.content, at.current.viewport);
      const anchor = keepPlaceAnchor(keys, rows.current, offset);
      if (!anchor) return;
      const run = () => {
        const row = rows.current.get(anchor.key);
        if (row) scrollTo(row.y - anchor.above, false);
      };
      waiting.current = { run, row: anchor.key, rowSeen: false, contentSeen: false };
    },
    /** Scrolls `key` towards the top, so what sits under it shows. `opening`: the press is about to add those rows. */
    reveal: (key: string, opening: boolean) => {
      forget();
      const run = () => {
        const row = rows.current.get(key);
        if (row) scrollTo(row.y, true);
      };
      if (opening) waiting.current = { run, row: null, rowSeen: false, contentSeen: false };
      else run();
    },
    /** The sheet closed: its list starts at the top the next time. */
    reset: () => {
      forget();
      at.current.offset = 0;
    },
    moreBelow,
    onRow: (key: string) => (e: LayoutChangeEvent) => {
      const { y, height } = e.nativeEvent.layout;
      rows.current.set(key, { y, height });
      if (waiting.current && waiting.current.row === key) waiting.current.rowSeen = true;
      settled();
    },
    onContent: (e: LayoutChangeEvent) => {
      at.current.content = e.nativeEvent.layout.height;
      if (waiting.current) waiting.current.contentSeen = true;
      settled();
      look();
    },
    scrollProps: {
      ref,
      scrollEventThrottle: 16,
      onScroll: (e: NativeSyntheticEvent<NativeScrollEvent>) => {
        at.current.offset = e.nativeEvent.contentOffset.y;
        look();
      },
      // A finger on the list wins over a move still waiting.
      onScrollBeginDrag: forget,
      onLayout: (e: LayoutChangeEvent) => {
        at.current.viewport = e.nativeEvent.layout.height;
        settled();
        look();
      },
    },
  };
}
