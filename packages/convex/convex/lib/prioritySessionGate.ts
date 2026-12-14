// The one rollout check for priority sessions (design doc pl-1202): the
// priority's OWNER has the `priority_sessions` experiment and priorities are on
// in its workspace. Leaf, no function definitions, so lib/priorityLinks and
// the readers import it freely. Rolling out to everyone with Priorities is
// deleting the experiment check here.

import type { Doc } from "../_generated/dataModel";
import { PRIORITY_SESSIONS_EXPERIMENT } from "@codecast/shared/contracts/priorities";
import { hasExperiment } from "./experiments";
import { prioritiesOn } from "./priorityPassSchedule";

/** The owner is in the rollout: priorities on in the priority's workspace, and the experiment on for them. */
export async function prioritySessionsOn(ctx: { db: any }, p: Pick<Doc<"priorities">, "user_id" | "workspace">): Promise<boolean> {
  return (await hasExperiment(ctx, p.user_id, PRIORITY_SESSIONS_EXPERIMENT)) && (await prioritiesOn(ctx, p.workspace));
}

/** Its session judges its done: an owner in the rollout, and it has its session. The path then only counts (shared pathStatus `sessionRun`). */
export async function sessionRun(ctx: { db: any }, p: Pick<Doc<"priorities">, "user_id" | "workspace" | "session_id">): Promise<boolean> {
  return !!p.session_id && (await prioritySessionsOn(ctx, p));
}
