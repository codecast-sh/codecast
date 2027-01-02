import { api } from "@codecast/convex/convex/_generated/api";
import type { PriorityHistory } from "@codecast/shared/contracts/priorities";
import { LIST_DAYS } from "../lib/priorityList";
import { useServerAuthenticated } from "./useServerAuthSettled";
import { useStoredQuery } from "./useStoredQuery";

/** How far the day strips may run behind what was typed. */
export const HISTORY_EVERY_MS = 2 * 60_000;

/**
 * Typed messages per day for every priority the viewer reads, every workspace's in one answer: what the day strips of
 * the list and of a priority's page draw, on web and phone. Computed on read from typed messages (no table to mirror),
 * so it is an enrichment beside the rows, which paint without it.
 *
 * Read when the page opens and every two minutes after, never held live: it reads the conversation of every session
 * typed in, so each message of any of them re-ran it for as long as a page stayed open (2027-01-01: 27 runs a minute
 * for one viewer, 2,216 rows and 1.3 s each, nearly every answer the same). It waits for the server to know the
 * caller, whose answer to a stranger is an empty history.
 */
export function usePriorityHistory(): PriorityHistory | undefined {
  const authed = useServerAuthenticated();
  return useStoredQuery(
    api.priorities.history,
    authed ? { days: LIST_DAYS, tz_offset_minutes: new Date().getTimezoneOffset() } : "skip",
    { every: HISTORY_EVERY_MS },
  ).data as PriorityHistory | undefined;
}
