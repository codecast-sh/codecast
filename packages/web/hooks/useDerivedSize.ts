import { useLayoutEffect, useState, type RefObject } from "react";
import { useMountEffect } from "./useMountEffect";

/**
 * A value DERIVED from an element's size, re-rendering only when the derived
 * value changes.
 *
 * A raw ResizeObserver hook re-renders its subscriber on every pixel of a
 * drag. Most callers do not want the pixels — they want a breakpoint, a
 * column count, a layout mode — so the derive function runs inside the
 * observer and the state only moves when its answer does. `initial` supplies
 * the first-paint answer (from the window, a guess, a constant) so the right
 * shape is there before the observer's first callback. `beforePaint` measures
 * the element before the first paint instead, for a caller that has no good
 * guess and would visibly move.
 */
export function useDerivedSize<T>(
  ref: RefObject<HTMLElement | null>,
  derive: (width: number, height: number) => T,
  initial: () => T,
  beforePaint = false,
): T {
  const [value, setValue] = useState<T>(initial);
  useLayoutEffect(() => {
    if (!beforePaint || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    setValue(derive(r.width, r.height));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useMountEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = (w: number, h: number) =>
      setValue((prev) => {
        const next = derive(w, h);
        return next === prev ? prev : next;
      });
    // Measure NOW: the observer's first callback is async, and initial() was
    // a guess about an element that exists by this point.
    if (!beforePaint) {
      const r = el.getBoundingClientRect();
      apply(r.width, r.height);
    }
    const ro = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (box) apply(box.width, box.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  });
  return value;
}
