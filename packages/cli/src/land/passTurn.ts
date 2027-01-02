// A landing whose turn comes while CI still runs on its change by itself (landBatch.ts ownCi) lets the landings CI has
// answered on go first: its turn is parked once, and it stays out of the line until CI answers or no such landing waits
// any more. Asking again sooner puts it back at the front, where five of them passing the turn among themselves kept
// everyone behind from landing.
import { LeaseLineWait, type KeptPlace, type RepoLease } from "./repoLease.js";

/** How often a parked landing looks whether it may ask for its turn again. */
export const PASS_LOOK_MS = 15_000;

export type PassTurn = {
  /** Takes the lease, waiting in line; with a token, in the place it kept. */
  take: (token?: string) => Promise<RepoLease>;
  /** Whether CI on the change by itself still runs. */
  testing: () => boolean;
  /** Whether a landing CI has answered on waits. */
  testedWaits: () => Promise<boolean>;
  /** Keeps the parked place for the run's next visit, and (null) forgets it once this one asks with it. */
  keep: (place: KeptPlace | null) => void;
  /** When the wait in line ends, its place kept (LeaseLineWait). */
  until: number;
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
  signal?: AbortSignal;
  log: (line: string) => void;
};

/** The lease, once it is this landing's turn to use it. */
export async function takeTurn(o: PassTurn, token?: string): Promise<RepoLease> {
  const started = o.now();
  for (;;) {
    const lease = await o.take(token);
    // Alone, or with only untested landings behind it, it goes on: the landing's own CI run judges it.
    if (!o.testing() || !(await o.testedWaits())) return lease;
    const parked = await lease.park();
    // The server kept no place: one ask joins the line again, and whatever turn that brings is used.
    if (!parked) return o.take();
    o.keep(parked);
    o.log("CI still runs on this change by itself, so the landings it has answered on go first; this one keeps its place");
    do {
      if (o.now() >= o.until) throw new LeaseLineWait(parked.token, "its turn is parked while CI runs on it", o.now() - started);
      await o.sleep(PASS_LOOK_MS);
      if (o.signal?.aborted) throw new Error("stopped while its turn was parked");
    } while (o.testing() && (await o.testedWaits()));
    o.keep(null);
    token = parked.token;
  }
}
