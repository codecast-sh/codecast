// The change flow's CI beside the review (`cast ci judge`): the round's commit goes to the repository's CI pool as a
// landing run while the reviewer reads it. Land pushes only a commit the pool passed (landingCi.ts) and takes a pass
// already on record, so when main has not moved since, the change lands with no CI run of its own; when it has, Land
// runs CI on the new tree as before. One red run is the answer here, since a flaky one costs the session a look and
// never the change: the next round, or Land, asks again.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import type { Exec } from "../lineMerge.js";
import { GIT_PUSH } from "../gitPush.js";
import { realFailures } from "../ciFailures.js";
import { STATION_QUEUED_ENV } from "./queuedStop";
import { failingJobs, landingCi, landingRequest, readGate, type LandingCiArgs, type Show } from "./landingCi";
import { redOnlyWhereMainIs } from "./landSplit";

/** Inside the station's own timeout (change.cast), which would read as a failure of the change. */
export const CHECK_CI_MS = 20 * 60_000;

/** The station's mark (queuedStop.ts) while the run only waits for a machine: the runner then stops it as soon as the
 *  review asks for changes, so the fix starts at once and no machine tests a commit nobody will land. */
export function markQueued(waiting: boolean, file = process.env[STATION_QUEUED_ENV]): void {
  if (!file) return;
  // Renamed into place, so whoever takes it reads it whole. Without a mark the run is only waited for.
  try { if (waiting) { fs.writeFileSync(`${file}.new`, "pooled CI\n"); fs.renameSync(`${file}.new`, file); } else fs.rmSync(file, { force: true }); } catch {}
}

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
  // A run whose branch is gone ends at once on the machine that takes it, so one stopped in the queue costs nothing.
  // Kept for every TERM: a stop sends two (stationProcs.ts), and the second would end this before the branch is deleted.
  const stopped = () => { a.exec("git", [...GIT_PUSH, "--no-verify", "origin", "--delete", branch], a.at); process.exit(143); };
  process.on("SIGTERM", stopped);
  let queued = false;
  const waiting = (yes: boolean) => { if (yes !== queued) markQueued(queued = yes); };
  const found = await landingCi({
    repository, runId: a.runId, tip: sha, onto: a.onto, at: a.at, post: a.post, exec: a.exec, log: a.log,
    gate: { on: true, name: pool.name }, branch, waiting, maxReds: 1, again, budgetMs: a.budgetMs ?? CHECK_CI_MS,
    ...(a.sleep ? { sleep: a.sleep } : {}), ...(a.now ? { now: a.now } : {}),
  }).finally(() => { process.removeListener("SIGTERM", stopped); waiting(false); });
  if (!found) return { verdict: "green", line: `CI (${pool.name}) passed ${sha.slice(0, 10)}` };
  if ("split" in found || found.code !== 7) return none("split" in found ? "the CI pool gave no verdict" : found.line);
  const [red, main] = await Promise.all([sha, a.onto].map((s) => show(s).catch((): Show => ({}))));
  // A job that names no test (a typecheck) can fail on main for one reason and on the change for another.
  const named = realFailures(failingJobs(red)).every((j: any) => j.failing?.length);
  if (named && redOnlyWhereMainIs(red, main)) return none(`CI (${pool.name}) failed on ${sha.slice(0, 10)} only where main at ${a.onto.slice(0, 10)} fails too`);
  return { verdict: "red", line: found.line };
}
