// The model/effort rails a picker lists, with a person's model preferences
// (users.model_preferences) applied by the one function every picker shares
// (applyModelPreference). Imported by its own path, never from the contracts
// index or agentClients: only the apps draw a picker, and the daemon, which
// loads that index at boot, must not carry it.

import { AGENT_MODEL_CONFIG, dynamicShape, listedModels, modelAgentKey, type AgentModelConfig } from "./agentClients";
import { dynamicModelOption, featuredModelOptions, isDynamicKeyOfShape, type DynamicKeyShape, type ModelOption } from "./modelOptions";
import { applyModelPreference, type ClientModelPreference } from "./modelPreferences";

/** A rail's models as one person arranged them. `hidden` are the models they
 *  hid: a picker keeps them reachable (search, a control to show one again).
 *  `keep` are keys that stay listed whatever the preference says: the model
 *  the session is on and the pinned default. */
export interface ModelRail { models: ModelOption[]; hidden: ModelOption[]; efforts: string[] }

/** The launch-time model/effort rail for a blank session: effort gains the
 *  "default" stop (= omit the flag, the agent's saved default wins). One
 *  definition for the web menu, the mobile switcher chip, and the mobile
 *  new-session sheet; a live session's is liveRailOptions. */
export function launchRailOptions(cfg: AgentModelConfig, pref?: ClientModelPreference | null, keep?: readonly string[]): ModelRail {
  const { listed, hidden } = applyModelPreference(listedModels(cfg), pref, keep);
  return { models: listed, hidden, efforts: ["default", ...cfg.efforts] };
}

/** The model/effort rail for a live session (mid-session switching): no "default" effort stop. The web menu and the mobile chip. */
export function liveRailOptions(cfg: AgentModelConfig, pref?: ClientModelPreference | null, keep?: readonly string[]): ModelRail {
  const { listed, hidden } = applyModelPreference(listedModels(cfg), pref, keep);
  return { models: listed, hidden, efforts: [...cfg.efforts] };
}

/** The featured head of a dynamic client's picker from a device inventory, as
 *  the person arranged it (`pref`: modelPreferences.ts; `keep`: keys that stay). */
export function featuredModelsFor(agentType: string | undefined, inventory: string[], pref?: ClientModelPreference | null, keep?: readonly string[]): ModelOption[] {
  const cfg = AGENT_MODEL_CONFIG[modelAgentKey(agentType)];
  const shape = dynamicShape(cfg);
  return shape ? featuredWithPreference(featuredModelOptions(inventory, shape, cfg?.models ?? []), inventory, shape, cfg?.models ?? [], pref, keep) : [];
}

/** A dynamic client's featured head with a person's preferences on it: a
 *  starred model that the device can run joins the head (the inventory is the
 *  truth for what exists, so a starred model it no longer lists shows nothing),
 *  and a hidden one leaves it, unless it is one of `keep`. */
function featuredWithPreference(
  featured: ModelOption[],
  inventory: readonly string[],
  shape: DynamicKeyShape,
  curated: readonly ModelOption[],
  pref?: ClientModelPreference | null,
  keep: readonly string[] = [],
): ModelOption[] {
  if (!pref) return featured;
  const have = new Set(featured.map((m) => m.key));
  const hidden = new Set(pref.hidden ?? []);
  const extra = new Set([...(pref.starred ?? []), ...keep.filter((k) => hidden.has(k))]);
  const joined = inventory
    .filter((id) => extra.has(id) && !have.has(id) && isDynamicKeyOfShape(id, shape))
    .map((id) => curated.find((m) => m.key === id) ?? dynamicModelOption(id));
  return applyModelPreference([...featured, ...joined], pref, keep).listed;
}

/** The models a person hid that a dynamic client's inventory still lists and
 *  that no list shows: what a picker offers under "hidden" and finds by search. */
export function hiddenInventoryModels(
  inventory: readonly string[],
  listed: readonly { key: string }[],
  curated: readonly ModelOption[],
  pref?: ClientModelPreference | null,
): ModelOption[] {
  const have = new Set(listed.map((m) => m.key));
  return (pref?.hidden ?? [])
    .filter((id) => inventory.includes(id) && !have.has(id))
    .map((id) => curated.find((m) => m.key === id) ?? dynamicModelOption(id));
}
