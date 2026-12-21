/**
 * How long each step of a release half took, read from its `cast ci run` log: every line starts with an ISO time, and
 * a step starts at its `##[group]Run <title>` line. A step runs until the next one starts; the last one until the log's
 * last timed line. scripts/cli-release-codecast.ts records them in timings.json and prints the slowest, so a release's
 * own log says where its time went.
 */
export type StepTime = { step: string; seconds: number };

export function stepDurations(log: string): StepTime[] {
  const starts: Array<{ step: string; at: number }> = [];
  let last = Number.NaN;
  for (const line of log.split("\n")) {
    const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$/.exec(line.trim());
    if (!m) continue;
    last = Date.parse(m[1]);
    const run = /^##\[group\]Run (.+)$/.exec(m[2]);
    if (run) starts.push({ step: run[1].trim(), at: last });
  }
  return starts.map((s, i) => ({ step: s.step, seconds: Math.round(((starts[i + 1]?.at ?? last) - s.at) / 100) / 10 }));
}

/** The slowest steps, longest first, as one line: "Build and sign the binaries 141s · Install dependencies 26s". */
export function slowestSteps(steps: StepTime[], count = 5): string {
  return [...steps].sort((a, b) => b.seconds - a.seconds).slice(0, count).map((s) => `${s.step} ${Math.round(s.seconds)}s`).join(" · ");
}
