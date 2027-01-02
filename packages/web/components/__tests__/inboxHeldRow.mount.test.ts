import { expect, test } from "bun:test";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

test("a thread outside the inbox window opens from its saved row, and the server's answer settles it", () => {
  const directory = mkdtempSync(join(tmpdir(), "inbox-held-row-"));
  const resultPath = join(directory, "result");
  try {
    execFileSync(process.execPath, [join(import.meta.dir, "fixtures/inboxHeldRow.tsx"), resultPath], { timeout: 120_000 });
    expect(readFileSync(resultPath, "utf8")).toContain("held row verified");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 180_000);
