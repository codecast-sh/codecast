// Which model a launch carries, and whether somebody chose it. A row's `model`
// is a pick, the agent's own report, or the person's synced default
// (users.default_models) that a launch stamped. Only the last is marked on the
// commands that carry it: the daemon alone knows its Codex provider, and a
// default may name a model that provider lacks (cli codexDefaultModel.ts).
import { findModelOption, modelAgentKey, splitJoinedModelEffort } from "@codecast/shared/contracts";

type Stamped = { model?: string; model_from_default?: string };

/** The launch option key a conversation's stamped model names ("claude-opus"
 *  → "opus"), or undefined when the stamp is no launchable option and the
 *  launch should fall back to the user's default. */
export function launchModelKeyOf(agentType: string | null | undefined, model: string | null | undefined): string | undefined {
  if (!model) return undefined;
  const agent = agentType || "claude_code";
  const agentKey = modelAgentKey(agent);
  const joined = splitJoinedModelEffort(agent, model);
  const raw = joined ? joined.model : model;
  const key = agentKey === "claude" && raw.startsWith("claude-") ? raw.slice("claude-".length) : raw;
  const opt = findModelOption(agent, key);
  return opt?.cliAlias ? opt.key : undefined;
}

/** Whether `model` (a stamp or its option key) is the row's model and got there
 *  from the person's synced default, not from a pick or the agent's own report. */
export function modelIsFromDefault(conv: Stamped, model: string | undefined): boolean {
  if (!model || !conv.model_from_default || conv.model !== conv.model_from_default) return false;
  return model === conv.model || `claude-${model}` === conv.model;
}

/** The row's model for a new row to start on: undefined when it is only the
 *  synced default, so that start fills the default in, and marks it, itself. */
export function carriedModel(conv: Stamped, fallback?: string): string | undefined {
  return modelIsFromDefault(conv, conv.model) ? undefined : conv.model ?? fallback;
}

/** A command's `model`, with its mark. An undefined mark is written out so that
 *  a named model merged over a queued default drops the default's. */
export function commandModelArgs(conv: Stamped, model: string | undefined): { model?: string; model_default?: true } {
  return model === undefined ? {} : { model, model_default: modelIsFromDefault(conv, model) ? true : undefined };
}
