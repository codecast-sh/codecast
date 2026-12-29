import { useState } from "react";

import { useMountEffect } from "./useMountEffect";
/** Below this width the stage renders one pane only — a split layout stays
 *  stored for a wider window, and drops onto the stage are inert. Matches the
 *  gate in lib/stage.openBeside. */
export const NARROW_STAGE_MAX_WIDTH = 900;

/** Whether the stage renders one pane only right now, for a reader outside React. */
export const isNarrowStage = (): boolean => typeof window !== "undefined" && window.innerWidth < NARROW_STAGE_MAX_WIDTH;

export function useNarrowStage(): boolean {
  const [narrow, setNarrow] = useState(isNarrowStage);
  useMountEffect(() => {
    const mq = window.matchMedia?.(`(max-width: ${NARROW_STAGE_MAX_WIDTH - 1}px)`);
    if (!mq) return;
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  });
  return narrow;
}
