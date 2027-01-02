// What the web decides about a temporary session before it draws anything, kept free of React so each rule tests directly.
import { isHostedAgentType } from "@codecast/shared/contracts";
import { isPrivateForTemporary } from "@codecast/shared/contracts/temporarySessions";
import { isConvexId } from "../../lib/entityLinks";

export type TemporaryCandidate = { parent_conversation_id?: unknown; is_subagent?: boolean; is_private?: boolean; team_visibility?: string | null; team_id?: unknown };

/** Whether the menu offers Make temporary: the person's own real session, not a subagent, not one that is already temporary, and one the
 *  team cannot read (the server refuses the rest; a link-shared one is left to that refusal). */
export function offersMakeTemporary(id: string, hasRow: boolean, mine: boolean, session: TemporaryCandidate): boolean {
  return mine && !hasRow && isConvexId(id) && !session.parent_conversation_id && !session.is_subagent && isPrivateForTemporary(session);
}

/** Whether Delete now's review says the agent must be stopped: only for one running on the person's machine. A hosted agent runs in
 *  codecast's backend, which the delete stops itself. */
export function agentMustStop(agentType: string | null | undefined, running: boolean): boolean {
  return running && !isHostedAgentType(agentType);
}
