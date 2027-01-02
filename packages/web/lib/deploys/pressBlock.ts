// Why a waiting target's deploy is not pressed from beside a change. Pure.
import type { TargetState } from "../ship/journey";
import { targetNow, type DeployTargetRow, type TeamDeployRow } from "./targets";

/**
 * `settled`: it waits on nothing. `unread`: its target is not held here, or its queue is being read. `push`: its own
 * push sends it. `rights`: the viewer may not. `ci`: what a deploy would send has red CI. `open`: a deploy is on its way.
 */
export type DeployBlock = "settled" | "unread" | "push" | "rights" | "ci" | "open";

export function deployBlock(state: TargetState["state"], row: DeployTargetRow | null, deploys: ReadonlyArray<TeamDeployRow>): DeployBlock | null {
  if (state !== "waiting") return "settled";
  if (!row) return "unread";
  if (row.runs !== "here") return "push";
  if (!row.can_deploy) return "rights";
  if (row.queue.head_ci === "failed") return "ci";
  if (row.queue.reading) return "unread";
  return targetNow(row, deploys).open ? "open" : null;
}
