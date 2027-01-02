// A Land that cannot fetch the default branch. That is the machine's or GitHub's fault, never the change's, so the run
// asks again in its place (exit 4), three visits at most: a machine that cannot fetch at all must not keep the line.
// On 2026-12-31 a fetch that hit its 2 minute limit on a loaded machine sent two sound changes back to their sessions.

import * as fs from "node:fs";
import * as path from "node:path";

const VISITS = 3;

/** Counts one in $run_dir, and says how this visit to Land ends. */
export function fetchFailed(runDir: string, into: string, cause = ""): { code: 2 | 4; line: string } {
  const file = path.join(runDir, "land-fetch-failures");
  const times = (Number(fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : 0) || 0) + 1;
  fs.writeFileSync(file, String(times));
  const why = cause ? ` (${cause})` : "";
  return times <= VISITS
    ? { code: 4, line: `git fetch origin ${into} failed${why}; nothing landed, and the run asks again in the same place` }
    : { code: 2, line: `git fetch origin ${into} failed ${times} times${why}` };
}
