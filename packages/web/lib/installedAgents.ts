// Which agents a machine can run, from the list its heartbeat reports
// (devices.agent_clis). An older daemon reports none, and then nothing is ruled out.
import { AGENT_LAUNCH_OPTIONS, fromConvexAgentType, isHostedAgentType, type ConvexAgentType } from "@codecast/shared/contracts";

export type AgentMachine = { agent_clis?: string[] } | null | undefined;

/** The machine said which agents it has, and this one is not among them. False while nothing is known. */
export function lacksAgent(device: AgentMachine, agentType: string | null | undefined): boolean {
  if (!device?.agent_clis || isHostedAgentType(agentType)) return false;
  return !device.agent_clis.includes(fromConvexAgentType(agentType));
}

/** The agent to carry a session on with there: Claude, else the first one the machine says it has. */
export function agentToSwitchTo(device: AgentMachine, current: string | null | undefined): { type: ConvexAgentType; label: string } | null {
  const usable = AGENT_LAUNCH_OPTIONS.filter((a) => a.convexType !== (current || "claude_code") && !lacksAgent(device, a.convexType));
  const pick = usable.find((a) => a.convexType === "claude_code") ?? (device?.agent_clis ? usable[0] : undefined);
  return pick ? { type: pick.convexType, label: pick.label } : null;
}
