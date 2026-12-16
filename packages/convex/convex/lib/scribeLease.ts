import { SCRIBE_LEASE_MS } from "@codecast/shared/contracts";

/** A scribe that stopped beating (transcriptLease.scribeBeat): its user may
 *  still hold a seat (the call moved to a phone, which never scribes), but no
 *  words are coming. A record from before the lease has no beat and is judged
 *  by the seat alone. */
export function scribeLeaseLapsed(t: { scribe_beat_at?: number }, now: number): boolean {
  return t.scribe_beat_at !== undefined && now - t.scribe_beat_at > SCRIBE_LEASE_MS;
}
