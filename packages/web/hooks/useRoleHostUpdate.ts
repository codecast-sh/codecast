// Update on a role's failover line, when the machine it is held on runs a
// Codecast too old to deliver to it: the request the machine's own page sends
// (Settings > Daemon), and where that request stands. Only the machine's own
// account may send it. Mounted only by the failover line.
import { roleHostUpdateState, type HostUpdateState, type RoleFailover } from "@codecast/shared/contracts/roleFailover";
import { useInboxStore } from "../store/inboxStore";
import { deviceUpdateHeld, type Device } from "../lib/deviceRow";
import { newestRelease, useLatestCliRelease } from "../lib/latestCliRelease";
import { useCoarseNow } from "./useCoarseNow";

export type RoleHostUpdate = { state: HostUpdateState; /** Rejects with the refusal. */ press: () => Promise<unknown> };

export function useRoleHostUpdate(f: RoleFailover | null | undefined): RoleHostUpdate | null {
  const meId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const row = useInboxStore((s) => (f ? (s.machineRoster as unknown as Device[]).find((d) => d.device_id === f.from.device_id) : undefined));
  const latest = useLatestCliRelease();
  const now = useCoarseNow(60_000);
  const state = f ? roleHostUpdateState(f, meId, row && { held: deviceUpdateHeld(row, now), failed: row.update_state === "failed" }) : null;
  if (!f || !state) return null;
  // Named as Settings names it, so a day-old check on the machine can't clear the request; without a read, its own check stands.
  const version = latest ? newestRelease(latest, row?.update_available) ?? latest : undefined;
  return { state, press: () => useInboxStore.getState().requestDeviceUpdate(f.from.device_id, version) };
}
