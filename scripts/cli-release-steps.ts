/**
 * How long each step of a release half took, read from its `cast ci run` log: every line starts with an ISO time, and
 * a step starts at its `##[group]Run <title>` line. A step runs until the next one starts; the last one until the log's
 * last timed line, and is left out when nothing timed follows its start (older host runs printed only the step lines), since
 * its time is unknown, not zero. The runner's checkout and setup before the first step is its own entry. A time that
 * goes backwards starts the reading over: a red host run prints its job logs' ends and then every step line again, and
 * the second, whole pass is the one kept. scripts/cli-release-codecast.ts records them in timings.json and prints the
 * slowest, so a release's own log says where its time went.
 */
export type StepTime = { step: string; seconds: number };

export const JOB_SETUP = "job setup (checkout, before the first step)";

// Keep the first and last timestamps without forwarding arbitrary job output.
// The driver embeds this fixed program in a single-quoted shell argument.
export const hostStepTimes = String.raw`
  /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9:.]+Z / {
    if (!last) print $1, "job start"
    last = $1
    if ($2 == "##[group]Run") print substr($0, 1, 120)
  }
  END { if (last) print last, "job end" }
`;

export function stepDurations(log: string): StepTime[] {
  let first = Number.NaN;
  let last = Number.NaN;
  let starts: Array<{ step: string; at: number }> = [];
  for (const line of log.split("\n")) {
    const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$/.exec(line.trim());
    if (!m) continue;
    const at = Date.parse(m[1]);
    if (at < last) {
      first = Number.NaN;
      starts = [];
    }
    if (Number.isNaN(first)) first = at;
    last = at;
    const run = /^##\[group\]Run (.+)$/.exec(m[2]);
    if (run) starts.push({ step: run[1].trim(), at });
  }
  const secs = (ms: number) => Math.round(ms / 100) / 10;
  const times: StepTime[] = starts.length && starts[0].at > first ? [{ step: JOB_SETUP, seconds: secs(starts[0].at - first) }] : [];
  starts.forEach((s, i) => {
    const end = starts[i + 1]?.at ?? (last > s.at ? last : null);
    if (end !== null) times.push({ step: s.step, seconds: secs(end - s.at) });
  });
  return times;
}

/**
 * Why a job failed: what the failed step printed before its first `##[error]`, from its job log, without their times.
 * The log stays on the machine that cut the release, and these lines are what everyone else gets to see. The step's own
 * script, what runs after a failure (clean-up) and the bare exit code say nothing of why, so they are left out; exit 137,
 * a process killed for want of memory, is itself the reason. A log with no error line gives its own end.
 */
export function failureLines(log: string, count = 25): string[] {
  const lines = log.split("\n").map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "")).filter((l) => l.trim());
  const error = lines.findIndex((l) => l.startsWith("##[error]"));
  if (error < 0) return lines.slice(-count);
  const bare = /^##\[error\]Process completed with exit code (?!137\.)\d+\.$/.test(lines[error]);
  const upTo = lines.slice(0, bare ? error : error + 1);
  return upTo.slice(upTo.lastIndexOf("##[endgroup]") + 1).slice(-count);
}

/** The slowest steps, longest first, as one line: "Build and sign the binaries 141s · Install dependencies 26s". */
export function slowestSteps(steps: StepTime[], count = 5): string {
  return [...steps].sort((a, b) => b.seconds - a.seconds).slice(0, count).map((s) => `${s.step} ${Math.round(s.seconds)}s`).join(" · ");
}
