// The model list each OpenCode profile reports: what `opencode models --standalone`
// prints under the profile's own environment, which is the honest list for the
// keys and logins that profile holds. It runs at most once per profile every six
// hours, one profile at a time, never while a session is live in the profile, and
// only on a machine that has profiles. A run that fails or times out keeps the last
// good list. Only model ids leave this module: the output is parsed line by line
// and every id passes the contract's rule, so no path, key or error text can ride along.
// It runs in an empty folder of the profile, holds a marker in the profile's dir for as long as it runs (a launch
// waits for it, opencodeProfileProbeMarker.ts), and runs as its own process group: the group is killed outright when
// the run outlives its timeout or a launch arrives, so no process OpenCode started outlives the marker.

import * as fs from "fs";
import * as path from "path";
import {
  MAX_OPENCODE_MODELS_PER_PROFILE,
  isOpencodeModelId,
  isOpencodeProfileId,
} from "@codecast/shared/contracts/opencodeProfile";
import { parseOpencodeModels } from "./modelInventory.js";
import { opencodeProfileDirs, opencodeProfileEnv } from "./opencodeProfileEnv.js";
import { PROBE_TIMEOUT_MS, holdProbeMarker, launchNoteAt, launchedRecently, type ProbeMarker } from "./opencodeProfileProbeMarker.js";
import { wholeHostHeld } from "./workspace/treePolicy.js";

/** A profile's list is refreshed this often after a run that worked. */
export const MODELS_REFRESH_MS = 6 * 60 * 60 * 1000;
/** After a run that failed, or while OpenCode is not v2, the next try waits this long. */
export const MODELS_RETRY_MS = 30 * 60 * 1000;
export const MODELS_TIMEOUT_MS = PROBE_TIMEOUT_MS;
/** More output than this is a failed run: a model list is a few thousand characters. */
export const MODELS_MAX_OUTPUT_BYTES = 1024 * 1024;
/** How often a running probe looks for a launch that arrived. */
export const MODELS_NOTE_POLL_MS = 250;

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
  /** How long the default run may take before it is killed. Tests shorten it; `run` replaces the run, and this with it. */
  timeoutMs?: number;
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

/** Kills `child` and everything it started: the child leads its own process group (`detached`). A gone group is no error. */
function killGroup(child: { pid?: number; kill(signal: NodeJS.Signals): boolean }): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch {}
}

async function runModels(id: string, timeoutMs: number, since: number, marker?: ProbeMarker): Promise<string> {
  const { agentSpawnPath } = await import("./agentSpawnPath.js");
  const { launchBinary } = await import("./launchCommand.js");
  const { childDone, spawn, whichBin } = await import("./proc.js");
  const env = { ...opencodeProfileEnv(id), PATH: agentSpawnPath() };
  const bin = whichBin(launchBinary("opencode"), env.PATH);
  if (!bin) throw new Error("opencode not found");
  const cwd = await probeCwd(id);
  // The npm install of OpenCode is a node wrapper whose child is the real binary, so the run is its own process group
  // and every kill goes to the group: a kill of the wrapper alone would leave the binary running on the login.
  // stdin stays an open pipe nobody writes to (OpenCode's server child exits when it closes), shut in the end.
  marker?.refresh();
  if (wholeHostHeld()) throw new Error("the host is held"); // the last look, with nothing awaited before the start
  const child = spawn(bin, ["models", "--standalone"], { env, cwd, detached: true, stdio: ["pipe", "pipe", "ignore"] });
  const chunks: Buffer[] = [];
  let size = 0;
  let failure = "";
  const fail = (why: string): void => {
    failure ||= why;
    killGroup(child);
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > MODELS_MAX_OUTPUT_BYTES) fail("output over the cap");
    else chunks.push(chunk);
  });
  const timer = setTimeout(() => fail("timed out"), timeoutMs);
  // A launch noted at or after `since` (taken before the recheck of the launch note, so the recheck, the cwd setup and
  // the imports are all covered) waits for the marker, so the run gives way to it.
  const watch = setInterval(() => {
    const at = launchNoteAt(id);
    if (at !== null && at >= since) fail("a launch arrived");
  }, MODELS_NOTE_POLL_MS);
  try {
    const code = await childDone(child);
    if (failure) throw new Error(failure);
    if (code !== 0) throw new Error(`exit ${code}`);
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    clearTimeout(timer);
    clearInterval(watch);
    killGroup(child); // whatever the run left behind, however it ended
    child.stdin?.destroy();
  }
}

const defaultLiveness = async (id: string) => (await import("./opencodeProfileCli.js")).profileLiveness(id);

/** One pass over `ids`, in order and one profile at a time. A profile is skipped when it is not due, when a session
 *  may be live in it (`unknown` counts as live, so nothing starts a second OpenCode on a login in use; it is tried
 *  again on the next pass), and while OpenCode is not v2. A hold of the whole host ends the pass before the next client
 *  starts, and leaves the rest due. Returns true when some profile's list changed.
 *  Never throws. A second call while a pass runs does nothing. */
export async function refreshOpencodeProfileModels(ids: string[], deps: ModelsDeps = {}): Promise<boolean> {
  const now = deps.now ?? Date.now;
  for (const id of states.keys()) if (!ids.includes(id)) states.delete(id);
  // A held host starts no client by itself: one may update itself when it starts.
  if (running || ids.length === 0 || now() < blockedUntil || wholeHostHeld()) return false;
  running = true;
  let changed = false;
  try {
    for (const id of ids) {
      if (!isOpencodeProfileId(id) || now() < (states.get(id)?.nextAt ?? 0)) continue;
      if ((await (deps.liveness ?? defaultLiveness)(id)) !== "not-live") continue;
      try {
        const requireV2 = deps.requireV2 ?? (await import("./opencodeProfileLaunch.js")).requireOpencodeV2;
        if (wholeHostHeld()) break;
        await requireV2(id);
      } catch {
        blockedUntil = now() + MODELS_RETRY_MS;
        break;
      }
      const state = states.get(id) ?? { models: [], nextAt: 0 };
      states.set(id, state);
      // While the marker is held a launch waits, so no second OpenCode starts on this login. A held marker, or a
      // session or launch that showed up since the liveness check, skips the profile until the next pass.
      const marker = holdProbeMarker(id);
      if (!marker) continue;
      try {
        // Real time, as the launch notes are: a note at or after it is seen by the check below or by the run's watcher.
        const since = Date.now();
        if (launchedRecently(id, now())) continue;
        if ((await (deps.liveness ?? defaultLiveness)(id)) !== "not-live") continue;
        const models = parseProfileModels(await (deps.run ?? ((pid) => runModels(pid, deps.timeoutMs ?? MODELS_TIMEOUT_MS, since, marker)))(id));
        // An empty list is not a good one: a profile that lists models keeps them until a run lists others.
        if (models.length > 0) {
          if (models.join("\n") !== state.models.join("\n")) changed = true;
          state.models = models;
        }
        state.nextAt = now() + MODELS_REFRESH_MS;
      } catch {
        if (wholeHostHeld()) break;
        state.nextAt = now() + MODELS_RETRY_MS;
      } finally {
        marker.release();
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
