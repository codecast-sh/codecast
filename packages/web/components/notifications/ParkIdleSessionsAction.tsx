// "Park idle sessions" on a machine's overload alert.
//
// One press, no confirm. Parking stops agent processes, but only ones idle past
// the daemon's strain bar (3h of transcript silence) and holding no live work
// by every gate its own parking applies, and a parked session resumes when
// someone opens it and sends a message, its transcript whole. Nothing is lost
// and the way back is the ordinary way into a session, so this is the cheap,
// undoable direction the confirm flow leaves as one press.
import { Check, Moon } from "lucide-react";
import { toast } from "sonner";
import { IDLE_PARK_REQUEST_FRESH_MS } from "@codecast/shared/contracts";
import { useInboxStore } from "../../store/inboxStore";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { Button } from "../ui/button";

/** Whether a park request for this machine is still live, read from its report row. */
export function parkRequestLive(requestedAt: number | undefined, now: number): boolean {
  return requestedAt !== undefined && now - requestedAt < IDLE_PARK_REQUEST_FRESH_MS;
}

export function ParkIdleSessionsAction({ deviceId }: { deviceId: string }) {
  const requestedAt = useInboxStore((s) =>
    (Object.values(s.machineResources ?? {}) as Array<{ device_id?: string; idle_park_requested_at?: number }>)
      .find((r) => r.device_id === deviceId)?.idle_park_requested_at,
  );
  const now = useCoarseNow(60_000);
  const live = parkRequestLive(requestedAt, Math.max(now, requestedAt ?? 0));

  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      disabled={live}
      data-park-idle={live ? "requested" : "ready"}
      onClick={(e) => {
        e.stopPropagation();
        useInboxStore.getState().requestIdlePark(deviceId).catch((err: unknown) => {
          toast.error(`Could not ask the machine to park: ${err instanceof Error ? err.message : String(err)}`);
        });
      }}
    >
      {live ? <Check /> : <Moon />}
      {live ? "Parking idle sessions" : "Park idle sessions"}
    </Button>
  );
}
