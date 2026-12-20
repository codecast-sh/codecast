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
  /** When the store last changed account. A claude launched before this still
   *  holds the previous account's credential (paneHoldsCurrentFleet). Absent
   *  on a state written before the field existed: unknown. */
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

/** Whether a claude launched on the fleet store at `launchedAt` runs on the
 *  account the store carries now. A running Claude Code keeps the credential it
 *  started with, so a pane launched before the store last changed account still
 *  spends the old one: a continue into it retries the account it parked on. An
 *  unknown launch time counts as before the change; an unknown change time
 *  (an older state file) as no change. */
export function launchedOnCurrentFleet(launchedAt: number | undefined, state: FleetState | null): boolean {
  if (state?.profile_since === undefined) return true;
  return launchedAt !== undefined && launchedAt >= state.profile_since;
}

/** Whether a live pane runs on the account the fleet store carries now: it
 *  launched on the store (the live gate's account for it) since the store last
 *  changed account. A pane the gate has no record of may hold any account. */
export function paneOnCurrentFleet(pane: { account?: string; since?: number } | undefined, state: FleetState | null): boolean {
  return pane?.account === FLEET_GATE_ACCOUNT && launchedOnCurrentFleet(pane.since, state);
}
