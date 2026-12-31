// The one press that lets a held message go, for the inbox's machine line, the
// message bubble and the phone. Each fix goes through the store action its own
// menu uses, so it shows at once and reports a refusal the same way.
import type { HoldFix } from "@codecast/shared/contracts";
import { tActive } from "@codecast/shared/i18n";
import { useInboxStore } from "../store/inboxStore";
import { ghostRestartContextFor } from "../hooks/useSessionRestart";
import { agentToSwitchTo, type AgentMachine } from "./installedAgents";
import { sessionRowFor, switchSessionAgent } from "./sessionAgentActions";
import { requestSessionRestart } from "./sessionCommands";

export type HoldAction = { label: string; run: () => Promise<unknown> };

/** The press for a fix that acts on the session itself, or null when the surface offers its own (a move, opening the terminal) or none exists. */
export function holdAction(fix: HoldFix, session: { _id: string; agent_type?: string | null }, device: AgentMachine): HoldAction | null {
  if (fix === "switch_agent") {
    const next = agentToSwitchTo(device, session.agent_type);
    if (!next) return null;
    return {
      label: tActive("Switch to {agent}", { agent: next.label }),
      run: () => switchSessionAgent(sessionRowFor(session._id, session.agent_type ?? undefined), next.type),
    };
  }
  if (fix === "restart") {
    return { label: tActive("Restart"), run: () => requestSessionRestart(session._id, ghostRestartContextFor(session._id)) };
  }
  if (fix === "machine") {
    return { label: tActive("Machines"), run: async () => useInboxStore.getState().openSettingsModal("devices") };
  }
  return null;
}
