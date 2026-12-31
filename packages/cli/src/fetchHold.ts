/**
 * How the background work treats a repository that is held (workspace/ownReservation.ts fetchHold). A machine kept for its
 * records, or whose reservation was never read, fetches nothing. Where the never-touch list holds, a fetch goes on, so
 * origin's main keeps moving here, but it drops no name and starts none of git's clean-up. Everything else that would
 * replace or remove something asks repoHeld, which any of them answers.
 */

import { fetchRemote, gitCommonDir, NO_CLEANUP, waitAtMost, type FetchOptions } from "./gitFetch.js";
import { gitEnvFor } from "./gitIdentity.js";
import { planPrune } from "./workspace/goneNames.js";
import { fetchHold, noteHoldSeen, type FetchHold } from "./workspace/ownReservation.js";

/** The hold, recorded for the first prune after it. */
async function holdSeen(root: string, dir: string): Promise<FetchHold | null> {
  const hold = await fetchHold(root, dir);
  if (hold) noteHoldSeen(hold.kind, dir);
  return hold;
}

/** Why nothing may be replaced or removed in the repository of `root`, whose git directory is `dir` (gitFetch.ts gitCommonDir); null when it is not held. */
export const repoHeld = async (root: string, dir: string): Promise<string | null> => (await holdSeen(root, dir))?.why ?? null;

/** repoHeld for the repository `cwd` stands in. */
export const heldAt = async (cwd: string): Promise<string | null> => repoHeld(cwd, (await gitCommonDir(cwd)) ?? cwd);

/** Why nothing is fetched into it in the background; null when it is, held or not. */
export const fetchStopped = async (root: string, dir: string): Promise<string | null> => (await holdSeen(root, dir))?.noFetch ?? null;

/** A git fetch of its own that a background job starts beside gitFetch.ts: it drops no name and starts no clean-up. */
export const SPARING_FETCH: readonly string[] = [...NO_CLEANUP.flatMap((c) => ["-c", c]), "fetch", "--quiet", "--no-prune"];

/**
 * What a background fetch of a repository that is not stopped passes to fetchRemote, and what runs after it. A held one
 * spares everything and asks origin nothing: a save of the names would be due at every sweep, since each renews the hold.
 */
export async function fetchPlan(root: string, dir: string, deps: Parameters<typeof planPrune>[2]): Promise<{ opts: Pick<FetchOptions, "prune" | "config" | "stop">; after: () => Promise<void> }> {
  const plan = (await repoHeld(root, dir)) ? null : await planPrune(root, dir, { ...deps, stop: () => repoHeld(root, dir) });
  const sparing = !plan?.saved;
  const stop = async () => {
    const hold = await holdSeen(root, dir);
    // Held since the plan was made: the next fetch spares it.
    return hold && (hold.noFetch ?? (sparing ? null : hold.why));
  };
  return { opts: { prune: plan?.prune, config: sparing ? NO_CLEANUP : [], stop }, after: plan?.after ?? (async () => {}) };
}

/** Fetch origin for a check that runs by itself, waited for 10 s. A slower fetch goes on without the check. */
export async function fetchForCheck(cwd: string): Promise<void> {
  const dir = await gitCommonDir(cwd);
  if (!dir || (await fetchStopped(cwd, dir))) return;
  // The git sweep saves the names a hold kept (workspace/goneNames.ts); this one never asks for it, and never prunes.
  const { opts, after } = await fetchPlan(cwd, dir, { log: () => {}, ask: false });
  const run = fetchRemote(cwd, ["origin", "--quiet"], { ...opts, prune: false, env: gitEnvFor(cwd) });
  await waitAtMost(run.then((res) => (res.stopped ? undefined : after())), 10_000);
}
