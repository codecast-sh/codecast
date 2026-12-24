// What the daemon remembers about plan mode between runs: which sessions
// saved a plan, the plan each one belongs to, the tasks it made, and, for each
// conversation, which versions of its plan it already sent (versions.ts).
// One file, `plan-mode-cache.json`, written in place.

import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "../config/configDir.js";

/** What a conversation's plan has been through. Hashes are of the plan text. */
export interface PlanVersionState {
  /** The version the server holds now. */
  last?: string;
  /** Every version this conversation met, newest last (bounded). A fork's copies of it are not its own. */
  hashes: string[];
  /** Blocks already handled, newest last (bounded): a transcript read again does not send them again. */
  occ: string[];
  /** The plan's short id, kept from the save that made it (an update answers without one). */
  short?: string;
  /** Set when the occurrences of earlier versions are not known (a backfill saved them). */
  occUnknown?: boolean;
  /** A save that failed and will be tried again; the newest version only. */
  pending?: PendingPlan;
}

export interface PendingPlan {
  sessionId: string;
  plan: string;
  hash: string;
  projectPath?: string;
  attempts: number;
  notBefore: number;
}

/** Sessions whose plan an older CLI (or the Plan subagent path) saved; they have no versions of their own. */
export const planModeSynced = new Set<string>();
/** sessionId -> plan short id. */
export const planModePlanMap = new Map<string, string>();
/** sessionId -> (localTaskId -> task short id). */
export const planModeTaskMap = new Map<string, Map<string, string>>();
/** conversationId -> its plan's versions. */
export const planModeVersions = new Map<string, PlanVersionState>();

const PLAN_MODE_CACHE_FILE = path.join(defaultConfigDir(), "plan-mode-cache.json");

/** Read the cache file into the maps (at start, and in tests that stand for a restart). */
export function loadPlanModeCache(): void {
  planModeSynced.clear();
  planModePlanMap.clear();
  planModeTaskMap.clear();
  planModeVersions.clear();
  try {
    if (!fs.existsSync(PLAN_MODE_CACHE_FILE)) return;
    const data = JSON.parse(fs.readFileSync(PLAN_MODE_CACHE_FILE, "utf-8"));
    if (data.synced) for (const s of data.synced) planModeSynced.add(s);
    if (data.plans) for (const [k, v] of Object.entries(data.plans)) planModePlanMap.set(k, v as string);
    if (data.tasks) {
      for (const [sessionId, taskObj] of Object.entries(data.tasks)) {
        const map = new Map<string, string>();
        for (const [localId, shortId] of Object.entries(taskObj as Record<string, string>)) {
          map.set(localId, shortId);
        }
        planModeTaskMap.set(sessionId, map);
      }
    }
    if (data.versions) for (const [k, v] of Object.entries(data.versions as Record<string, PlanVersionState>)) {
      if (v && Array.isArray(v.hashes) && Array.isArray(v.occ)) planModeVersions.set(k, v);
    }
  } catch {}
}

export function savePlanModeCache(): void {
  try {
    const tasks: Record<string, Record<string, string>> = {};
    for (const [sessionId, map] of planModeTaskMap) {
      tasks[sessionId] = Object.fromEntries(map);
    }
    fs.writeFileSync(PLAN_MODE_CACHE_FILE, JSON.stringify({
      synced: [...planModeSynced],
      plans: Object.fromEntries(planModePlanMap),
      tasks,
      versions: Object.fromEntries(planModeVersions),
    }), { mode: 0o600 });
  } catch {}
}

loadPlanModeCache();
