import { expect, test } from "bun:test";

// ct-102516: the "daemon under load" pill and its hover panel open Resources.
test("a daemon under load pill lets the person act on the load in the app", () => {
  const run = Bun.spawnSync([process.execPath, "test", "./components/__tests__/fixtures/daemonLoadPill.scenarios.tsx"], {
    cwd: new URL("../../", import.meta.url).pathname,
    env: { ...process.env, FORCE_COLOR: "0" },
    timeout: 30_000,
  });
  expect(run.exitCode, new TextDecoder().decode(run.stderr).split("\n").filter(l => /^\(fail\)|Expected:|Received:|panel actions/.test(l)).join("\n")).toBe(0);
}, 35_000);
