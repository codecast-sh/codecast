import { expect, test } from "bun:test";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

// The fixture mounts the inbox in its own process: it replaces modules and
// installs a jsdom window that must not leak into other test files.
test("browser history across a new session's life: added, swapped to its server id, kept with a draft, never a dead end", () => {
  const directory = mkdtempSync(join(tmpdir(), "inbox-blank-history-"));
  const resultPath = join(directory, "result");
  try {
    execFileSync(process.execPath, [join(import.meta.dir, "fixtures/inboxBlankHistory.tsx"), resultPath], {
      timeout: 120_000,
    });
    expect(readFileSync(resultPath, "utf8")).toContain("blank history verified");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 180_000);
