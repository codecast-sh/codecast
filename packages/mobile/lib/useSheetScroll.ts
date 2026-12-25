import { useEffect, useRef } from 'react';
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent, ScrollView } from 'react-native';
import { clampScroll, keepPlaceAnchor, type RowBox } from '@/lib/modelSheetLayout';

// Keeps a person's place in the sheet's list when its rows change height, and
// brings a part that opened under the edge into view. The rows report where they
// are; a move asked for at a press waits for the layout that press causes, then
// scrolls once, from the numbers of that one layout.
export function useSheetScroll() {
  const ref = useRef<ScrollView>(null);
  const rows = useRef(new Map<string, RowBox>());
  const at = useRef({ offset: 0, viewport: 0, content: 0 });
  const waiting = useRef<(() => void) | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const forget = () => {
    waiting.current = null;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => forget, []);

  // Every view a commit moved reports in the same go, in no promised order: the move runs after the last of them.
  const settled = () => {
    if (!waiting.current || timer.current) return;
    timer.current = setTimeout(() => {
      const run = waiting.current;
      forget();
      run?.();
    }, 0);
  };
  const scrollTo = (y: number, animated: boolean) => {
    // iOS takes an offset past the end as it is and shows the gap.
    const to = clampScroll(y, at.current.content, at.current.viewport);
    at.current.offset = to;
    ref.current?.scrollTo({ y: to, animated });
  };

  return {
    /** Call as the rows are about to change height; `keys` are the rows drawn both before and after, top to bottom. */
    keepPlace: (keys: string[]) => {
      forget();
      const offset = clampScroll(at.current.offset, at.current.content, at.current.viewport);
      const anchor = keepPlaceAnchor(keys, rows.current, offset);
      if (!anchor) return;
      waiting.current = () => {
        const row = rows.current.get(anchor.key);
        if (row) scrollTo(row.y - anchor.above, false);
      };
    },
    /** Scrolls `key` towards the top, so what sits under it shows. `opening`: the press is about to add those rows. */
    reveal: (key: string, opening: boolean) => {
      forget();
      const run = () => {
        const row = rows.current.get(key);
        if (row) scrollTo(row.y, true);
      };
      if (opening) waiting.current = run;
      else run();
    },
    /** The sheet closed: its list starts at the top the next time. */
    reset: () => {
      forget();
      at.current.offset = 0;
    },
    onRow: (key: string) => (e: LayoutChangeEvent) => {
      const { y, height } = e.nativeEvent.layout;
      rows.current.set(key, { y, height });
      settled();
    },
    onContent: (e: LayoutChangeEvent) => {
      at.current.content = e.nativeEvent.layout.height;
      settled();
    },
    scrollProps: {
      ref,
      scrollEventThrottle: 16,
      onScroll: (e: NativeSyntheticEvent<NativeScrollEvent>) => { at.current.offset = e.nativeEvent.contentOffset.y; },
      // A finger on the list wins over a move still waiting.
      onScrollBeginDrag: forget,
      onLayout: (e: LayoutChangeEvent) => {
        at.current.viewport = e.nativeEvent.layout.height;
        settled();
      },
    },
  };
}
