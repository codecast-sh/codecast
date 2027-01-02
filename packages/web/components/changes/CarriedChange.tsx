"use client";
// A task whose only job was to carry a change's run (`carrier_of`), before runs could name the change themselves: a link
// that still names it leads to the change (docs/architecture/changes.md). Until the change is read, and for a reader who
// may not see it, the task stays the task.
import type { ReactNode } from "react";
import { useCodeChange, useHeldCodeChange } from "../../hooks/useCodeChanges";
import type { CodeChangeView } from "../../lib/changes/record";

export function CarriedChange({ id, fallback, children }: { id: string; fallback: ReactNode; children: (change: CodeChangeView) => ReactNode }) {
  // The task names the change by row id. Asked for by `chg-N` as soon as it is held, it is the subscription its pill has.
  const held = useHeldCodeChange(id);
  const { change } = useCodeChange(held?.short_id ?? id);
  return <>{change ? children(change) : fallback}</>;
}
