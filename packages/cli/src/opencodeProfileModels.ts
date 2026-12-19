// The model list each OpenCode profile reports: what `opencode models --standalone`
// prints under the profile's own environment, which is the honest list for the
// keys and logins that profile holds. It runs at most once per profile every six
// hours, one profile at a time, never while a session is live in the profile, and
// only on a machine that has profiles. A run that fails or times out keeps the last
// good list. Only model ids leave this module: the output is parsed line by line
// and every id passes the contract's rule, so no path, key or error text can ride along.
// It runs in an empty folder of the profile.

import * as fs from "fs";
import * as path from "path";
import {
  MAX_OPENCODE_MODELS_PER_PROFILE,
  isOpencodeModelId,
  isOpencodeProfileId,
} from "@codecast/shared/contracts/opencodeProfile";
import { parseOpencodeModels } from "./modelInventory.js";
import { opencodeProfileDirs, opencodeProfileEnv } from "./opencodeProfileEnv.js";

/** A profile's list is refreshed this often after a run that worked. */
export const MODELS_REFRESH_MS = 6 * 60 * 60 * 1000;
/** After a run that failed, or while OpenCode is not v2, the next try waits this long. */
export const MODELS_RETRY_MS = 30 * 60 * 1000;
export const MODELS_TIMEOUT_MS = 30_000;
/** More output than this is a failed run: a model list is a few thousand characters. */
export const MODELS_MAX_OUTPUT_BYTES = 1024 * 1024;

type State = { models: string[]; nextAt: number };
// Per profile id: the last good list (empty until a run worked) and when it may run again.
const states = new Map<string, State>();
let running = false;
// While OpenCode is not v2 (or not installed), nothing runs until then.
let blockedUntil = 0;

/** The ids in `opencode models` output: valid, once each, sorted, at most the per-profile cap. */
export function parseProfileModels(stdout: string): string[] {
  return [...new Set(parseOpencodeModels(stdout).filter(isOpencodeModelId))].sort().slice(0, MAX_OPENCODE_MODELS_PER_PROFILE);
}

/** The last good list a run produced for a profile, or null when none has (the profile then reports its config's models). */
export const opencodeProfileRunModels = (id: string): string[] | null => {
  const models = states.get(id)?.models;
  return models && models.length > 0 ? models : null;
};

export type ModelsDeps = {
  now?: () => number;
  /** `live`, `not-live` or `unknown` for a profile. */
  liveness?: (id: string) => Promise<"live" | "not-live" | "unknown">;
  /** Throws when OpenCode is missing or older than v2. */
  requireV2?: (id: string) => Promise<void>;
  /** Runs `opencode models --standalone` under the profile and returns its stdout; rejects on a timeout, an exit
   *  code or output over the cap. */
  run?: (id: string) => Promise<string>;
};

/** An empty folder inside the profile for the probe to run in, made owner-only when missing. OpenCode v2 resolves a
 *  project for its cwd, and the daemon's own (`/`) may hold a project config and would be recorded in the profile's db.
 *  The profile's dir must exist: a profile removed meanwhile fails the run instead of coming back as an empty dir. */
async function probeCwd(id: string): Promise<string> {
  const dir = path.join(opencodeProfileDirs(id).dir, "probe-cwd");
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  fs.chmodSync(dir, 0o700);
  return dir;
}

async function runModels(id: string): Promise<string> {
  const { agentSpawnPath } = await import("./agentSpawnPath.js");
  const { launchBinary } = await import("./launchCommand.js");
  const { execFileAsync, whichBin } = await import("./proc.js");
  const env = { ...opencodeProfileEnv(id), PATH: agentSpawnPath() };
  const bin = whichBin(launchBinary("opencode"), env.PATH);
  if (!bin) throw new Error("opencode not found");
  const cwd = await probeCwd(id);
  const { stdout } = await execFileAsync(bin, ["models", "--standalone"], {
    env,
    cwd,
    encoding: "utf8",
    timeout: MODELS_TIMEOUT_MS,
    maxBuffer: MODELS_MAX_OUTPUT_BYTES,
  });
  return stdout;
}

/** One pass over `ids`, in order and one profile at a time. A profile is skipped when it is not due, when a session
 *  may be live in it (`unknown` counts as live, so nothing starts a second OpenCode on a login in use; it is tried
 *  again on the next pass), and while OpenCode is not v2. Returns true when some profile's list changed.
 *  Never throws. A second call while a pass runs does nothing. */
export async function refreshOpencodeProfileModels(ids: string[], deps: ModelsDeps = {}): Promise<boolean> {
  const now = deps.now ?? Date.now;
  for (const id of states.keys()) if (!ids.includes(id)) states.delete(id);
  if (running || ids.length === 0 || now() < blockedUntil) return false;
  running = true;
  let changed = false;
  try {
    for (const id of ids) {
      if (!isOpencodeProfileId(id) || now() < (states.get(id)?.nextAt ?? 0)) continue;
      const live = await (deps.liveness ?? (async (pid) => (await import("./opencodeProfileCli.js")).profileLiveness(pid)))(id);
      if (live !== "not-live") continue;
      try {
        await (deps.requireV2 ?? (async (pid) => (await import("./opencodeProfileLaunch.js")).requireOpencodeV2(pid)))(id);
      } catch {
        blockedUntil = now() + MODELS_RETRY_MS;
        break;
      }
      const state = states.get(id) ?? { models: [], nextAt: 0 };
      states.set(id, state);
      try {
        const models = parseProfileModels(await (deps.run ?? runModels)(id));
        // An empty list is not a good one: a profile that lists models keeps them until a run lists others.
        if (models.length > 0) {
          if (models.join("\n") !== state.models.join("\n")) changed = true;
          state.models = models;
        }
        state.nextAt = now() + MODELS_REFRESH_MS;
      } catch {
        state.nextAt = now() + MODELS_RETRY_MS;
      }
    }
  } finally {
    running = false;
  }
  return changed;
}

export const resetOpencodeProfileModelsForTests = (): void => {
  states.clear();
  running = false;
  blockedUntil = 0;
};
