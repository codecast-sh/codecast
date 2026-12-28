// The sessions waiting on each of the viewer's machines, for the notice on the
// web and the row on the phone, and for the machine's own page on both. Read
// from the store: the inbox rows and the machine roster are already there.
import { useMemo } from "react";
import { queueWaitSince } from "@codecast/shared/contracts";
import { useInboxStore, type InboxSession } from "../store/inboxStore";
import { makeCollectionSig } from "../store/wakeSig";
import { waitingByMachine } from "../lib/machineWait";
import { useCoarseNow } from "./useCoarseNow";

// Only a row with something undelivered or unanswered signs, so a heartbeat or
// a settled row wakes nobody. The stamps are the wait's own; the clock below
// carries everything that time alone moves.
const waitSig = makeCollectionSig((s: InboxSession) =>
  s && (s.has_pending || s.last_role_is_user) && !s.inbox_killed_at && !s.inbox_dismissed_at
    ? `${s._id}|${s.owner_device_id ?? ""}|${s.has_pending ? 1 : 0}|${queueWaitSince(s) ?? ""}|${s.agent_status ?? ""}|${s.pending_api_error ? 1 : 0}|${s.title ?? ""}|${s.pending_hold_reason ?? ""}`
    : "");

export function useMachineWaits() {
  const sig = useInboxStore((s) => waitSig(s.sessions));
  const mine = useInboxStore((s) => (s.machineRoster as Array<{ device_id: string }>).map((d) => d.device_id).join(","));
  const now = useCoarseNow(30_000);
  const waits = useMemo(
    () => waitingByMachine(Object.values(useInboxStore.getState().sessions), new Set(mine ? mine.split(",") : []), now),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sig is the wake; the body reads the rows it digests
    [sig, mine, now],
  );
  return { waits, now };
}
