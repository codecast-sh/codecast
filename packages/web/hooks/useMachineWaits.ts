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
  s && (s.has_pending || (s.last_role_is_user && !s.inbox_stashed_at)) && !s.inbox_killed_at && !s.inbox_dismissed_at
    ? `${s._id}|${s.owner_device_id ?? ""}|${s.has_pending ? 1 : 0}|${queueWaitSince(s) ?? ""}|${s.agent_status ?? ""}|${s.pending_api_error ? 1 : 0}|${s.session_error ? 1 : 0}|${s.pending_hold_reason ?? ""}|${s.thread_state_status ?? ""}|${s.title ?? ""}`
    : "");

export function useMachineWaits() {
  const sig = useInboxStore((s) => waitSig(s.sessions));
  const rosterSig = useInboxStore((s) =>
    (s.machineRoster as Array<{ device_id: string; online?: boolean }>)
      .map((d) => `${d.device_id}:${d.online ? 1 : 0}`)
      .join(","),
  );
  const now = useCoarseNow(30_000);
  const waits = useMemo(() => {
    const mine = new Set<string>();
    const online = new Set<string>();
    if (rosterSig) {
      for (const entry of rosterSig.split(",")) {
        const sep = entry.lastIndexOf(":");
        const id = sep >= 0 ? entry.slice(0, sep) : entry;
        mine.add(id);
        if (sep >= 0 && entry.slice(sep + 1) === "1") online.add(id);
      }
    }
    return waitingByMachine(Object.values(useInboxStore.getState().sessions), mine, now, online);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sig is the wake; the body reads the rows it digests
  }, [sig, rosterSig, now]);
  return { waits, now };
}
