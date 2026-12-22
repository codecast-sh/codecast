// Delete now on a temporary session, settled by what the server answered (convex dispatchSettings.deleteTemporaryNow). Kept out of
// temporarySlice.ts so the phone's controls can import it without the store behind it.
import { tActive } from "@codecast/shared/i18n";

/** What the server answered to Delete now (convex sessionDelete.deleteTemporaryNow, handed back whole by the dispatch side effect): it
 *  never throws for these, so its transaction keeps what it did (the stop of a hosted runner, the make-permanent). */
export type DeleteNowOutcome = { status: "expired" | "busy" | "permanent"; delete_at?: number; reason?: string } | null | undefined;

/** Delete now, settled: the write's answer decides what stays painted. A session whose agent still runs (busy) goes back on its
 *  clock and the call rejects with the reason, so a caller's catch says so. A session something points at (permanent) shows its
 *  notice instead of a countdown. Otherwise the paint stands. Every answer releases the write's locks, so the pushes after it are the server's own. A transport failure rejects as it always did. */
export async function settledDeleteNow(store: { deleteTemporaryNow: (id: string) => Promise<DeleteNowOutcome>; settleDeleteNow: (id: string, outcome: DeleteNowOutcome) => void }, id: string): Promise<DeleteNowOutcome> {
  const outcome = await store.deleteTemporaryNow(id);
  if (!outcome) return outcome;
  store.settleDeleteNow(id, outcome);
  if (outcome.status === "expired") return outcome;
  if (outcome.status === "busy") throw new Error(tActive("This session's agent is still running, so it cannot be deleted yet"));
  return outcome;
}
