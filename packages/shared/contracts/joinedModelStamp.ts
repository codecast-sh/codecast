// Joined `<model>-<effort>` transcript stamps (for example Antigravity's
// `gemini-4-neon-xhigh`, `gemini-4-carbon-medium`, `claude-opus-5-5-high`).
// Kept out of agentClients.ts for its line cap; re-exported from contracts/index.ts.

import { AGENT_MODEL_CONFIG, findModelOption, modelAgentKey } from "./agentClients";
import { agyModelTakesEffort } from "./modelOptions";

export interface SplitJoinedModelEffort {
  /** Base model key with the joined effort suffix removed (e.g. "gemini-4-carbon"). */
  model: string;
  /** The effort level carried by the stamp (e.g. "medium"). */
  effort: string;
  /** Curated or synthesized display label for the base model (e.g. "Gemini 4 Carbon"). */
  label: string;
}

/**
 * Splits a joined `<model>-<effort>` transcript stamp into its base model key,
 * effort level, and human label, keyed by the agent's catalog and effort list.
 *
 * Returns null when the stamp is not a joined model+effort pair for this agent
 * (for example Claude ids like "claude-opus-4-8", provider/model dynamic ids,
 * or standalone ids whose suffix is part of the model name like "gpt-oss-120b-medium").
 */
export function splitJoinedModelEffort(
  agentType: string | undefined,
  model: string | undefined | null,
): SplitJoinedModelEffort | null {
  if (!model) return null;
  const agentKey = modelAgentKey(agentType);
  const cfg = AGENT_MODEL_CONFIG[agentKey];
  if (!cfg || cfg.efforts.length === 0) return null;
  for (const effort of cfg.efforts) {
    const suffix = `-${effort}`;
    if (!model.endsWith(suffix)) continue;
    const base = model.slice(0, -suffix.length);
    if (!base) continue;
    const staticHit = cfg.models.find((m) => m.key !== "default" && m.key === base);
    if (staticHit && (agentKey !== "antigravity" || agyModelTakesEffort(base))) {
      return { model: staticHit.key, effort, label: staticHit.label };
    }
    // Antigravity's bare dynamic catalog also appends effort suffixes to
    // adjustable Gemini/Claude families (`gemini-3.8-flash-high`,
    // `claude-opus-5-5-high`, etc.), while leaving standalone rows
    // (`gpt-oss-120b-medium`, `gemini-pro-orchestrator-neon`) unsplit.
    if (agentKey === "antigravity" && agyModelTakesEffort(base)) {
      const opt = findModelOption(agentType, base);
      if (opt) return { model: opt.key, effort, label: opt.label };
    }
  }
  return null;
}

/**
 * Human label for a model stamp when an agent's catalog owns it as a joined
 * `<model>-<effort>` stamp (or its base curated key on a bare-catalog agent
 * like Antigravity). Returns null when callers should keep their default id
 * formatting (Claude's "opus-4-8", opencode/pi "provider/model", unknown ids).
 */
export function formatCatalogModelLabel(
  model: string | undefined | null,
  agentType?: string,
): string | null {
  if (!model) return null;
  if (agentType) {
    const joined = splitJoinedModelEffort(agentType, model);
    if (joined) return joined.label;
    const agentKey = modelAgentKey(agentType);
    const cfg = AGENT_MODEL_CONFIG[agentKey];
    if (cfg?.dynamic === "bare") {
      const staticHit = cfg.models.find((m) => m.key !== "default" && m.key === model);
      if (staticHit) return staticHit.label;
    }
    return null;
  }
  // Without an agent hint, only recognize stamps whose base key is a curated
  // model of a non-Claude agent that records joined model+effort stamps.
  for (const [key, cfg] of Object.entries(AGENT_MODEL_CONFIG)) {
    if (!cfg || cfg.efforts.length === 0 || key === "claude") continue;
    for (const effort of cfg.efforts) {
      const suffix = `-${effort}`;
      if (!model.endsWith(suffix)) continue;
      const base = model.slice(0, -suffix.length);
      const hit = cfg.models.find((m) => m.key !== "default" && m.key === base);
      if (hit) return hit.label;
    }
  }
  return null;
}
