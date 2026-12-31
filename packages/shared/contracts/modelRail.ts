// The model/effort rails a picker lists, with a person's model preferences
// (users.model_preferences) applied by the one function every picker shares
// (applyModelPreference). Imported by its own path, never from the contracts
// index or agentClients: only the apps draw a picker, and the daemon, which
// loads that index at boot, must not carry it.
//
// `modelRail` is what the web picker and the phone's sheets call. The Default
// row, the featured head, the catalog fallback and the hidden list are decided
// in it and nowhere else, so the two apps cannot show different lists.

import { AGENT_MODEL_CONFIG, dynamicShape, listedModels, modelAgentKey, type AgentModelConfig } from "./agentClients";
import { dynamicModelOption, featuredModelOptions, isDynamicKeyOfShape, type DynamicKeyShape, type ModelOption } from "./modelOptions";
import { applyModelPreference, type ClientModelPreference } from "./modelPreferences";

/** A rail's models as one person arranged them. `hidden` are the models they
 *  hid: a picker keeps them reachable (search, a control to show one again).
 *  `keep` are keys that stay listed whatever the preference says: the model
 *  the session is on and the pinned default. */
export interface ModelRail { models: ModelOption[]; hidden: ModelOption[]; efforts: string[] }

/** The launch-time model/effort rail for a blank session: effort gains the
 *  "default" stop (= omit the flag, the agent's saved default wins). A live
 *  session's is liveRailOptions. Both are the static catalog's rail: a
 *  picker calls modelRail, which adds a dynamic client's inventory. */
export function launchRailOptions(cfg: AgentModelConfig, pref?: ClientModelPreference | null, keep?: readonly string[]): ModelRail {
  const { listed, hidden } = applyModelPreference(listedModels(cfg), pref, keep);
  return { models: listed, hidden, efforts: ["default", ...cfg.efforts] };
}

/** The model/effort rail for a live session (mid-session switching): no "default" effort stop. */
export function liveRailOptions(cfg: AgentModelConfig, pref?: ClientModelPreference | null, keep?: readonly string[]): ModelRail {
  const { listed, hidden } = applyModelPreference(listedModels(cfg), pref, keep);
  return { models: listed, hidden, efforts: [...cfg.efforts] };
}

/** The featured head of a dynamic client's picker from a device inventory, as
 *  the person arranged it (`pref`: modelPreferences.ts; `keep`: keys that stay). */
export function featuredModelsFor(agentType: string | undefined, inventory: readonly string[], pref?: ClientModelPreference | null, keep?: readonly string[]): ModelOption[] {
  const cfg = AGENT_MODEL_CONFIG[modelAgentKey(agentType)];
  const shape = dynamicShape(cfg);
  return shape ? featuredWithPreference(featuredModelOptions([...inventory], shape, cfg?.models ?? []), inventory, shape, cfg?.models ?? [], pref, keep) : [];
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

/** The models a person hid that the inventory still holds and no list shows,
 *  each once: what a picker offers under "hidden" and finds by search. */
function hiddenInventoryModels(
  inventory: readonly string[],
  shape: DynamicKeyShape,
  listed: readonly { key: string }[],
  already: readonly { key: string }[],
  curated: readonly ModelOption[],
  pref?: ClientModelPreference | null,
): ModelOption[] {
  const have = new Set([...listed, ...already].map((m) => m.key));
  const out: ModelOption[] = [];
  for (const id of pref?.hidden ?? []) {
    if (!inventory.includes(id) || have.has(id) || !isDynamicKeyOfShape(id, shape)) continue;
    have.add(id);
    out.push(curated.find((m) => m.key === id) ?? dynamicModelOption(id));
  }
  return out;
}

/** The device rows a client's inventory is read from (the roster's shape). */
type InventoryDevice = { device_id?: string; model_inventory?: { clients?: Record<string, string[] | undefined> } | null };

/**
 * The model ids a dynamic client can launch, from the machine roster: the
 * session's own machine when it reported some (its launch is what runs), else
 * the union across every reporting machine. Empty for a static client and
 * before any machine reported. A bare catalog (`agy models`) keeps the
 * machine's own order, best first, and a `provider/model` one is sorted.
 */
export function modelInventoryIds(devices: readonly InventoryDevice[] | null | undefined, agentType: string | undefined, ownerDeviceId?: string | null): string[] {
  const agentKey = modelAgentKey(agentType);
  const cfg = AGENT_MODEL_CONFIG[agentKey];
  if (!cfg?.dynamic || !devices) return [];
  const rows = devices.filter((d) => d.model_inventory?.clients?.[agentKey]?.length);
  const bound = ownerDeviceId ? rows.filter((d) => d.device_id === ownerDeviceId) : [];
  const source = bound.length > 0 ? bound : rows;
  const all = [...new Set(source.flatMap((d) => d.model_inventory!.clients![agentKey] as string[]))];
  if (cfg.dynamic !== "bare") all.sort();
  return all;
}

export interface ModelRailInput {
  agentType: string | undefined;
  /** A blank session's launch rail (effort gains the "default" stop), else a live session's. */
  launch: boolean;
  /** The machine's model ids (modelInventoryIds), or none before one reported. Ignored for a static client. */
  inventory?: readonly string[] | null;
  /** The person's arrangement of this client (users.model_preferences). Left out, the catalog's own list. */
  pref?: ClientModelPreference | null;
  /** Keys that stay listed even when hidden: the session's model, the pinned default. */
  keep?: readonly string[];
}

/**
 * The model rail of one client, for the web picker and the phone's sheets.
 *
 * A static client lists its catalog as the person arranged it. A dynamic one
 * (opencode, pi, antigravity) lists Default and the head of its machine's
 * inventory: the featured models, plus any the person starred, minus any they
 * hid. The catalog stands in for that head only when the head is empty both
 * with the preference and without it, so a person who hid every featured model
 * gets an empty head and the hidden list, and one who starred a model the
 * featured families miss gets that model.
 *
 * `hidden` holds every hidden model the inventory or the listed catalog holds
 * and no list shows, once each.
 */
export function modelRail(input: ModelRailInput): ModelRail | null {
  const cfg = AGENT_MODEL_CONFIG[modelAgentKey(input.agentType)];
  if (!cfg) return null;
  const { pref, keep } = input;
  const efforts = input.launch ? ["default", ...cfg.efforts] : [...cfg.efforts];
  const catalog = applyModelPreference(listedModels(cfg), pref, keep);
  const shape = dynamicShape(cfg);
  if (!shape) return { models: catalog.listed, hidden: catalog.hidden, efforts };
  const ids = input.inventory ?? [];
  const head = featuredModelsFor(input.agentType, ids, pref, keep);
  if (head.length === 0 && featuredModelsFor(input.agentType, ids).length === 0) {
    return { models: catalog.listed, hidden: [...catalog.hidden, ...hiddenInventoryModels(ids, shape, catalog.listed, catalog.hidden, cfg.models, pref)], efforts };
  }
  const defaultRow = listedModels(cfg).filter((m) => m.key === "default");
  return { models: [...defaultRow, ...head], hidden: hiddenInventoryModels(ids, shape, head, [], cfg.models, pref), efforts };
}
