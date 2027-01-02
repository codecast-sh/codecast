import { isHostedAgentType } from "./agentClients";
import { cloudAgentProviderOfSession } from "./cloudAgents";
import { formatSessionMessage } from "./machineMessages";

/** Whether a session's agent can run `cast`, which is how it talks in a clean chat (`cast say`): not a hosted assistant, nor an agent on its provider's own cloud. */
export function agentRunsCast(session: { agent_type?: string | null; session_id?: string | null }): boolean {
  return !isHostedAgentType(session.agent_type) && !cloudAgentProviderOfSession(session.agent_type, session.session_id);
}

/**
 * How an agent talks to the person reading its thread as a clean chat: their
 * messages and what it said with `cast say`, with everything else it writes out
 * of view. The one account of it, in a standing agent's opening
 * (convex lib/anchorBootstrap) and in an ordinary session's note below.
 */
export const SAY_GUIDANCE =
  "Talk to people here with `cast say`, in markdown (`cast say -` for more than a line); nothing else you write reaches them. When someone asks you for something, answer before you go to work on it: what you will do and who will do it. When done, say what came of it, once and whole: what you found, what you did, what you need, and any page to see. If nothing is for them, stay quiet.";

/** The same for an ordinary session, which has talked in its replies until its person turned clean chat on. */
export const SESSION_SAY_GUIDANCE =
  `Your person reads this session as a chat, without your ordinary replies, the last message of a turn included. ${SAY_GUIDANCE} A question you ask with \`cast decide\` reaches them as its own card.`;

/** What a session is told when its person turns clean chat off. */
export const SESSION_REPLY_GUIDANCE =
  "Your person now reads this session's whole transcript. Talk to them in your ordinary replies, without `cast say`.";

/** The note a session gets with its next message once its person has turned clean chat on or off, from codecast itself (`sender`). */
export const cleanChatNote = (on: boolean, sender: string): string =>
  formatSessionMessage("unknown", on ? SESSION_SAY_GUIDANCE : SESSION_REPLY_GUIDANCE, { name: sender, intent: "inform" });

/** What a fork keeps of its source's clean chat: a fork of your own session reads as that one does, and a fork of someone else's does not take on a view its owner never chose. */
export function cleanChatCarry(source: { user_id: unknown; clean_chat?: boolean }, forkerId: unknown): { clean_chat?: boolean } {
  return source.clean_chat && String(source.user_id) === String(forkerId) ? { clean_chat: true } : {};
}
