import { isHostedAgentType } from "./agentClients";
import { cloudAgentProviderOfSession } from "./cloudAgents";

/** Whether a session's agent can run `cast`, which is how it talks in a clean chat (`cast say`): not a hosted assistant, nor an agent on its provider's own cloud. */
export function agentRunsCast(session: { agent_type?: string | null; session_id?: string | null }): boolean {
  return !isHostedAgentType(session.agent_type) && !cloudAgentProviderOfSession(session.agent_type, session.session_id);
}
