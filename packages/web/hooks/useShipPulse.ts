// Signs of life for a workspace's Ship runs (shipStatus.shipPulse, deploys.md DP21). Never a subscription: the sessions,
// machines and merge line it reads are written every few seconds, so one would re-run for every viewer on every heartbeat.
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import type { ShipPulse } from "@codecast/shared/contracts/shipStatus";
import { onLocalClock } from "../lib/deploys/status";
import { deployScopeArgs, type StrictWorkspaceKey } from "../lib/workspaceScope";
import { useAskEachMinute } from "./useAskEachMinute";
import { useServerAuthSettled } from "./useServerAuthSettled";

const api = _api as any;

/** `failed`: the last ask was refused or lost (a backend without the query yet). */
export function useShipPulse(workspace: StrictWorkspaceKey | null | undefined): { pulse: ShipPulse | null; failed: boolean } {
  const convex = useConvex();
  const settled = useServerAuthSettled();
  const { got, failed } = useAskEachMinute<ShipPulse>(workspace && settled && convex ? workspace : null, () =>
    convex.query(api.shipStatus.shipPulse, deployScopeArgs(workspace!)).then((p: ShipPulse | null) => p && onLocalClock(p, Date.now())));
  return { pulse: got, failed };
}
