import { expect, test } from "bun:test";

// Two runs of the fixture, so neither outlasts its time on a busy machine.
test.each([
  ["chat arrivals pin the mounted list without pulling edits or history to the bottom", "^(?!a link into)"],
  ["a link to an old message lands on it and reads nothing below it", "^a link into"],
])("%s", (_name, pattern) => {
  const run = Bun.spawnSync([process.execPath, "test", "./components/__tests__/fixtures/chatArrival.tsx", "-t", pattern], {
    cwd: new URL("../../", import.meta.url).pathname,
    env: { ...process.env, FORCE_COLOR: "0" },
    timeout: 80_000,
  });
  const output = new TextDecoder().decode(run.stderr);
  expect(run.exitCode, output).toBe(0);
  expect(output).not.toContain("flushSync was called");
}, 90_000);
