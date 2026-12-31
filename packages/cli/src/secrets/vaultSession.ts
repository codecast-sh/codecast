import { findAgentAncestor, sessionIdInArgs } from "../processTable.js";
import { sessionIdFromEnv } from "../sessionIdentity.js";

/**
 * The session a Vault call names: the one in this process's environment, else
 * the one in the command line of the agent it runs under, else none.
 */
export function vaultSession(env: NodeJS.ProcessEnv = process.env, agent: () => { args: string } | null = findAgentAncestor): string | null {
  return sessionIdFromEnv(env) ?? sessionIdInArgs(agent()?.args ?? "");
}
