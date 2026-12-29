// The change flow's CI beside the review (`cast ci judge`): the round's commit goes to the repository's CI pool as a
// landing run while the reviewer reads it. Land pushes only a commit the pool passed (landingCi.ts) and takes a pass
// already on record, so when main has not moved since, the change lands with no CI run of its own; when it has, Land
// runs CI on the new tree as before. One red run is the answer here, since a flaky one costs the session a look and
// never the change: the next round, or Land, asks again.
import type { Exec } from "../lineMerge.js";
import { landingCi, landingRequest, readGate, type LandingCiArgs, type Show } from "./landingCi";
import { redOnlyWhereMainIs } from "./landSplit";

/** Inside the station's own timeout (change.cast), which would read as a failure of the change. */
export const CHECK_CI_MS = 20 * 60_000;

export type CheckCi = { verdict: "green" | "red" | "none"; line: string };

/** CI's word on `sha`, tested from `branch`. `none` says nothing about the change: the pool did not answer, there is
 *  no pool, or the change fails only what main at `onto` fails too. */
export async function checkCi(a: {
  repository: string; sha: string; onto: string; branch: string; runId: string; at: string; exec: Exec;
  post: LandingCiArgs["post"]; log: (line: string) => void; sleep?: LandingCiArgs["sleep"]; now?: LandingCiArgs["now"]; budgetMs?: number;
}): Promise<CheckCi> {
  const { repository, sha } = a;
  const show = (of: string): Promise<Show> => a.post("/cli/ci/show", { repository, sha: of });
  const pool = await readGate(a.post, repository);
  if ("refused" in pool) return { verdict: "none", line: pool.refused };
  if (!pool.name) return { verdict: "none", line: `${repository} has no CI pool` };
  try {
    // A red left by an earlier round on this same commit is asked again, never repeated to the session.
    const last = landingRequest(await show(sha));
    if (last?.status === "completed" && last.conclusion !== "success") {
      await a.post("/cli/ci/request", { repository, sha, landing: a.branch, run_id: a.runId, again: true });
    }
  } catch (err) { return { verdict: "none", line: `could not ask the CI pool (${err instanceof Error ? err.message : String(err)})` }; }
  const found = await landingCi({
    repository, runId: a.runId, tip: sha, onto: a.onto, at: a.at, post: a.post, exec: a.exec, log: a.log,
    gate: { on: true, name: pool.name }, branch: a.branch, maxReds: 1, budgetMs: a.budgetMs ?? CHECK_CI_MS,
    ...(a.sleep ? { sleep: a.sleep } : {}), ...(a.now ? { now: a.now } : {}),
  });
  if (!found) return { verdict: "green", line: `CI (${pool.name}) passed ${sha.slice(0, 10)}` };
  if ("split" in found || found.code !== 7) return { verdict: "none", line: "split" in found ? "the CI pool gave no verdict" : found.line };
  const [red, main] = await Promise.all([sha, a.onto].map((s) => show(s).catch((): Show => ({}))));
  if (redOnlyWhereMainIs(red, main)) return { verdict: "none", line: `CI (${pool.name}) failed on ${sha.slice(0, 10)} only where main at ${a.onto.slice(0, 10)} fails too` };
  return { verdict: "red", line: found.line };
}
