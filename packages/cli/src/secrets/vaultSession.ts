import { findAgentAncestor, sessionIdInArgs } from "../processTable.js";
import { deviceId } from "../remote/device.js";
import { sessionIdFromEnv } from "../sessionIdentity.js";
import { TRIGGER_ENV } from "@codecast/shared/contracts/triggerPrecheck";
import { VAULT_DEVICE_HEADER, VAULT_TRIGGER_HEADER } from "@codecast/shared/contracts/secrets";

/**
 * The session a Vault call names: the one in this process's environment, else
 * the one in the command line of the agent it runs under, else none.
 */
export function vaultSession(env: NodeJS.ProcessEnv = process.env, agent: () => { args: string } | null = findAgentAncestor): string | null {
  return sessionIdFromEnv(env) ?? sessionIdInArgs(agent()?.args ?? "");
}

/** The machine a Vault read comes from and, under a trigger's precheck, its trigger: what the trail shows beside the session. */
export function vaultOrigin(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const trigger = env[TRIGGER_ENV];
  return { [VAULT_DEVICE_HEADER]: deviceId(), ...(trigger ? { [VAULT_TRIGGER_HEADER]: trigger } : {}) };
}
