// The change flow's CI beside the review (`cast ci judge`): the round's commit goes to the repository's CI pool as a
// landing run while the reviewer reads it. Land pushes only a commit the pool passed (landingCi.ts) and takes a pass
// already on record, so when main has not moved since, the change lands with no CI run of its own; when it has, Land
// runs CI on the new tree as before. One red run is the answer here, since a flaky one costs the session a look and
// never the change: the next round, or Land, asks again.
import { randomBytes } from "node:crypto";
import type { Exec } from "../lineMerge.js";
import { realFailures } from "../ciFailures.js";
import { markQueued, STATION_QUEUED_ENV, unwanted } from "./queuedStop";
import { failingJobs, landingCi, landingRequest, readGate, type LandingCiArgs, type Show } from "./landingCi";
import { redOnlyWhereMainIs } from "./landSplit";

/** Inside the station's own timeout (change.cast), which would read as a failure of the change. */
export const CHECK_CI_MS = 20 * 60_000;

/** How long a station that marked itself waits to be stopped, before it ends by itself with no verdict. */
const STOP_MS = 10_000;

export type CheckCi = { verdict: "green" | "red" | "none"; line: string };

/** CI's word on `sha`, tested from a branch no other ask names (land-check/<runId>-<time and chance>), so its push and
 *  its delete touch nothing else. `none` says nothing about the change: the pool did not answer, there is no pool, or
 *  the change fails only what main at `onto` fails too. */
export async function checkCi(a: {
  repository: string; sha: string; onto: string; runId: string; at: string; exec: Exec;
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
  try { const last = landingRequest(await show(sha)); again = last?.status === "completed" && last.conclusion !== "success"; }
  catch (err) { return none(`could not read CI on ${sha.slice(0, 10)} (${err instanceof Error ? err.message : String(err)})`); }
  const branch = `land-check/${a.runId}-${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
  // Once the review asks for changes, a run no machine has claimed is taken back, so the fix starts at once and no
  // machine tests a commit nobody will land. The server decides between that and a host's claim: a claimed run is
  // waited for, and its verdict told. One that another run asked for too stays for that run, and only the wait ends.
  // Where the server cannot say, the next look asks again.
  const station = process.env[STATION_QUEUED_ENV];
  let gone = false;
  const leave = async () => {
    if (!station || !unwanted(station)) return false;
    const r = await a.post("/cli/ci/withdraw", { repository, sha, landing: branch, run_id: a.runId }).catch(() => null);
    gone = r?.left === true;
    return gone && r.keep_branch === true ? "keep_branch" as const : gone;
  };
  const found = await landingCi({
    repository, runId: a.runId, tip: sha, onto: a.onto, at: a.at, post: a.post, exec: a.exec, log: a.log,
    gate: { on: true, name: pool.name }, branch, leave, maxReds: 1, again, budgetMs: a.budgetMs ?? CHECK_CI_MS,
    ...(a.sleep ? { sleep: a.sleep } : {}), ...(a.now ? { now: a.now } : {}),
  });
  if (gone) {
    markQueued(station!, "pooled CI");
    await new Promise((r) => setTimeout(r, STOP_MS));
    return none("the review asked for changes before a CI machine was free");
  }
  if (!found) return { verdict: "green", line: `CI (${pool.name}) passed ${sha.slice(0, 10)}` };
  if ("split" in found || found.code !== 7) return none("split" in found ? "the CI pool gave no verdict" : found.line);
  const [red, main] = await Promise.all([sha, a.onto].map((s) => show(s).catch((): Show => ({}))));
  // A job that names no test (a typecheck) can fail on main for one reason and on the change for another.
  const named = realFailures(failingJobs(red)).every((j: any) => j.failing?.length);
  if (named && redOnlyWhereMainIs(red, main)) return none(`CI (${pool.name}) failed on ${sha.slice(0, 10)} only where main at ${a.onto.slice(0, 10)} fails too`);
  return { verdict: "red", line: found.line };
}
