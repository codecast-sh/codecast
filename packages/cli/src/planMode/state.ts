// What the daemon remembers about plan mode between runs: which sessions
// saved a plan, the plan each one belongs to, the tasks it made, and, for each
// conversation, which versions of its plan it already sent (versions.ts).
// One file, `plan-mode-cache.json`, written in place.

import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "../config/configDir.js";

/** What a conversation's plan has been through on this machine. This only saves requests: the server decides what is new, shown, kept or gone (plan_versions). */
export interface PlanVersionState {
  /** The tool call ids of the ExitPlanMode blocks already handled, newest last (bounded). */
  ids: string[];
  /** The plan's short id, kept from the save that made it (an update answers without one). */
  short?: string;
  /** The doc the first save made: asked for before a later version, so a doc a person deleted or archived stays that way. */
  docId?: string;
  /** The doc was deleted or archived at the last save: the sweep leaves the conversation alone. A new version still asks, since a person can take a doc out of the archive. */
  gone?: boolean;
  /** An older CLI saved this conversation's plan and left no key to update it by: it stays as it is. */
  older?: boolean;
  /** For an older plan: its transcript's ids have been read, so a fork's copy of them is known. */
  scanned?: boolean;
  /** The newest version in the transcript never reached the server (a sweep that failed, a live version given up): the next start's sweep reads the transcript again. Holds no plan text. */
  unsaved?: boolean;
  /** The tool call id of that version: only a save of it clears the flag (an older version in another file of the conversation does not). */
  unsavedId?: string;
  /** A save that failed and will be tried again; the newest version only. */
  pending?: PendingPlan;
}

export interface PendingPlan {
  sessionId: string;
  plan: string;
  /** The tool call and when it was made: the server keeps each id once and shows the newest call. Without them the save is as an older server knew it. */
  toolUseId?: string;
  calledAt?: number;
  projectPath?: string;
  attempts: number;
  /** Refusals of the token so far: they are not tries, but they end (PLAN_AUTH_TRIES). */
  authRefusals?: number;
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
/** tool call id -> the conversation that handled it first. An id handled by another conversation is a copy of that one's history. */
export const planIdOwner = new Map<string, string>();

/** Set once the older plans have been put on their conversations (versions.ts); a restart does it again. */
export const planAdoption = { done: false };

const KEEP_IDS = 500;

/** Record a handled id on a conversation, keeping its record bounded. */
export function notePlanId(conversationId: string, st: PlanVersionState, id: string): void {
  st.ids.push(id);
  planIdOwner.set(id, conversationId);
  if (st.ids.length > KEEP_IDS) for (const old of st.ids.splice(0, st.ids.length - KEEP_IDS)) if (planIdOwner.get(old) === conversationId) planIdOwner.delete(old);
}

const PLAN_MODE_CACHE_FILE = path.join(defaultConfigDir(), "plan-mode-cache.json");

/** Read the cache file into the maps (at start, and in tests that stand for a restart). */
export function loadPlanModeCache(): void {
  planModeSynced.clear();
  planModePlanMap.clear();
  planModeTaskMap.clear();
  planModeVersions.clear();
  planIdOwner.clear();
  planAdoption.done = false;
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
      if (!v || !Array.isArray(v.ids)) continue;
      planModeVersions.set(k, v);
      for (const id of v.ids) planIdOwner.set(id, k);
    }
  } catch {}
}

export function savePlanModeCache(): void {
  try {
    const tasks: Record<string, Record<string, string>> = {};
    for (const [sessionId, map] of planModeTaskMap) {
      tasks[sessionId] = Object.fromEntries(map);
    }
    // Written beside and renamed over: a crash mid-write must not leave a cache that parses as nothing, which forgets every plan and task.
    const tmp = `${PLAN_MODE_CACHE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      synced: [...planModeSynced],
      plans: Object.fromEntries(planModePlanMap),
      tasks,
      versions: Object.fromEntries(planModeVersions),
    }), { mode: 0o600 });
    fs.renameSync(tmp, PLAN_MODE_CACHE_FILE);
  } catch {}
}

loadPlanModeCache();
