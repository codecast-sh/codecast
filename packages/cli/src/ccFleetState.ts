import * as fs from "fs";
import * as path from "path";
import { defaultConfigDir } from "./config/configDir.js";

export function fleetStoreDir(): string {
  return path.join(defaultConfigDir(), "cc-fleet").normalize("NFC");
}

export function fleetStatePath(): string {
  return path.join(fleetStoreDir(), "state.json");
}

/** The live gate's account for a pane on the fleet store: it holds no
 *  refreshable grant, so it is neither the keychain's holder nor a profile's.
 *  Not a valid profile name, so it can never collide with one. */
export const FLEET_GATE_ACCOUNT = "+fleet";

export interface FleetState {
  profile: string;
  via: "token" | "login";
  expires_at: number;
  written_at: number;
  /** When the store last changed account (ccLiveGate.ts). */
  profile_since?: number;
  /** A copy of the keychain login (fleetStoreLaunches). */
  keychain?: true;
}

export function readFleetState(): FleetState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(fleetStatePath(), "utf-8"));
    if (typeof parsed?.profile === "string" && typeof parsed?.expires_at === "number") return parsed;
  } catch {}
  return null;
}

// What waits to restart: a running switch command registers its sessions until
// its queue holds them, and the queue itself, whose module loads only on a switch.
type RestartQueue = { readonly waiting: string[] };
const restartQueues = new Set<RestartQueue>();
export const trackSwitchQueue = (queue: RestartQueue): void => void restartQueues.add(queue);
export const untrackSwitchQueue = (queue: RestartQueue): void => void restartQueues.delete(queue);
export const waitingForRestart = (): string[] => [...new Set([...restartQueues].flatMap(queue => queue.waiting))];
