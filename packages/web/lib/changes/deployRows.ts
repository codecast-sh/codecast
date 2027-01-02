// The targets a change's Deploy stage lists (docs/architecture/changes.md CH12): the ones its reach read, and any only
// its run's Deploy step names. Pure, with relative imports only.
import type { TargetReach } from "@codecast/shared/contracts/deployReach";
import type { SessionTarget } from "../../hooks/useSessionTargets";
import type { CodeChangeView } from "./record";

const REACH_OF = { waiting: "waiting", deploying: "going_out", live: "live", failed: "failed" } as const;
/** A target only its run's Deploy step names, as the reach would hold it. */
const asReach = (t: SessionTarget): TargetReach => ({ target: t.name, ...(t.row?.label ? { label: t.row.label } : {}), state: REACH_OF[t.state], deploy: null, now: null }) as TargetReach;

/** Every target there is a row for. */
export const deployRows = (change: CodeChangeView, held: ReadonlyArray<SessionTarget>): TargetReach[] => {
  const read = change.reach?.targets ?? [];
  return [...read, ...held.filter((h) => !read.some((x) => x.target === h.name)).map(asReach)];
};
