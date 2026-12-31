import { test, expect } from "bun:test";
import { fileURLToPath } from "node:url";

// Run in a child because both homes and the daemon module cache must be
// isolated from other tests in this worker.
test.skipIf(!Bun.which("python3"))("a Codex switch reaches a managed host before its parked session resumes", async () => {
  const script = fileURLToPath(new URL("../../../tests/codex-switch.mjs", import.meta.url));
  const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect(code, stderr).toBe(0);
  expect(stdout).toContain("Verified primary and host on next, one pending continue");
}, 30_000);
