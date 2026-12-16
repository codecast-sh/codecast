// Whether the room's scribe stopped beating, judged on this client's own clock.
//
// The server stamps scribe_beat_at with its clock; a laptop's clock can be off
// by minutes, so comparing the two would call a healthy scribe dead (or a dead
// one healthy). Instead this watches the stamp CHANGE: a beat this client saw
// arrive less than SCRIBE_LEASE_MS ago means the scribe is alive. Arrival is
// later than the server's stamp, so this never lapses before the server
// (transcripts.start, scribeLeaseLapsed) would agree.
import { useState } from "react";
import { SCRIBE_BEAT_MS, SCRIBE_LEASE_MS } from "@codecast/shared/contracts";
import { useWatchEffect } from "../../hooks/useWatchEffect";

/** `beatKey` changes with every beat (and with the scribe); null when there is
 *  nothing to watch: no live scribe, or a record from before the lease. */
export function useScribeLeaseLapsed(beatKey: string | null, watching: boolean): boolean {
  const [lapsed, setLapsed] = useState(false);
  useWatchEffect(() => {
    setLapsed(false);
    if (!beatKey || !watching) return;
    const seenAt = Date.now();
    const id = setInterval(() => {
      if (Date.now() - seenAt > SCRIBE_LEASE_MS) setLapsed(true);
    }, SCRIBE_BEAT_MS / 2);
    return () => clearInterval(id);
  }, [beatKey, watching]);
  return lapsed;
}
