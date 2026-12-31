// CI on a change by itself, as Land would ask for it: Land runs it while the change waits in line (mergeStation.ts ownCi),
// `cast ci judge` for a flow that wants it earlier, and earlyCi.ts reads the run asked for beside the review. The change goes to the repository's CI pool as a landing run. Land pushes only a commit the pool passed (landingCi.ts) and takes a pass
// already on record, so when main has not moved since, the change lands with no CI run of its own; when it has, Land
// runs CI on the new tree as before. One red run is the answer here, since a flaky one costs the session a look and
// never the change: the next round, or Land, asks again.
import { randomBytes } from "node:crypto";
import type { Exec } from "../lineMerge.js";
import { realFailures } from "../ciFailures.js";
import { failingJobs, landingCi, landingRequest, readGate, type LandingCiArgs, type Show } from "./landingCi";
import { redOnlyWhereMainIs } from "./landSplit";

/** A run takes about 6 minutes once a host has it; a short pool is waited for up to an hour. At 10 minutes, 32 of the 76
 *  changes in line on 2026-12-30 had entered it untested, and one untested change makes its whole batch red: a batch
 *  costs up to seven runs and half an hour of the lease. Inside the station's own timeout (change.cast), which would read
 *  as no verdict at all. */
export const CHECK_CI_MS = 60 * 60_000;
/** A run a host has started is waited for this much longer. On 2026-12-29 changes waited a median 17 minutes for a host
 *  and gave up at 20, so most runs finished with nobody waiting and Land ran them again. */
export const FINISH_CI_MS = 7 * 60_000;

export type CheckCi = { verdict: "green" | "red" | "none"; line: string };

/** CI's word on `sha`, tested from a branch no other ask names (land-check/<runId>-<time and chance>), so its push and
 *  its delete touch nothing else. `none` says nothing about the change: the pool did not answer, there is no pool, or
 *  the change fails only what main at `onto` fails too. */
export async function checkCi(a: {
  repository: string; sha: string; onto: string; runId: string; at: string; exec: Exec;
  /** Take a red already on the commit as the answer: nobody has read it yet (earlyCi.ts). */
  standing?: boolean;
  post: LandingCiArgs["post"]; log: (line: string) => void; sleep?: LandingCiArgs["sleep"]; now?: LandingCiArgs["now"]; budgetMs?: number;
}): Promise<CheckCi> {
  const { repository, sha } = a;
  const show = (of: string): Promise<Show> => a.post("/cli/ci/show", { repository, sha: of });
  const pool = await readGate(a.post, repository);
  const none = (line: string): CheckCi => ({ verdict: "none", line });
  if ("refused" in pool) return none(pool.refused);
  if (!pool.name) return none(`${repository} has no CI pool`);
  // A red left by an earlier round on this same commit is asked again, never repeated to the session.
  let again: boolean;
  try { const last = landingRequest(await show(sha)); again = !a.standing && last?.status === "completed" && last.conclusion !== "success"; }
  catch (err) { return none(`could not read CI on ${sha.slice(0, 10)} (${err instanceof Error ? err.message : String(err)})`); }
  const found = await landingCi({
    repository, runId: a.runId, tip: sha, onto: a.onto, at: a.at, post: a.post, exec: a.exec, log: a.log,
    gate: { on: true, name: pool.name }, branch: `land-check/${a.runId}-${Date.now().toString(36)}${randomBytes(3).toString("hex")}`, maxReds: 1, again, budgetMs: a.budgetMs ?? CHECK_CI_MS, finishMs: FINISH_CI_MS,
    ...(a.sleep ? { sleep: a.sleep } : {}), ...(a.now ? { now: a.now } : {}),
  });
  if (!found) return { verdict: "green", line: `CI (${pool.name}) passed ${sha.slice(0, 10)}` };
  if ("split" in found || found.code !== 7) return none("split" in found ? "the CI pool gave no verdict" : found.line);
  const [red, main] = await Promise.all([sha, a.onto].map((s) => show(s).catch((): Show => ({}))));
  // A job that names no test (a typecheck) can fail on main for one reason and on the change for another.
  const named = realFailures(failingJobs(red)).every((j: any) => j.failing?.length);
  if (named && redOnlyWhereMainIs(red, main)) return none(`CI (${pool.name}) failed on ${sha.slice(0, 10)} only where main at ${a.onto.slice(0, 10)} fails too`);
  return { verdict: "red", line: found.line };
}
