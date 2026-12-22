"use client";

// Live model options for dynamic clients (opencode, pi, and antigravity's `agy models`). Each device heartbeats
// the `provider/model` ids its installed clients can actually launch (devices
// row, model_inventory); this hook turns that into picker data: a curated
// featured head plus the full searchable id list. Non-dynamic clients (and
// devices that haven't reported yet) fall back to the static contract options,
// so the pickers never go blank.

import { useMemo } from "react";
import { useInboxStore } from "../store/inboxStore";
import { useSyncDevices } from "./useSyncDevices";
import { useModelPreference } from "./useModelPreferences";
import {
  AGENT_MODEL_CONFIG,
  modelAgentKey,
  type ModelOption,
} from "@codecast/shared/contracts";
import { applyModelPreference } from "@codecast/shared/contracts/modelPreferences";
import { featuredModelsFor } from "@codecast/shared/contracts/modelRail";

export interface DynamicModelData {
  dynamic: boolean;
  /** Curated head: live-featured when a device reported, static fallback else. */
  featured: ModelOption[];
  /** Full launchable id list (empty until a device reports). */
  all: string[];
  /** Whether `featured` came from a reported inventory rather than the static fallback. */
  fromInventory: boolean;
}

export function useDynamicModels(
  agentType: string | undefined,
  ownerDeviceId?: string | null,
  /** Given, the head is the person's own arrangement (users.model_preferences), and these keys stay on it even
   *  when hidden (the session's model, the pinned default). Left out, the head is the catalog's, for a caller
   *  that is not the model picker (the command palette, an agent definition). */
  keep?: readonly string[],
): DynamicModelData {
  const agentKey = modelAgentKey(agentType);
  const cfg = AGENT_MODEL_CONFIG[agentKey];
  const dynamic = !!cfg?.dynamic;
  // Store-fed roster (hooks/useSyncDevices); the feeder only mounts while a
  // dynamic picker is open. Convex dedupes the subscription against other
  // listDevices subscribers (DeviceBadge).
  useSyncDevices(dynamic);
  const roster = useInboxStore((s) => s.machineRoster);
  const devices = dynamic ? roster : undefined;
  const own = useModelPreference(agentType).pref;
  const pref = keep ? own : undefined;
  const keepSig = (keep ?? []).join("\n");

  return useMemo(() => {
    const keepKeys = keepSig ? keepSig.split("\n") : [];
    const staticFeatured = applyModelPreference((cfg?.models ?? []).filter((m) => m.key !== "default"), pref, keepKeys).listed;
    const empty = { featured: staticFeatured, all: [] as string[], fromInventory: false };
    if (!devices) return { dynamic, ...empty };
    const rows = (devices as any[]).filter((d) => d.model_inventory?.clients?.[agentKey]?.length);
    // The session's bound device is the truth for what its launch can use;
    // before routing is known, the union across reporting devices.
    const bound = ownerDeviceId ? rows.filter((d) => d.device_id === ownerDeviceId) : [];
    const source = bound.length > 0 ? bound : rows;
    const all = [...new Set(source.flatMap((d) => d.model_inventory.clients[agentKey] as string[]))];
    // A bare catalog (agy) keeps its listing's order, best first.
    if (cfg?.dynamic !== "bare") all.sort();
    const featured = featuredModelsFor(agentType, all, pref, keepKeys);
    // The static head stands in only when the inventory itself names no
    // featured model; a person who hid every one of them gets an empty head.
    const anyFeatured = (pref ? featuredModelsFor(agentType, all) : featured).length > 0;
    return { dynamic, featured: anyFeatured ? featured : staticFeatured, all, fromInventory: anyFeatured };
  }, [cfg, dynamic, devices, ownerDeviceId, agentKey, pref, keepSig]);
}
