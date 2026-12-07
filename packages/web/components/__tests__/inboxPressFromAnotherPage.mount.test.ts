import { expect, test } from "bun:test";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";

// ct-106875. The fixture mounts the tab shell and the inbox in its own
// process: it replaces modules and installs a jsdom window that must not leak
// into other test files.
test("pressing Inbox from another page lands on one address naming what the inbox shows, without bouncing through the conversation's URL and back", () => {
  const directory = mkdtempSync(join(tmpdir(), "inbox-press-"));
  const resultPath = join(directory, "result");
  try {
    const run = spawnSync(process.execPath, [join(import.meta.dir, "fixtures/inboxPressFromAnotherPage.tsx"), resultPath], { timeout: 120_000, encoding: "utf8" });
    const failure = (run.stderr ?? "").split("\n").filter((l) => /AssertionError|bounced|names what/.test(l)).join("\n");
    expect(failure).toBe("");
    expect(existsSync(resultPath) ? readFileSync(resultPath, "utf8") : `fixture exited ${run.status}\n${(run.stderr ?? "").slice(-3000)}`).toContain("inbox press verified");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 180_000);
