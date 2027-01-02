import { pausedRunGoing } from "@codecast/shared/contracts/triggerAgent";

import { useInboxStore } from "../store/inboxStore";
import { useNowWhen } from "./useCoarseNow";

// Whether a paused trigger's run is still being driven, for the screens that draw the running mark beside the paused one.
//
// The lists hold a row as it was when its wake signature last changed (`triggerSig`), and a beat moves only the lease stamps,
// which that signature leaves out: the held row's `lease_expires_at` is as old as the pause. So the row says whether it HOLDS a
// lease (`lease_holder`, in the signature, flips only when a run is claimed or released) and the lapse is read from the store's
// own copy of the row, which every beat refreshes, at each tick of a clock that wakes the caller only when the answer changes.
// A beat re-renders nobody. A dead daemon's run stops reading as one when its lease lapses, with no write from the server.

const TICK_MS = 15_000;

type LeaseRow = { _id?: string; status: string; lease_holder?: string | null; lease_expires_at?: number | null };

/** The row as the store holds it now: the list's copy may be older, and a row the store no longer has is the list's. */
function freshest(row: LeaseRow): LeaseRow {
  const st = useInboxStore.getState() as unknown as Record<string, Record<string, LeaseRow> | undefined>;
  return (row._id && (st.agentTasks?.[row._id] ?? st.foreignTriggers?.[row._id])) || row;
}

const answer = (row: LeaseRow, now: number): boolean => row.status === "paused" && !!row.lease_holder && pausedRunGoing(freshest(row), now);

/** Whether this paused trigger still has a run going. False for any other status without reading the clock. */
export function usePausedRunGoing(row: LeaseRow): boolean {
  const held = row.status === "paused" && !!row.lease_holder;
  const now = useNowWhen((t) => (held && answer(row, t) ? "1" : ""), TICK_MS);
  return held && answer(row, now);
}

/** How many of these triggers are paused with a run going. The caller wakes when that number changes, not on a beat. */
export function usePausedRunsGoing(rows: readonly LeaseRow[]): number {
  const count = (t: number) => rows.reduce((n, r) => n + (answer(r, t) ? 1 : 0), 0);
  const now = useNowWhen((t) => String(count(t)), TICK_MS);
  return count(now);
}
