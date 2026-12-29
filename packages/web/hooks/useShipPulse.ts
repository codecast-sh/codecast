// Signs of life for a workspace's Ship runs (shipStatus.shipPulse, deploys.md DP21). Never a subscription: the sessions,
// machines and merge line it reads are written every few seconds, so one would re-run for every viewer on every heartbeat.
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import type { ShipPulse } from "@codecast/shared/contracts/shipStatus";
import { onLocalClock } from "../lib/deploys/status";
import { keepReading, pulseId, type ShipReadingRow } from "../lib/deploys/readings";
import { deployScopeArgs, type StrictWorkspaceKey } from "../lib/workspaceScope";
import { useInboxStore } from "../store/inboxStore";
import { inTime, useAskEachMinute } from "./useAskEachMinute";
import { useServerAuthSettled } from "./useServerAuthSettled";

const api = _api as any;

/** `pulse`: the last reading, however old. `failed`: the last ask was refused or lost (a backend without the query yet). */
export function useShipPulse(workspace: StrictWorkspaceKey | null | undefined): { pulse: ShipPulse | null; asking: boolean; failed: boolean } {
  const convex = useConvex();
  const settled = useServerAuthSettled();
  const state = useAskEachMinute(workspace && settled && convex ? workspace : null, () => inTime(
    convex.query(api.shipStatus.shipPulse, deployScopeArgs(workspace!)).then((read: ShipPulse | null) => {
      if (read) keepReading({ _id: pulseId(workspace!), pulse: onLocalClock(read, Date.now()) });
      return !!read;
    }),
  ));
  const pulse = useInboxStore((s) => (workspace ? (s.shipReadings as Record<string, ShipReadingRow> | undefined)?.[pulseId(workspace)]?.pulse ?? null : null));
  return { pulse, ...state };
}
