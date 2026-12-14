import { expect, test } from "bun:test";

// ct-111154: a loud chat toast stayed up for its full five minutes after its
// line was read in the room, and clicking it sent the person back there.
test("a loud chat toast leaves once its line is read in the room", () => {
  const run = Bun.spawnSync([process.execPath, "test", "./components/__tests__/fixtures/chatToastAfterRead.tsx"], {
    cwd: new URL("../", import.meta.url).pathname,
    env: { ...process.env, FORCE_COLOR: "0" },
    timeout: 60_000,
  });
  expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0);
}, 65_000);
