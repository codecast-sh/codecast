import { useCallback, useRef } from "react";
import { useTitlebarHead } from "./useTitlebarHead";
import { useSqueezeToFit } from "./useSqueezeToFit";

/** The inbox rail's header row: the titlebar's head, and a row that sheds as it
 *  narrows rather than overlap (globals.css, `data-squeeze`): first Group and
 *  Sort drop their values to icons, then Filter drops its terms to icon + ×. */
export function useRailHead() {
  const titlebar = useTitlebarHead<HTMLDivElement>();
  const row = useRef<HTMLDivElement | null>(null);
  useSqueezeToFit(row, 2, undefined, 0);
  return useCallback((el: HTMLDivElement | null) => {
    row.current = el;
    titlebar(el);
  }, [titlebar]);
}
