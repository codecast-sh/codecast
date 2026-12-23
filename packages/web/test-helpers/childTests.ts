// A test file run in a child process reports through one test in its parent, so
// the parent's failure has to say what failed inside. CI prints a failure's
// message, and the first line is all a report shows.

type ChildRun = { code: number | null; stdout: string; stderr: string };

/** Each failed test in bun's output with the check that failed: "name: error; Expected: 2; Received: 1; at file:2:31". */
export function failedChecks(output: string): string[] {
  const failed: { name: string; check: string }[] = [];
  let check: string[] = [];
  for (const raw of Bun.stripANSI(output).split("\n")) {
    const line = raw.trim();
    const place = /^at .*?([^/\s(]+:\d+:\d+)\)?$/.exec(line)?.[1];
    // Only unindented: a logged object prints its own "error:" property.
    if (raw.startsWith("error: ")) check = [line.slice("error: ".length)];
    else if (check.length && /^(Expected|Received)\b.*:/.test(line)) check.push(line);
    else if (check.length && place && !check.some((part) => part.startsWith("at "))) check.push(`at ${place}`);
    else if (line.startsWith("(fail) ")) {
      const name = line.slice("(fail) ".length).replace(/ \[[\d.]+m?s\]$/, "");
      failed.push({ name, check: check.join("; ") });
      check = [];
    } else if (line.startsWith("(pass) ")) check = [];
    // A timeout prints no error, only this line under the failed test, so what
    // was credited to that test is something the page logged.
    else if (failed.length && /^\^ this test timed out after /.test(line)) failed[failed.length - 1].check = line.slice(2);
  }
  return failed.map(({ name, check }) => (check ? `${name}: ${check}` : name));
}

/** Throws unless the child exited 0 with exactly `count` tests passed. */
export function expectChildTestsPassed({ code, stdout, stderr }: ChildRun, count: number): void {
  const output = `${stdout}\n${stderr}`;
  const passed = Number(/^\s*(\d+) pass$/m.exec(Bun.stripANSI(output))?.[1] ?? 0);
  if (code === 0 && passed === count) return;
  const failed = failedChecks(output);
  const what = failed.length ? failed.join(" | ") : `exit code ${code}, ${passed} of ${count} tests passed`;
  throw new Error(`${what}\n\n${output.trim()}`);
}
