// What the app offers and says about agents a machine lacks (shared lacksAgent).
import { AGENT_LAUNCH_OPTIONS, agentDisplayName, deviceDisplayName, lacksAgent, type AgentMachine, type ConvexAgentType, type DeviceNameSource } from "@codecast/shared/contracts";
import { tActive } from "@codecast/shared/i18n";

export { lacksAgent, type AgentMachine };

/** Why a new session cannot start with this agent on this machine, or null. */
export function missingAgentReason(device: (AgentMachine & DeviceNameSource) | null | undefined, agentType: string | null | undefined): string | null {
  if (!device || !lacksAgent(device, agentType)) return null;
  return tActive("{agent} isn't installed on {machine}. Pick another agent or machine", { agent: agentDisplayName(agentType), machine: deviceDisplayName(device) });
}

/** The agent to carry a session on with there: Claude, else the first one the machine says it has. */
export function agentToSwitchTo(device: AgentMachine, current: string | null | undefined): { type: ConvexAgentType; label: string } | null {
  const usable = AGENT_LAUNCH_OPTIONS.filter((a) => a.convexType !== (current || "claude_code") && !lacksAgent(device, a.convexType));
  const pick = usable.find((a) => a.convexType === "claude_code") ?? (device?.agent_clis ? usable[0] : undefined);
  return pick ? { type: pick.convexType, label: pick.label } : null;
}
