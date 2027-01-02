// Why no line machine takes a run now, in the words its queue, its refusal and its wait all say.
import { agentDisplayName } from "@codecast/shared/contracts";
import type { MachineOut, PoolGap } from "./linePlacement";
import { placeName } from "./runDevicePlace";

/** What a gap keeps from starting: `what` is the run or flow it names. */
export function poolGapWords(pool: Exclude<PoolGap, { gap: "no_repository" }>, what: string): string {
  if (pool.gap === "no_machines") return `no machine offers ${pool.origin} for line runs`;
  return `no line machine can run ${what} now: ${pool.out.map(outWords).join(", ")}`;
}

// A held machine is named as held too: signing in there, or bringing it back, does not make it take runs.
export const outWords = ({ device, missing, no_push }: MachineOut) => `${placeName(device)} ${device.line_hold ? "is held by an operator and " : ""}${missing ? `has no ${agentDisplayName(missing.agent)} sign-in (\`${missing.login}\` there)` : no_push ? "cannot push to the repository" : "is offline"}`;
