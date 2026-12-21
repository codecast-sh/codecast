// Where a run stands in its repository's lease line (convex repoLeases.ts): the line Merge stations wait in to land
// one at a time. `cast workflow show`, the web run page and the phone's run screen all say it with these words.

import { ordinal } from "./workQueue";

/** Holding the lease since `since`, or `position` in line (the holder 1st) since the run first joined. `of` is the
 *  line's length counting the holder, when the reader knows it: the run row's copy leaves it out, since it changes
 *  for every waiter whenever anyone joins. */
export interface LeasePlace {
  holds: boolean;
  since: number;
  position?: number;
  of?: number;
}

/** "6th of 34 in line since 13:24", "6th in line since 13:24" or "holds the lease since 15:40", in local time, with
 *  the day when it is not today. */
export function leasePlaceWords(place: LeasePlace, now: number = Date.now()): string {
  const d = new Date(place.since);
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const at = d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
  if (place.holds) return `holds the lease since ${at}`;
  const position = place.position ?? 1;
  return `${ordinal(position)}${place.of ? ` of ${place.of}` : ""} in line since ${at}`;
}

/** Two places say the same thing (the run row is written only when they do not). */
export function sameLeasePlace(a: LeasePlace | null | undefined, b: LeasePlace | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.holds === b.holds && a.since === b.since && (a.position ?? null) === (b.position ?? null) && (a.of ?? null) === (b.of ?? null);
}

/** A place as a store signature, "-" for none: the run row's lease_place changes without its updated_at, so a reader
 *  that gates re-renders on a signature of the run (useSyncWorkflows' runSig) must carry this to see it move. */
export function leasePlaceSig(place: LeasePlace | null | undefined): string {
  return place ? `${place.holds ? "h" : "w"}:${place.since}:${place.position ?? ""}` : "-";
}

/** The place a station shows: the run's own `lease_place`, on the station the run is at while that station runs.
 *  A run that ended or paused, or a station that is not the running one, shows none, whatever the row still holds. */
export function stationLeasePlace(
  run: { status?: string; current_node_id?: string; lease_place?: LeasePlace | null } | null | undefined,
  nodeId: string,
  nodeStatus: string | undefined,
): LeasePlace | undefined {
  const place = run?.lease_place;
  if (!place || typeof place.since !== "number" || run.status !== "running" || run.current_node_id !== nodeId || nodeStatus !== "running") return undefined;
  return place;
}
