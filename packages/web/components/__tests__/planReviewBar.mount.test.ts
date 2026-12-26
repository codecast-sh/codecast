import { expect, test } from "bun:test";

test("the plan review bar: overview comment, the press, every state of a card", () => {
  const run = Bun.spawnSync([process.execPath, "test", "./components/__tests__/fixtures/planReviewBar.tsx"], {
    cwd: new URL("../../", import.meta.url).pathname,
    env: { ...process.env, FORCE_COLOR: "0" },
    timeout: 90_000,
  });
  expect(run.exitCode, new TextDecoder().decode(run.stderr) + new TextDecoder().decode(run.stdout)).toBe(0);
}, 100_000);
