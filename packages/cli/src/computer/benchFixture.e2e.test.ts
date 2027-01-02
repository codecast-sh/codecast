/**
 * The bench fixture goes away with the process that launched it. Its floating
 * window has no close button, so one left behind by a killed runner sat on top
 * of the person's screen until someone found the pid.
 *
 * `--barren --hang` is the hard case, a blocked main thread, and the one that
 * opens no floating window.
 */

import { afterEach, expect, test } from "bun:test";
import * as path from "node:path";
import { spawn, type ChildProcess } from "../proc.js";
import { pollUntil } from "../test-helpers/pollUntil.js";

const LAUNCHER = path.join(import.meta.dir, "..", "test-helpers", "computerBenchFixture.ts");

let runner: ChildProcess | undefined;
let fixturePid = 0;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

afterEach(() => {
  runner?.kill("SIGKILL");
  if (fixturePid && alive(fixturePid)) process.kill(fixturePid, "SIGKILL");
});

test.skipIf(process.platform !== "darwin")(
  "a fixture quits when its runner is killed, even with its main thread blocked",
  async () => {
    // The runner goes with this test: its stdin closes when the test dies,
    // compile and startup included.
    const script = `
      process.stdin.on("end", () => process.exit(0)).resume();
      const { launchFixture } = await import(${JSON.stringify(LAUNCHER)});
      const fixture = await launchFixture(["--barren", "--hang"]);
      while (!fixture.output().includes("HUNG")) await Bun.sleep(20);
      console.log("PID=" + fixture.pid);
      setInterval(() => {}, 1000);
    `;
    runner = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "inherit"] });
    let seen = "";
    runner.stdout!.on("data", (chunk: Buffer) => (seen += chunk.toString()));
    await pollUntil(() => /PID=\d+\n/.test(seen), "the fixture to launch", { ms: 90_000 });
    fixturePid = Number(/PID=(\d+)/.exec(seen)![1]);
    expect(alive(fixturePid)).toBe(true);

    runner.kill("SIGKILL");
    await pollUntil(() => !alive(fixturePid), "the fixture to quit");
  },
  120_000,
);
