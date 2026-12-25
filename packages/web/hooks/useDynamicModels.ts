"use client";

// Live model inventory for dynamic clients (opencode, pi, and antigravity's `agy models`). Each device heartbeats
// the `provider/model` ids its installed clients can actually launch (devices
// row, model_inventory); this hook resolves the ids the session's machine can
// launch (modelInventoryIds) and the curated head without a person's
// preferences, for a caller that is not the model picker. The picker itself
// asks modelRail (shared/contracts/modelRail) for its list, preferences
// included, so the web and the phone decide it in one place.

import { useMemo } from "react";
import { useInboxStore } from "../store/inboxStore";
import { useSyncDevices } from "./useSyncDevices";
import {
  AGENT_MODEL_CONFIG,
  modelAgentKey,
  type ModelOption,
} from "@codecast/shared/contracts";
import { modelInventoryIds, modelRail } from "@codecast/shared/contracts/modelRail";

export interface DynamicModelData {
  dynamic: boolean;
  /** Curated head: live-featured when a device reported, the catalog's else. */
  featured: ModelOption[];
  /** Full launchable id list (empty until a device reports). */
  all: string[];
}

export function useDynamicModels(
  agentType: string | undefined,
  ownerDeviceId?: string | null,
): DynamicModelData {
  const agentKey = modelAgentKey(agentType);
  const dynamic = !!AGENT_MODEL_CONFIG[agentKey]?.dynamic;
  // Store-fed roster (hooks/useSyncDevices); the feeder only mounts while a
  // dynamic picker is open. Convex dedupes the subscription against other
  // listDevices subscribers (DeviceBadge).
  useSyncDevices(dynamic);
  const roster = useInboxStore((s) => s.machineRoster);

  return useMemo(() => {
    const all = modelInventoryIds(dynamic ? (roster as any[]) : undefined, agentType, ownerDeviceId);
    const rail = modelRail({ agentType, launch: true, inventory: all });
    return { dynamic, featured: (rail?.models ?? []).filter((m) => m.key !== "default"), all };
  }, [dynamic, roster, agentType, ownerDeviceId]);
}
