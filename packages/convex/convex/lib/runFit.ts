// What keeps a machine from a run whatever its room: no sign-in for an agent its flow starts, or closed for runs.
import { agentDisplayName, deviceDisplayName } from "@codecast/shared/contracts";
import { missingAgentOn } from "./linePlacement";
import { closedByOwner } from "./runChoice";

/** Why this machine is no place for the run, or null. A machine kept for its records is refused apart (lib/recordsMachine). */
export function unfitFor(device: any, o: { needs: readonly string[]; flow: string | undefined; now: number }): string | null {
  const missing = missingAgentOn(device, o.needs, o.now);
  if (missing) return `${deviceDisplayName(device)} has no ${agentDisplayName(missing.agent)} sign-in, which ${o.flow} needs (\`${missing.login}\` there)`;
  return closedByOwner(device, o.now);
}
