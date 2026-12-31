// What the trigger form can judge before it closes: the shared rule (`triggerRefusalOf`) over what the form is about to
// save, worded for a person. A copy is judged with the definition it runs as, when this window holds it. An edit's is the
// server's to judge, and the form shows that reason when it comes (see the awaited save in page.tsx).
import { TRIGGER_CLIENT_SUPPORT, TRIGGER_PROFILE_FIELD, type TriggerDefinitionLimits, type TriggerPins, triggerClientOf, triggerProfileKindOf, triggerRefusalOf } from "@codecast/shared/contracts/triggerAgent";
import type { TriggerRunValues } from "./triggerFormFields";

export interface TriggerPin { cc_account?: string; claude_profile?: string; codex_profile?: string; opencode_profile?: string }
/** Every field a pin lives in. The picker sets an account and a Claude provider profile for a Claude run and an OpenCode
 *  or Codex profile for a run of that agent, and carries the others untouched: a profile of another agent that a row still
 *  holds is shown, kept through an edit of anything else, and comes off only when the person picks something else. */
const PIN_KEYS = ["cc_account", "claude_profile", "codex_profile", "opencode_profile"] as const;

/** The pin a stored or copied trigger carries, as the form shows it. Names reach only the trigger's owner. */
export function pinOf(t: TriggerPins | undefined): TriggerPin {
  return Object.fromEntries(PIN_KEYS.filter((k) => t?.[k]).map((k) => [k, t![k]]));
}

/** The part of a pin the agent can take: a Claude run takes an account or a Claude provider profile, a Codex or an
 *  OpenCode run its own profile, and no other agent any. The server refuses a pin of another agent, so a change of agent drops the rest. */
export function pinForAgent(agent: string, pin: TriggerPin): TriggerPin {
  const client = triggerClientOf(agent);
  const kind = triggerProfileKindOf(client);
  const field = kind && TRIGGER_PROFILE_FIELD[kind];
  return {
    ...(client && TRIGGER_CLIENT_SUPPORT[client].account && pin.cc_account ? { cc_account: pin.cc_account } : {}),
    ...(field && pin[field] ? { [field]: pin[field] } : {}),
  };
}

export const samePin = (a: TriggerPin, b: TriggerPin): boolean => PIN_KEYS.every((k) => a[k] === b[k]);

/** What an edit sends of the pin: each name that changed, "" for one that comes off. */
export function pinEdit(before: TriggerPin, after: TriggerPin): Partial<Record<keyof TriggerPin, string>> {
  const out: Partial<Record<keyof TriggerPin, string>> = {};
  for (const k of PIN_KEYS) if (before[k] !== after[k]) out[k] = after[k] ?? "";
  return out;
}

/** Why what the form holds cannot run, in plain words, or null. An edit that touches none of agent, mode or pin is
 *  not judged (the server does the same: a row that was fine stays editable), and an edit that leaves the agent and mode
 *  alone is the existing trigger the shared rule keeps its one old read-only codex for. */
export function formRefusal(
  init: TriggerRunValues,
  now: Pick<TriggerRunValues, "agent" | "mode">,
  pin: { before: TriggerPin; after: TriggerPin },
  opts: { isEdit: boolean; storedAgent?: string | null; definition?: TriggerDefinitionLimits },
): string | null {
  const agentMoved = now.agent !== init.agent;
  const modeMoved = now.mode !== init.mode;
  const pinMoved = !samePin(pin.before, pin.after);
  if (opts.isEdit && !agentMoved && !modeMoved && !pinMoved) return null;
  return triggerRefusalOf({ agent_type: now.agent, mode: now.mode, ...pin.after, existing: opts.isEdit && !agentMoved && !modeMoved, storedAgent: opts.storedAgent, definition: opts.isEdit ? undefined : opts.definition })?.plain ?? null;
}

/** What a definition holds its runs to, in a word or two each. */
export function definitionLimits(def: TriggerDefinitionLimits | undefined): string[] {
  return [
    ...(def?.mode === "propose" ? ["read-only"] : []),
    ...(def?.tools?.length ? [`tools: ${def.tools.join(", ")}`] : []),
    ...(def?.disallowed_tools?.length ? [`without: ${def.disallowed_tools.join(", ")}`] : []),
  ];
}

/** Whether the read-only choice is offered: a client with no fence cannot hold it, so it is offered only to a run that
 *  already is read-only (to turn off, or the old codex row that keeps going). */
export function readOnlyOffered(agent: string, mode: string): boolean {
  const client = triggerClientOf(agent);
  return mode === "propose" || (client !== null && TRIGGER_CLIENT_SUPPORT[client].readOnlyFence);
}
